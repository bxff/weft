//! Retain two isolated native page versions without assigning them ancestry.

use crate::recovery::is_digest;
use notify::{Event, EventKind, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::ffi::{CString, OsStr};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

const LIVE_ROOT: &str = "/home/root/.local/share/remarkable/xochitl";
const MANIFEST_NAME: &str = "capture.json";
const READY_MANIFEST: &str = "ready.json";
const INBOX_RESCAN: Duration = Duration::from_secs(5);
const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
const MAX_PAGE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_ASSET_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Capture {
    version: u8,
    capture_id: String,
    doc: String,
    page: String,
    local: Branch,
    incoming: Branch,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Branch {
    page: Page,
    assets: Vec<Asset>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Page {
    file: String,
    sha256: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Asset {
    name: String,
    file: String,
    sha256: String,
}

struct Payload<'a> {
    file: &'a str,
    sha256: &'a str,
    limit: u64,
    allow_empty: bool,
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

fn safe_basename(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && !matches!(name, "." | "..")
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

impl Capture {
    fn payloads(&self, manifest_name: &OsStr) -> io::Result<Vec<Payload<'_>>> {
        if self.version != 1 || !uuid(&self.capture_id) || !uuid(&self.doc) || !uuid(&self.page) {
            return Err(invalid("invalid capture version or UUID"));
        }
        let mut filenames = HashSet::from([MANIFEST_NAME.to_owned()]);
        if let Some(name) = manifest_name.to_str() {
            filenames.insert(name.to_ascii_lowercase());
        }

        let mut payloads = Vec::new();
        for branch in [&self.local, &self.incoming] {
            payloads.push(Payload {
                file: &branch.page.file,
                sha256: &branch.page.sha256,
                limit: MAX_PAGE_BYTES,
                allow_empty: false,
            });
            let mut asset_names = HashSet::new();
            for asset in &branch.assets {
                if !safe_basename(&asset.name)
                    || !asset_names.insert(asset.name.to_ascii_lowercase())
                {
                    return Err(invalid("invalid or duplicate native asset name"));
                }
                payloads.push(Payload {
                    file: &asset.file,
                    sha256: &asset.sha256,
                    limit: MAX_ASSET_BYTES,
                    allow_empty: true,
                });
            }
        }
        for payload in &payloads {
            if !safe_basename(payload.file)
                || !filenames.insert(payload.file.to_ascii_lowercase())
                || !is_digest(payload.sha256)
            {
                return Err(invalid("invalid capture file name or digest"));
            }
        }
        Ok(payloads)
    }
}

// Both read and create are relative to an opened directory. O_NONBLOCK lets
// the file-type check reject named pipes without waiting for another process.
fn open_at(dir: &File, name: &OsStr, flags: libc::c_int) -> io::Result<File> {
    let name = CString::new(name.as_bytes())?;
    // SAFETY: name is NUL-terminated and the live File owns this directory fd.
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            name.as_ptr(),
            flags | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
            0o600 as libc::c_uint,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: openat returned a new fd that is now owned by this File.
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn regular_file(dir: &File, name: &OsStr, limit: u64) -> io::Result<File> {
    let file = open_at(dir, name, libc::O_RDONLY)?;
    let info = file.metadata()?;
    if !info.is_file() || info.nlink() != 1 || info.len() > limit {
        return Err(invalid("invalid, aliased or oversized capture file"));
    }
    #[cfg(target_os = "linux")]
    mounts::require_same_mount(dir, &file)?;
    Ok(file)
}

fn manifest_bytes(dir: &File, name: &OsStr, certify: bool) -> io::Result<Vec<u8>> {
    let file = regular_file(dir, name, MAX_MANIFEST_BYTES)?;
    let mut bytes = Vec::new();
    (&file)
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return Err(invalid("oversized capture manifest"));
    }
    if certify {
        file.sync_all()?;
    }
    Ok(bytes)
}

/// Hash in chunks to bound memory even when several images accompany a page.
fn hash_payload(
    input: &File,
    limit: u64,
    allow_empty: bool,
    mut output: Option<&mut File>,
) -> io::Result<String> {
    let mut reader = input.take(limit + 1);
    let mut hasher = Sha256::new();
    let mut size = 0;
    let mut buffer = [0; 64 * 1024];
    loop {
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        size += count as u64;
        if size > limit {
            return Err(invalid("oversized capture payload"));
        }
        let bytes = &buffer[..count];
        hasher.update(bytes);
        if let Some(file) = &mut output {
            file.write_all(bytes)?;
        }
    }
    if size == 0 && !allow_empty {
        return Err(invalid("empty capture page"));
    }
    Ok(hex::encode(hasher.finalize()))
}

fn check_payload(
    source: &File,
    payload: &Payload<'_>,
    destination: Option<&File>,
    certify: bool,
) -> io::Result<()> {
    let name = OsStr::new(payload.file);
    let input = regular_file(source, name, payload.limit)?;
    let mut output = destination.map(|dir| create_file(dir, name)).transpose()?;
    let digest = hash_payload(&input, payload.limit, payload.allow_empty, output.as_mut())?;
    if digest != payload.sha256 {
        return Err(invalid("capture payload does not match its digest"));
    }
    match output {
        Some(file) => file.sync_all(),
        None if certify => input.sync_all(),
        None => Ok(()),
    }
}

fn create_file(dir: &File, name: &OsStr) -> io::Result<File> {
    open_at(dir, name, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL)
}

fn write_manifest(dir: &File, name: &str, bytes: &[u8]) -> io::Result<()> {
    let mut copy = create_file(dir, OsStr::new(name))?;
    copy.write_all(bytes)?;
    copy.sync_all()?;
    dir.sync_all()
}

fn directory(path: &Path) -> io::Result<File> {
    let mut components = path.components();
    if components.next() != Some(Component::RootDir) {
        return Err(invalid("capture directory path is not absolute"));
    }
    let mut dir = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open("/")?;
    for component in components {
        let Component::Normal(name) = component else {
            return Err(invalid("invalid capture directory path"));
        };
        dir = open_at(&dir, name, libc::O_RDONLY | libc::O_DIRECTORY)?;
    }
    Ok(dir)
}

// Compare resolved paths as well as directory identity. The latter catches,
// for example, aliases to the same root exposed by a different bind mount.
fn paths_overlap(first: &Path, second: &Path) -> bool {
    first.starts_with(second) || second.starts_with(first)
}

fn overlaps(first: &Path, second: &Path) -> io::Result<bool> {
    if paths_overlap(first, second) {
        return Ok(true);
    }
    let identity = |path: &Path| -> io::Result<Option<(u64, u64)>> {
        match fs::metadata(path) {
            Ok(meta) => Ok(Some((meta.dev(), meta.ino()))),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    };
    for (root, path) in [(first, second), (second, first)] {
        if let Some(root_id) = identity(root)? {
            for ancestor in path.ancestors() {
                if identity(ancestor)? == Some(root_id) {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

fn check_directory_identity(pinned: &File, named: &File) -> io::Result<()> {
    let pinned_info = pinned.metadata()?;
    let named_info = named.metadata()?;
    if (pinned_info.dev(), pinned_info.ino()) != (named_info.dev(), named_info.ino()) {
        return Err(invalid("capture directory changed while opening"));
    }
    #[cfg(target_os = "linux")]
    mounts::require_same_mount(pinned, named)?;
    Ok(())
}

fn check_directory_path(dir: &File, path: &Path) -> io::Result<()> {
    check_directory_identity(dir, &directory(path)?)
}

fn optional_directory(dir: &File, name: &OsStr) -> io::Result<Option<File>> {
    match open_at(dir, name, libc::O_RDONLY | libc::O_DIRECTORY) {
        Ok(entry) => {
            #[cfg(target_os = "linux")]
            mounts::require_same_mount(dir, &entry)?;
            Ok(Some(entry))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn verify_frozen(
    capture: &File,
    manifest_name: &str,
    manifest: &[u8],
    payloads: &[Payload<'_>],
) -> io::Result<()> {
    if manifest_bytes(capture, OsStr::new(manifest_name), true)? != manifest {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "capture ID has a different manifest",
        ));
    }
    for payload in payloads {
        check_payload(capture, payload, None, true)?;
    }
    capture.sync_all()
}

fn verify_existing(
    spool: &File,
    capture_name: &OsStr,
    manifest: &[u8],
    payloads: &[Payload<'_>],
) -> io::Result<bool> {
    let Some(capture) = optional_directory(spool, capture_name)? else {
        return Ok(false);
    };
    verify_frozen(&capture, MANIFEST_NAME, manifest, payloads)?;
    spool.sync_all()?;
    Ok(true)
}

fn remove_at(dir: &File, name: &OsStr, flags: libc::c_int) {
    if let Ok(name) = CString::new(name.as_bytes()) {
        // SAFETY: the directory fd is live and the name is NUL-terminated.
        unsafe { libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), flags) };
    }
}

fn create_draft(spool: &File) -> io::Result<(String, File)> {
    let mut attempt = 0_u64;
    loop {
        let name = format!(".preparing-{}-{attempt}", std::process::id());
        let c_name = CString::new(name.as_bytes())?;
        // SAFETY: the directory fd is live and the name is NUL-terminated.
        let result = unsafe { libc::mkdirat(spool.as_raw_fd(), c_name.as_ptr(), 0o700) };
        if result == 0 {
            return match open_at(spool, OsStr::new(&name), libc::O_RDONLY | libc::O_DIRECTORY) {
                Ok(dir) => Ok((name, dir)),
                Err(error) => {
                    remove_at(spool, OsStr::new(&name), libc::AT_REMOVEDIR);
                    Err(error)
                }
            };
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::AlreadyExists {
            return Err(error);
        }
        attempt += 1;
    }
}

fn discard_draft<'a>(
    parent: &File,
    name: &OsStr,
    draft: &File,
    files: impl Iterator<Item = &'a str>,
    manifest_name: &str,
) {
    for file in files {
        remove_at(draft, OsStr::new(file), 0);
    }
    remove_at(draft, OsStr::new(manifest_name), 0);
    remove_at(parent, name, libc::AT_REMOVEDIR);
}

fn rename_new(dir: &File, from: &OsStr, to: &OsStr) -> io::Result<()> {
    let fd = dir.as_raw_fd();
    let from = CString::new(from.as_bytes())?;
    let to = CString::new(to.as_bytes())?;
    // SAFETY: The directory fd stays open and both names are NUL-terminated.
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            fd,
            from.as_ptr(),
            fd,
            to.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    // SAFETY: The directory fd stays open and both names are NUL-terminated.
    #[cfg(target_os = "macos")]
    let result =
        unsafe { libc::renameatx_np(fd, from.as_ptr(), fd, to.as_ptr(), libc::RENAME_EXCL) };
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let result = {
        let _ = (fd, from, to);
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "exclusive directory rename is unavailable",
        ));
    };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

struct CaptureRoots {
    input_path: PathBuf,
    input: File,
    spool_path: PathBuf,
    spool: File,
    spool_parent: File,
}

fn require_private(dir: &File, error: &'static str) -> io::Result<()> {
    let info = dir.metadata()?;
    // SAFETY: geteuid has no arguments and cannot fail.
    if info.mode() & 0o077 != 0 || info.uid() != unsafe { libc::geteuid() } {
        return Err(invalid(error));
    }
    Ok(())
}

struct CaptureDirectory {
    path: PathBuf,
    file: File,
}

impl CaptureDirectory {
    fn open(path: &Path) -> io::Result<Self> {
        let path = fs::canonicalize(path)?;
        let file = directory(&path)?;
        Ok(Self { path, file })
    }

    fn check_path(&self) -> io::Result<()> {
        check_directory_path(&self.file, &self.path)
    }
}

fn check_roots(directories: &[&CaptureDirectory], native_root: &Path) -> io::Result<()> {
    #[cfg(target_os = "linux")]
    let mounts = mounts::Table::open()?;
    #[cfg(target_os = "linux")]
    let origins = directories
        .iter()
        .map(|dir| mounts.origins(&dir.path, &dir.file))
        .collect::<io::Result<Vec<_>>>()?;

    for (index, dir) in directories.iter().enumerate() {
        for (other_index, other) in directories[..index].iter().enumerate() {
            if overlaps(&dir.path, &other.path)? {
                return Err(invalid("capture directories must be separate"));
            }
            #[cfg(target_os = "linux")]
            if mounts::overlap(&origins[index], &origins[other_index]) {
                return Err(invalid("capture directories share a mount origin"));
            }
            #[cfg(not(target_os = "linux"))]
            let _ = other_index;
        }
    }

    for live in [native_root, Path::new(LIVE_ROOT)] {
        let (live, pinned) = match CaptureDirectory::open(live) {
            Ok(opened) => (opened.path, Some(opened.file)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                (std::path::absolute(live)?, None)
            }
            Err(error) => return Err(error),
        };
        for dir in directories {
            if overlaps(&dir.path, &live)? {
                return Err(invalid(
                    "capture directories must be outside the live store",
                ));
            }
        }
        if let Some(pinned) = pinned {
            #[cfg(target_os = "linux")]
            {
                let live_origins = mounts.origins(&live, &pinned)?;
                if origins
                    .iter()
                    .any(|origin| mounts::overlap(origin, &live_origins))
                {
                    return Err(invalid(
                        "capture directories share a live store mount origin",
                    ));
                }
            }
            check_directory_path(&pinned, &live)?;
        }
    }
    for dir in directories {
        dir.check_path()?;
    }
    Ok(())
}

fn open_roots(input: &Path, spool: &Path, native_root: &Path) -> io::Result<CaptureRoots> {
    let source = CaptureDirectory::open(input)?;
    let spool = CaptureDirectory::open(spool)?;
    check_roots(&[&source, &spool], native_root)?;
    require_private(&spool.file, "capture spool must be private to the receiver")?;
    let spool_parent = open_at(
        &spool.file,
        OsStr::new(".."),
        libc::O_RDONLY | libc::O_DIRECTORY,
    )?;
    Ok(CaptureRoots {
        input_path: source.path,
        input: source.file,
        spool_path: spool.path,
        spool: spool.file,
        spool_parent,
    })
}

fn receive_from(
    source: &File,
    input_name: &OsStr,
    expected_id: Option<&str>,
    roots: &CaptureRoots,
) -> io::Result<PathBuf> {
    let manifest = manifest_bytes(source, input_name, false)?;
    let capture: Capture = serde_json::from_slice(&manifest)?;
    if let Some(id) = expected_id {
        if capture.capture_id != id {
            return Err(invalid(
                "ready directory ID does not match its capture manifest",
            ));
        }
    }
    let payloads = capture.payloads(input_name)?;
    let spool = &roots.spool;
    let capture_name = format!("capture-{}", capture.capture_id.to_ascii_lowercase());
    let capture_name = OsStr::new(&capture_name);
    let receipt = roots.spool_path.join(capture_name);
    if verify_existing(spool, capture_name, &manifest, &payloads)? {
        for payload in &payloads {
            check_payload(source, payload, None, false)?;
        }
        roots.spool_parent.sync_all()?;
        return Ok(receipt);
    }

    let (temp_name, draft) = create_draft(spool)?;
    let temp_name = OsStr::new(&temp_name);
    let prepare = || -> io::Result<()> {
        for payload in &payloads {
            check_payload(source, payload, Some(&draft), true)?;
        }
        write_manifest(&draft, MANIFEST_NAME, &manifest)
    };
    if let Err(error) = prepare() {
        discard_draft(
            spool,
            temp_name,
            &draft,
            payloads.iter().map(|item| item.file),
            MANIFEST_NAME,
        );
        return Err(error);
    }

    match rename_new(spool, temp_name, capture_name) {
        Ok(()) => spool.sync_all()?,
        Err(error) => {
            discard_draft(
                spool,
                temp_name,
                &draft,
                payloads.iter().map(|item| item.file),
                MANIFEST_NAME,
            );
            if error.kind() != io::ErrorKind::AlreadyExists
                || !verify_existing(spool, capture_name, &manifest, &payloads)?
            {
                return Err(error);
            }
        }
    }
    roots.spool_parent.sync_all()?;
    Ok(receipt)
}

/// Retain an already-frozen pair in a private spool and return its durable
/// local path. The staged producer manifest must remain available on retries.
pub(crate) fn receive(
    manifest_path: &Path,
    spool: &Path,
    native_root: &Path,
) -> io::Result<PathBuf> {
    let parent = manifest_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let input_name = manifest_path
        .file_name()
        .ok_or_else(|| invalid("missing capture manifest filename"))?;
    let roots = open_roots(parent, spool, native_root)?;
    receive_from(&roots.input, input_name, None, &roots)
}

struct InboxLock<'a>(&'a File);

impl<'a> InboxLock<'a> {
    fn take(inbox: &'a File) -> io::Result<Self> {
        loop {
            // SAFETY: the File keeps its directory descriptor open.
            if unsafe { libc::flock(inbox.as_raw_fd(), libc::LOCK_EX) } == 0 {
                return Ok(Self(inbox));
            }
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }
}

impl Drop for InboxLock<'_> {
    fn drop(&mut self) {
        // SAFETY: this guard borrows the open directory descriptor.
        unsafe { libc::flock(self.0.as_raw_fd(), libc::LOCK_UN) };
    }
}

struct FrozenPage {
    document: CaptureDirectory,
    page_name: String,
    asset_directory: Option<CaptureDirectory>,
}

impl FrozenPage {
    fn open(root: &CaptureDirectory, doc: &str, page: &str) -> io::Result<Self> {
        let document = CaptureDirectory {
            path: root.path.join(doc),
            file: optional_directory(&root.file, OsStr::new(doc))?.ok_or_else(|| {
                io::Error::new(io::ErrorKind::NotFound, "capture document is absent")
            })?,
        };
        let asset_directory =
            optional_directory(&document.file, OsStr::new(page))?.map(|file| CaptureDirectory {
                path: document.path.join(page),
                file,
            });
        Ok(Self {
            document,
            page_name: format!("{page}.rm"),
            asset_directory,
        })
    }

    fn asset_names(&self) -> io::Result<Vec<String>> {
        let Some(assets) = &self.asset_directory else {
            return Ok(Vec::new());
        };
        assets.check_path()?;
        let mut names = Vec::new();
        for entry in fs::read_dir(&assets.path)? {
            let name = entry?
                .file_name()
                .into_string()
                .map_err(|_| invalid("invalid native asset name"))?;
            // Each asset needs at least its 64-byte digest in the manifest.
            if names.len() >= MAX_MANIFEST_BYTES as usize / 64 || !safe_basename(&name) {
                return Err(invalid("oversized inventory or invalid native asset name"));
            }
            names.push(name);
        }
        assets.check_path()?;
        names.sort_unstable();
        Ok(names)
    }

    fn inventory(&self, side: &str) -> io::Result<Branch> {
        let assets = self
            .asset_names()?
            .into_iter()
            .enumerate()
            .map(|(index, name)| Asset {
                name,
                file: format!("{side}-asset-{index}"),
                sha256: "0".repeat(64),
            })
            .collect();
        Ok(Branch {
            page: Page {
                file: format!("{side}.rm"),
                sha256: "0".repeat(64),
            },
            assets,
        })
    }

    fn resolve_payloads<'a>(
        &'a self,
        branch: &'a Branch,
    ) -> impl Iterator<Item = (&'a File, &'a str, Payload<'a>)> {
        std::iter::once((
            &self.document.file,
            self.page_name.as_str(),
            Payload {
                file: &branch.page.file,
                sha256: &branch.page.sha256,
                limit: MAX_PAGE_BYTES,
                allow_empty: false,
            },
        ))
        .chain(self.asset_directory.iter().flat_map(|assets| {
            branch.assets.iter().map(|asset| {
                (
                    &assets.file,
                    asset.name.as_str(),
                    Payload {
                        file: &asset.file,
                        sha256: &asset.sha256,
                        limit: MAX_ASSET_BYTES,
                        allow_empty: true,
                    },
                )
            })
        }))
    }

    fn hash(&self, branch: &mut Branch) -> io::Result<()> {
        let digests = self
            .resolve_payloads(branch)
            .map(|(dir, name, payload)| {
                let file = regular_file(dir, OsStr::new(name), payload.limit)?;
                hash_payload(&file, payload.limit, payload.allow_empty, None)
            })
            .collect::<io::Result<Vec<_>>>()?;
        let mut digests = digests.into_iter();
        branch.page.sha256 = digests
            .next()
            .ok_or_else(|| invalid("missing staged page digest"))?;
        for (asset, digest) in branch.assets.iter_mut().zip(digests) {
            asset.sha256 = digest;
        }
        Ok(())
    }

    fn copy(&self, draft: &File, branch: &Branch) -> io::Result<()> {
        for (dir, name, payload) in self.resolve_payloads(branch) {
            let input = regular_file(dir, OsStr::new(name), payload.limit)?;
            let mut output = create_file(draft, OsStr::new(payload.file))?;
            let digest = hash_payload(
                &input,
                payload.limit,
                payload.allow_empty,
                Some(&mut output),
            )?;
            if digest != payload.sha256 {
                return Err(invalid("native payload changed while staging"));
            }
            output.sync_all()?;
        }
        Ok(())
    }

    fn verify_inventory(&self, page: &str, branch: &Branch) -> io::Result<()> {
        self.document.check_path()?;
        let current = optional_directory(&self.document.file, OsStr::new(page))?;
        if self.asset_directory.is_some() != current.is_some() {
            return Err(invalid("native asset directory changed while staging"));
        }
        if let (Some(assets), Some(current)) = (&self.asset_directory, current) {
            check_directory_identity(&assets.file, &current)?;
            let names = self.asset_names()?;
            if !names
                .iter()
                .map(String::as_str)
                .eq(branch.assets.iter().map(|asset| asset.name.as_str()))
            {
                return Err(invalid("native asset inventory changed while staging"));
            }
        }
        Ok(())
    }
}

fn serialize_stage_manifest(capture: &Capture) -> io::Result<Vec<u8>> {
    let bytes = serde_json::to_vec(capture)?;
    if bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return Err(invalid("oversized capture manifest"));
    }
    Ok(bytes)
}

pub(crate) struct StageReceipt {
    pub(crate) status: &'static str,
    pub(crate) directory: PathBuf,
}

fn sync_inbox(inbox: &File) -> io::Result<()> {
    inbox.sync_all()?;
    // The inbox itself may have been created just before staging began.
    open_at(inbox, OsStr::new(".."), libc::O_RDONLY | libc::O_DIRECTORY)?.sync_all()
}

struct ExistingStage {
    receipt: StageReceipt,
    directory: File,
}

// Inspect ready before retained. The lock coordinates the stager and current
// watcher, including concurrent staging commands for the same capture ID.
fn find_stage(inbox: &CaptureDirectory, id: &str) -> io::Result<Option<ExistingStage>> {
    inbox.check_path()?;
    let ready = format!("ready-{id}");
    let retained = format!("retained-{id}");
    let ready_directory = optional_directory(&inbox.file, OsStr::new(&ready))?;
    let retained_directory = optional_directory(&inbox.file, OsStr::new(&retained))?;
    let (status, name, directory) = match (ready_directory, retained_directory) {
        (Some(_), Some(_)) => {
            return Err(invalid("both ready and retained captures already exist"))
        }
        (Some(job), None) => ("ready", ready, job),
        (None, Some(job)) => ("retained", retained, job),
        (None, None) => return Ok(None),
    };
    // A case-insensitive filesystem may open a spelling the receiver would
    // skip. A successful retry must refer to the exact published name.
    let mut found = false;
    for entry in fs::read_dir(&inbox.path)? {
        if entry?.file_name() == OsStr::new(&name) {
            found = true;
            break;
        }
    }
    if !found {
        return Err(invalid(
            "existing capture directory has a different spelling",
        ));
    }
    Ok(Some(ExistingStage {
        receipt: StageReceipt {
            status,
            directory: inbox.path.join(name),
        },
        directory,
    }))
}

fn reuse_stage(
    inbox: &CaptureDirectory,
    id: &str,
    original: &File,
    manifest: &[u8],
    payloads: &[Payload<'_>],
) -> io::Result<StageReceipt> {
    // Hash without locking the whole inbox. A ready job may move to retained,
    // but a cooperating adapter leaves all of its contents unchanged.
    verify_frozen(original, READY_MANIFEST, manifest, payloads)?;
    let _lock = InboxLock::take(&inbox.file)?;
    let existing =
        find_stage(inbox, id)?.ok_or_else(|| invalid("staged capture was removed during retry"))?;
    check_directory_identity(original, &existing.directory)?;
    sync_inbox(&inbox.file)?;
    Ok(existing.receipt)
}

fn publish_stage(
    inbox: &CaptureDirectory,
    draft_name: &OsStr,
    draft: &File,
    id: &str,
    manifest: &[u8],
    payloads: &[Payload<'_>],
    published: &mut bool,
) -> io::Result<StageReceipt> {
    let existing = {
        let _lock = InboxLock::take(&inbox.file)?;
        if let Some(job) = find_stage(inbox, id)? {
            job
        } else {
            let ready = format!("ready-{id}");
            check_inbox_entry(&inbox.file, draft_name, draft)?;
            rename_new(&inbox.file, draft_name, OsStr::new(&ready))?;
            *published = true;
            check_inbox_entry(&inbox.file, OsStr::new(&ready), draft)?;
            sync_inbox(&inbox.file)?;
            return Ok(StageReceipt {
                status: "ready",
                directory: inbox.path.join(ready),
            });
        }
    };
    reuse_stage(inbox, id, &existing.directory, manifest, payloads)
}

/// Stage two isolated, already quiescent views without opening the live store
/// for content or assigning either view a common ancestor.
pub(crate) fn stage(
    inbox: &Path,
    local: &Path,
    incoming: &Path,
    native_root: &Path,
    capture_id: &str,
    doc: &str,
    page: &str,
) -> io::Result<StageReceipt> {
    if !uuid(capture_id) || !uuid(doc) || !uuid(page) {
        return Err(invalid("invalid capture UUID"));
    }
    let inbox = CaptureDirectory::open(inbox)?;
    let local = CaptureDirectory::open(local)?;
    let incoming = CaptureDirectory::open(incoming)?;
    check_roots(&[&inbox, &local, &incoming], native_root)?;
    require_private(&inbox.file, "capture inbox must be private to the receiver")?;
    let local = FrozenPage::open(&local, doc, page)?;
    let incoming = FrozenPage::open(&incoming, doc, page)?;
    let mut capture = Capture {
        version: 1,
        capture_id: capture_id.to_ascii_lowercase(),
        doc: doc.to_owned(),
        page: page.to_owned(),
        local: local.inventory("local")?,
        incoming: incoming.inventory("incoming")?,
    };
    capture.payloads(OsStr::new(READY_MANIFEST))?;
    // Digest strings have fixed lengths. Refuse a large inventory before
    // reading payloads or allocating a new draft in the inbox.
    serialize_stage_manifest(&capture)?;
    local.hash(&mut capture.local)?;
    incoming.hash(&mut capture.incoming)?;
    local.verify_inventory(page, &capture.local)?;
    incoming.verify_inventory(page, &capture.incoming)?;
    let manifest = serialize_stage_manifest(&capture)?;
    let payloads = capture.payloads(OsStr::new(READY_MANIFEST))?;
    let existing = {
        let _lock = InboxLock::take(&inbox.file)?;
        find_stage(&inbox, &capture.capture_id)?
    };
    if let Some(existing) = existing {
        return reuse_stage(
            &inbox,
            &capture.capture_id,
            &existing.directory,
            &manifest,
            &payloads,
        );
    }

    let (draft_name, draft) = create_draft(&inbox.file)?;
    let draft_name = OsStr::new(&draft_name);
    let mut published = false;
    let result = (|| {
        local.copy(&draft, &capture.local)?;
        incoming.copy(&draft, &capture.incoming)?;
        local.verify_inventory(page, &capture.local)?;
        incoming.verify_inventory(page, &capture.incoming)?;
        write_manifest(&draft, READY_MANIFEST, &manifest)?;
        publish_stage(
            &inbox,
            draft_name,
            &draft,
            &capture.capture_id,
            &manifest,
            &payloads,
            &mut published,
        )
    })();
    if !published {
        discard_draft(
            &inbox.file,
            draft_name,
            &draft,
            payloads.iter().map(|item| item.file),
            READY_MANIFEST,
        );
    }
    result
}

fn check_inbox_entry(inbox: &File, name: &OsStr, expected: &File) -> io::Result<()> {
    check_directory_identity(
        expected,
        &open_at(inbox, name, libc::O_RDONLY | libc::O_DIRECTORY)?,
    )
}

fn retain_ready(
    roots: &CaptureRoots,
    name: &OsStr,
    id: &str,
    acknowledged: &mut bool,
) -> io::Result<()> {
    if !uuid(id) || id.bytes().any(|byte| byte.is_ascii_uppercase()) {
        return Err(invalid("invalid ready directory capture ID"));
    }
    let inbox = &roots.input;
    let source = open_at(inbox, name, libc::O_RDONLY | libc::O_DIRECTORY)?;
    #[cfg(target_os = "linux")]
    mounts::require_same_mount(inbox, &source)?;
    let retained = format!("retained-{id}");
    let retained = OsStr::new(&retained);
    match open_at(inbox, retained, libc::O_RDONLY | libc::O_DIRECTORY) {
        Ok(_) => {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "retained capture path already exists",
            ));
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }

    receive_from(&source, OsStr::new(READY_MANIFEST), Some(id), roots)?;
    let _lock = InboxLock::take(inbox)?;
    check_directory_path(inbox, &roots.input_path)?;
    check_directory_path(&roots.spool, &roots.spool_path)?;
    check_inbox_entry(inbox, name, &source)?;
    // The producer must keep this directory immutable until acknowledgment.
    // Rename is exclusive and keeps the producer's original inode and bytes.
    rename_new(inbox, name, retained)?;
    *acknowledged = true;
    check_inbox_entry(inbox, retained, &source)
}

fn scan_inbox(roots: &CaptureRoots) -> io::Result<()> {
    check_directory_path(&roots.input, &roots.input_path)?;
    check_directory_path(&roots.spool, &roots.spool_path)?;
    let mut acknowledged = false;
    for entry in fs::read_dir(&roots.input_path)? {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                eprintln!("native capture inbox: could not read an entry: {error}");
                continue;
            }
        };
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|name| name.strip_prefix("ready-")) else {
            continue;
        };
        if let Err(error) = retain_ready(roots, &name, id, &mut acknowledged) {
            eprintln!("native capture inbox: could not retain {name:?}: {error}");
        }
    }
    if acknowledged {
        // A failed flush after rename needs a restart, even when no other
        // jobs arrive. Startup retries the inbox flush before scanning.
        roots.input.sync_all()?;
    }
    Ok(())
}

pub(crate) fn watch_inbox(inbox: &Path, spool: &Path, native_root: &Path) -> io::Result<()> {
    let roots = open_roots(inbox, spool, native_root)?;
    require_private(
        &roots.input,
        "capture inbox must be private to the receiver",
    )?;
    // Certify an acknowledgment a previous process might have renamed before
    // it stopped. An acknowledgment is written only after the durable archive.
    sync_inbox(&roots.input)?;

    let (wake, hints) = mpsc::sync_channel(1);
    let notify_wake = wake.clone();
    let watcher = notify::recommended_watcher(move |event: notify::Result<Event>| {
        if event.map_or(true, |event| {
            event.need_rescan()
                || matches!(
                    event.kind,
                    EventKind::Create(_) | EventKind::Modify(_) | EventKind::Any | EventKind::Other
                )
        }) {
            let _ = notify_wake.try_send(());
        }
    })
    .and_then(|mut watcher| {
        watcher.watch(&roots.input_path, RecursiveMode::NonRecursive)?;
        Ok(watcher)
    });
    let _watcher = match watcher {
        Ok(watcher) => Some(watcher),
        Err(error) => {
            eprintln!(
                "native capture inbox: notifications unavailable, scanning periodically: {error}"
            );
            None
        }
    };
    loop {
        scan_inbox(&roots)?;
        // Keep the sender alive even when native notifications are unavailable
        // so a lost event cannot turn the timed scan into a busy loop.
        let _ = &wake;
        let _ = hints.recv_timeout(INBOX_RESCAN);
    }
}

#[cfg(any(target_os = "linux", test))]
mod mounts {
    use super::{invalid, paths_overlap};
    #[cfg(target_os = "linux")]
    use std::fs::{self, File};
    use std::io;
    #[cfg(target_os = "linux")]
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;
    use std::path::{Path, PathBuf};

    #[derive(Debug)]
    struct Mount {
        id: u64,
        device: Vec<u8>,
        root: PathBuf,
        point: PathBuf,
    }

    impl Mount {
        fn filesystem_root(&self) -> io::Result<&Path> {
            if !self.root.is_absolute() {
                return Err(invalid("capture mount root is not a filesystem path"));
            }
            Ok(&self.root)
        }
    }

    pub(super) struct Table(Vec<Mount>);

    #[derive(Debug)]
    pub(super) struct Origin<'a> {
        device: &'a [u8],
        path: PathBuf,
    }

    fn unescape_path(mut escaped: &[u8]) -> io::Result<PathBuf> {
        let mut raw = Vec::with_capacity(escaped.len());
        while let Some((&first, rest)) = escaped.split_first() {
            escaped = rest;
            if first == b'\\' {
                let octal = rest
                    .get(..3)
                    .filter(|digits| digits.iter().all(|byte| matches!(byte, b'0'..=b'7')))
                    .ok_or_else(|| invalid("invalid mountinfo path escape"))?;
                let decoded = u8::try_from(
                    u16::from(octal[0] - b'0') * 64
                        + u16::from(octal[1] - b'0') * 8
                        + u16::from(octal[2] - b'0'),
                )
                .map_err(|_| invalid("invalid mountinfo path escape"))?;
                raw.push(decoded);
                escaped = &rest[3..];
            } else {
                raw.push(first);
            }
        }
        let path = Path::new(std::ffi::OsStr::from_bytes(&raw));
        if raw.is_empty() || raw.contains(&0) {
            return Err(invalid("invalid mountinfo path"));
        }
        Ok(path.to_path_buf())
    }

    #[cfg(target_os = "linux")]
    pub(super) fn require_same_mount(parent: &File, child: &File) -> io::Result<()> {
        if mount_id(parent)? != mount_id(child)? {
            return Err(invalid("capture entry is on a separate mount"));
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    fn mount_id(dir: &File) -> io::Result<u64> {
        let fdinfo = fs::read_to_string(format!("/proc/self/fdinfo/{}", dir.as_raw_fd()))?;
        fdinfo
            .lines()
            .find_map(|line| line.strip_prefix("mnt_id:"))
            .and_then(|id| id.trim().parse().ok())
            .ok_or_else(|| invalid("cannot identify capture directory mount"))
    }

    impl Table {
        #[cfg(target_os = "linux")]
        pub(super) fn open() -> io::Result<Self> {
            Self::parse(&fs::read("/proc/self/mountinfo")?)
        }

        fn parse(contents: &[u8]) -> io::Result<Self> {
            let mut mounts = Vec::new();
            for line in contents
                .split(|&byte| byte == b'\n')
                .filter(|line| !line.is_empty())
            {
                let mut fields = line.split(|&byte| byte == b' ');
                let invalid_mount = || invalid("invalid mountinfo entry");
                let id = fields
                    .next()
                    .and_then(|field| std::str::from_utf8(field).ok())
                    .and_then(|id| id.parse::<u64>().ok())
                    .ok_or_else(invalid_mount)?;
                let device = fields.nth(1).ok_or_else(invalid_mount)?.to_owned();
                let root = unescape_path(fields.next().ok_or_else(invalid_mount)?)?;
                let point = unescape_path(fields.next().ok_or_else(invalid_mount)?)?;
                if !point.is_absolute() {
                    return Err(invalid("invalid mountinfo mount point"));
                }
                mounts.push(Mount {
                    id,
                    device,
                    root,
                    point,
                });
            }
            Ok(Self(mounts))
        }

        #[cfg(target_os = "linux")]
        pub(super) fn origins(&self, path: &Path, dir: &File) -> io::Result<Vec<Origin<'_>>> {
            self.origins_at(path, mount_id(dir)?)
        }

        fn origins_at(&self, path: &Path, id: u64) -> io::Result<Vec<Origin<'_>>> {
            let mount = self
                .0
                .iter()
                .find(|mount| mount.id == id)
                .ok_or_else(|| invalid("capture mount changed while opening"))?;
            let relative = path
                .strip_prefix(&mount.point)
                .map_err(|_| invalid("capture path is outside its opened mount"))?;
            let mut origins = vec![Origin {
                device: &mount.device,
                path: mount.filesystem_root()?.join(relative),
            }];

            // The live store is a tree. Include known mounts below its root,
            // which can expose a different filesystem anywhere in that tree.
            // Namespace handles elsewhere have roots like net:[...], which
            // cannot describe a backing path in either capture tree.
            for nested in &self.0 {
                if nested.point != path && nested.point.starts_with(path) {
                    origins.push(Origin {
                        device: &nested.device,
                        path: nested.filesystem_root()?.to_owned(),
                    });
                }
            }
            Ok(origins)
        }
    }

    pub(super) fn overlap(first: &[Origin<'_>], second: &[Origin<'_>]) -> bool {
        first.iter().any(|a| {
            second
                .iter()
                .any(|b| a.device == b.device && paths_overlap(&a.path, &b.path))
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn ignores_namespace_handles_only_outside_capture_trees() {
            let table = Table::parse(
                br"11 1 8:3 / / rw - ext4 /dev/sda3 rw
12 11 0:4 net:[4026532412] /run/docker/netns/fixture rw - nsfs nsfs rw",
            )
            .unwrap();
            let live = table.origins_at(Path::new("/data/live"), 11).unwrap();
            let incoming = table.origins_at(Path::new("/data/incoming"), 11).unwrap();
            assert!(!overlap(&live, &incoming));
            assert!(table.origins_at(Path::new("/run"), 11).is_err());
            assert!(table
                .origins_at(Path::new("/run/docker/netns/fixture"), 12)
                .is_err());
            assert!(Table::parse(br"11 1 8:3 / relative rw - ext4 /dev/sda3 rw").is_err());
        }

        #[test]
        fn recognizes_a_bind_mount_of_a_live_descendant() {
            let table = Table::parse(
                br"11 1 8:3 / / rw - ext4 /dev/sda3 rw
12 11 8:3 /home/live\040library/notebook /isolated\040input rw - ext4 /dev/sda3 rw
13 11 8:3 /home/lively /elsewhere rw - ext4 /dev/sda3 rw",
            )
            .unwrap();
            let live = table
                .origins_at(Path::new("/home/live library"), 11)
                .unwrap();
            let incoming = table
                .origins_at(Path::new("/isolated input/page"), 12)
                .unwrap();
            let unrelated = table.origins_at(Path::new("/elsewhere"), 13).unwrap();
            assert!(overlap(&incoming, &live));
            assert!(!overlap(&unrelated, &live));
        }

        #[test]
        fn includes_a_different_filesystem_mounted_below_the_live_root() {
            let table = Table::parse(
                br"11 1 8:3 / / rw - ext4 /dev/sda3 rw
12 11 8:4 /native /home/live/notebook rw - ext4 /dev/sda4 rw
13 11 8:4 /native/images /spool rw - ext4 /dev/sda4 rw
14 11 8:5 /native /unrelated rw - ext4 /dev/sda5 rw",
            )
            .unwrap();
            let live = table.origins_at(Path::new("/home/live"), 11).unwrap();
            let spool = table.origins_at(Path::new("/spool"), 13).unwrap();
            let unrelated = table.origins_at(Path::new("/unrelated"), 14).unwrap();
            assert!(overlap(&spool, &live));
            assert!(!overlap(&unrelated, &live));
            assert!(table.origins_at(Path::new("/stale"), 13).is_err());
        }
    }
}
