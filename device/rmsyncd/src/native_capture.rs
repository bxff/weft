//! Retain two isolated native page versions without assigning them ancestry.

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

pub(crate) mod migration;

pub(crate) const LIVE_ROOT: &str = "/home/root/.local/share/remarkable/xochitl";
const MANIFEST_NAME: &str = "capture.json";
const READY_MANIFEST: &str = "ready.json";
const INBOX_RESCAN: Duration = Duration::from_secs(5);
pub(crate) fn is_digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
pub(crate) const MAX_PAGE_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) use weft_revisions::catalogue::MAX_ASSET_BYTES;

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
    #[serde(deserialize_with = "Option::deserialize")]
    page: Option<Page>,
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
    asset: Option<&'a str>,
}

impl Branch {
    fn payloads(&self) -> impl Iterator<Item = Payload<'_>> {
        self.page.iter().map(|p| Payload {
            file: &p.file, sha256: &p.sha256, asset: None,
        }).chain(self.assets.iter().map(|a| Payload {
            file: &a.file, sha256: &a.sha256, asset: Some(&a.name),
        }))
    }
}

impl Payload<'_> {
    fn limit(&self) -> u64 {
        if self.asset.is_some() { MAX_ASSET_BYTES } else { MAX_PAGE_BYTES }
    }
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

pub(crate) use weft_revisions::catalogue::uuid;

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
        if !matches!(self.version, 1 | 2)
            || !uuid(&self.capture_id)
            || !uuid(&self.doc)
            || !uuid(&self.page)
        {
            return Err(invalid("invalid capture version or UUID"));
        }
        let missing_pages =
            u8::from(self.local.page.is_none()) + u8::from(self.incoming.page.is_none());
        if missing_pages != self.version - 1 {
            return Err(invalid("capture page presence does not match its version"));
        }
        let mut filenames = HashSet::from([MANIFEST_NAME.to_owned()]);
        if let Some(name) = manifest_name.to_str() {
            filenames.insert(name.to_ascii_lowercase());
        }

        let mut payloads = Vec::new();
        for branch in [&self.local, &self.incoming] {
            let mut names = HashSet::new();
            for item in branch.payloads() {
                if let Some(name) = item.asset {
                    if !safe_basename(name) || !names.insert(name.to_ascii_lowercase()) {
                        return Err(invalid("invalid or duplicate native asset name"));
                    }
                }
                payloads.push(item);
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

pub(crate) fn regular_file(dir: &File, name: &OsStr, limit: u64) -> io::Result<File> {
    let mut components = Path::new(name).components();
    if !matches!(components.next(), Some(std::path::Component::Normal(part)) if part == name)
        || components.next().is_some()
    {
        return Err(invalid("invalid capture file name"));
    }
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
    let bytes = crate::store::read_stable(&file, MAX_MANIFEST_BYTES, None)?;
    if certify {
        file.sync_all()?;
    }
    Ok(bytes)
}

/// Hash in chunks to bound memory even when several images accompany a page.
pub(crate) fn hash_payload(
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
    leaf: &str,
    payload: &Payload<'_>,
    destination: Option<&File>,
    certify: bool,
) -> io::Result<()> {
    let name = OsStr::new(payload.file);
    let input = regular_file(source, OsStr::new(leaf), payload.limit())?;
    let mut output = destination.map(|dir| create_file(dir, name)).transpose()?;
    let digest = hash_payload(&input, payload.limit(), payload.asset.is_some(), output.as_mut())?;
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

pub(crate) fn directory(path: &Path) -> io::Result<File> {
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

pub(crate) fn check_directory_path(dir: &File, path: &Path) -> io::Result<()> {
    check_directory_identity(dir, &directory(path)?)
}

pub(crate) fn optional_directory(dir: &File, name: &OsStr) -> io::Result<Option<File>> {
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
        check_payload(capture, payload.file, payload, None, true)?;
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

pub(crate) fn remove_at(dir: &File, name: &OsStr, flags: libc::c_int) -> io::Result<()> {
    let name = CString::new(name.as_bytes())?;
    // SAFETY: the directory fd is live and the name is NUL-terminated.
    if unsafe { libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), flags) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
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
                    let _ = remove_at(spool, OsStr::new(&name), libc::AT_REMOVEDIR);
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
        let _ = remove_at(draft, OsStr::new(file), 0);
    }
    let _ = remove_at(draft, OsStr::new(manifest_name), 0);
    let _ = remove_at(parent, name, libc::AT_REMOVEDIR);
}

pub(crate) fn rename_new(dir: &File, from: &OsStr, to: &OsStr) -> io::Result<()> {
    rename_entries(dir, from, to, false)
}

pub(crate) fn exchange_entries(dir: &File, from: &OsStr, to: &OsStr) -> io::Result<()> {
    rename_entries(dir, from, to, true)
}

fn rename_entries(dir: &File, from: &OsStr, to: &OsStr, swap: bool) -> io::Result<()> {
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
            if swap { libc::RENAME_EXCHANGE } else { libc::RENAME_NOREPLACE },
        )
    };
    // SAFETY: The directory fd stays open and both names are NUL-terminated.
    #[cfg(target_os = "macos")]
    let result = unsafe {
        libc::renameatx_np(fd, from.as_ptr(), fd, to.as_ptr(),
            if swap { libc::RENAME_SWAP } else { libc::RENAME_EXCL })
    };
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let result = {
        let _ = (fd, from, to, swap);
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
    input: CaptureDirectory,
    spool: CaptureDirectory,
    spool_parent: File,
}

pub(crate) fn require_private(dir: &File, error: &'static str) -> io::Result<()> {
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

    fn child(&self, name: &str) -> io::Result<Option<Self>> {
        Ok(optional_directory(&self.file, OsStr::new(name))?.map(|file| Self {
            path: self.path.join(name),
            file,
        }))
    }

    fn check_path(&self) -> io::Result<()> {
        check_directory_path(&self.file, &self.path)
    }
}

fn check_roots(directories: &[&CaptureDirectory], native_root: &Path) -> io::Result<()> {
    check_locations(directories, native_root, None)
}

// Resolve every existing component, even if the live directory has not
// been created yet. A dangling symlink is an existing entry and must fail
// to resolve. On Linux the closest existing directory pins the mount.
fn live_location(path: &Path) -> io::Result<(PathBuf, PathBuf, Option<File>)> {
    // lstat on "link/" follows its final symlink. Strip trailing separators
    // and dot components without collapsing unresolved parent components.
    let absolute: PathBuf = std::path::absolute(path)?.components().collect();
    let mut ancestor = absolute.as_path();
    loop {
        match fs::symlink_metadata(ancestor) {
            Ok(_) => {
                let root = fs::canonicalize(ancestor)?;
                let rest = absolute.strip_prefix(ancestor).map_err(|_| invalid("invalid live path"))?;
                if rest.as_os_str().is_empty() {
                    let pinned = directory(&root)?;
                    return Ok((root.clone(), root, Some(pinned)));
                }
                // Opening a missing path's parent can trigger a host
                // automount. Only Linux needs its file for mount origins.
                let pinned = if cfg!(target_os = "linux") { Some(directory(&root)?) } else { None };
                return Ok((root.join(rest), root, pinned));
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound && ancestor.file_name().is_some() => {
                ancestor = ancestor.parent().ok_or_else(|| invalid("missing live path parent"))?;
            }
            Err(error) => return Err(error),
        }
    }
}

// A prospective child inherits its pinned parent's mount. Check the
// child's full path before creating anything, including a staging folder.
// Its parent may legitimately also contain an input in a different child.
fn check_locations(
    directories: &[&CaptureDirectory],
    native_root: &Path,
    child: Option<(&Path, &File)>,
) -> io::Result<()> {
    let locations: Vec<_> = directories.iter()
        .map(|dir| (dir.path.as_path(), &dir.file))
        .chain(child)
        .collect();
    #[cfg(target_os = "linux")]
    let mounts = mounts::Table::open()?;
    #[cfg(target_os = "linux")]
    let origins = locations
        .iter()
        .map(|(path, file)| mounts.origins(path, file))
        .collect::<io::Result<Vec<_>>>()?;

    for (index, (path, _)) in locations.iter().enumerate() {
        for (other_index, (other, _)) in locations[..index].iter().enumerate() {
            if overlaps(path, other)? {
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
        let (live, anchor, pinned) = live_location(live)?;
        if let Some((target, parent)) = child {
            // Two absent names have no inode yet. Look at the real parent
            // even if a bind mount exposes it at a different path.
            if let Some(Component::Normal(first)) = live.strip_prefix(&anchor)
                .map_err(|_| invalid("invalid live path"))?.components().next()
            {
                let a = parent.metadata()?;
                let b = fs::metadata(&anchor)?;
                if (a.dev(), a.ino()) == (b.dev(), b.ino()) {
                    let name = target.file_name().ok_or_else(|| invalid("missing target name"))?;
                    // Unicode case folding and normalization are filesystem
                    // specific. If either spelling is ambiguous, require an
                    // existing live root or a separate working parent.
                    if name.eq_ignore_ascii_case(first) || !name.is_ascii() || !first.is_ascii() {
                        return Err(invalid("cannot distinguish working and missing live directories"));
                    }
                }
            }
        }
        for (path, _) in &locations {
            if overlaps(path, &live)? {
                return Err(invalid(
                    "capture directories must be outside the live store",
                ));
            }
        }
        if let Some(pinned) = pinned {
            #[cfg(target_os = "linux")]
            {
                let live_origins = mounts.origins(&live, &pinned)?;
                if origins.iter().any(|origin| mounts::overlap(origin, &live_origins)) {
                    return Err(invalid("capture directories share a live store mount origin"));
                }
            }
            check_directory_path(&pinned, &anchor)?;
        }
    }
    for dir in directories {
        dir.check_path()?;
    }
    Ok(())
}

pub(crate) fn open_separate_capture_directory(path: &Path, native_root: &Path) -> io::Result<File> {
    let directory = CaptureDirectory::open(path)?;
    check_roots(&[&directory], native_root)?;
    Ok(directory.file)
}

/// A child of a private journal root inherits its separation from the
/// tablet store only if it is a real directory on the same mount.
pub(crate) fn private_child(root: &File, path: &Path) -> io::Result<File> {
    let error = || invalid("missing journal directory");
    let child = optional_directory(root, path.file_name().ok_or_else(error)?)?.ok_or_else(error)?;
    check_directory_path(&child, path)?;
    require_private(&child, "Private journal directory required")?;
    Ok(child)
}

const ARCHIVE_MARKERS: [&str; 2] = ["migration.json", "reconciliation.json"];

fn require_stock_working_path(path: &Path) -> io::Result<()> {
    for dir in path.ancestors() {
        for name in ARCHIVE_MARKERS {
            match dir.join(name).symlink_metadata() {
                Ok(_) => return Err(invalid("stock requires a working copy")),
                Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                Err(error) => return Err(error),
            }
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn check_stock_mounts(editor: &CaptureDirectory, path: &Path, stock_or_parent: &File) -> io::Result<()> {
    // Before the working directory exists its parent pins the destination
    // mount. Reject the same nested mounts as on installation and reopen.
    mounts::require_same_mount(&editor.file, stock_or_parent)?;
    let table = mounts::Table::open()?;
    table.reject_mounts_below(&editor.path)?;
    table.reject_mounts_below(path)
}

#[cfg(target_os = "linux")]
pub(crate) fn open_stock_library(path: &Path, live: &Path) -> io::Result<(File, File)> {
    require_stock_working_path(path)?;
    let stock = CaptureDirectory::open(path)?;
    let editor = CaptureDirectory::open(live)?;
    if stock.path != path || editor.path != live {
        return Err(invalid("stock and editor libraries require canonical paths"));
    }
    check_roots(&[&stock], live)?;
    require_private(&stock.file, "stock working copy must be private")?;
    check_stock_mounts(&editor, path, &stock.file)?;
    Ok((stock.file, editor.file))
}

#[cfg(target_os = "linux")]
pub(crate) fn check_replica_state_roots(editor: &Path, working: &Path) -> io::Result<()> {
    let editor_dir = CaptureDirectory::open(editor)?;
    let working = CaptureDirectory::open(working)?;
    if editor_dir.path != editor {
        return Err(invalid("replica state directories require canonical paths"));
    }
    check_roots(&[&editor_dir, &working], Path::new(LIVE_ROOT))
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
        input: source,
        spool,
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
    let spool = &roots.spool.file;
    let capture_name = format!("capture-{}", capture.capture_id.to_ascii_lowercase());
    let capture_name = OsStr::new(&capture_name);
    let receipt = roots.spool.path.join(capture_name);
    if verify_existing(spool, capture_name, &manifest, &payloads)? {
        for payload in &payloads {
            check_payload(source, payload.file, payload, None, false)?;
        }
        roots.spool_parent.sync_all()?;
        return Ok(receipt);
    }

    let (temp_name, draft) = create_draft(spool)?;
    let temp_name = OsStr::new(&temp_name);
    let prepare = || -> io::Result<()> {
        for payload in &payloads {
            check_payload(source, payload.file, payload, Some(&draft), true)?;
        }
        write_manifest(&draft, MANIFEST_NAME, &manifest)
    };
    let discard = || discard_draft(
        spool, temp_name, &draft, payloads.iter().map(|item| item.file), MANIFEST_NAME,
    );
    prepare().inspect_err(|_| discard())?;
    match rename_new(spool, temp_name, capture_name) {
        Ok(()) => spool.sync_all()?,
        Err(error) => {
            discard();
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
    receive_from(&roots.input.file, input_name, None, &roots)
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

pub(crate) enum AbsentSide {
    Local,
    Incoming,
}

struct FrozenPage<'a> {
    root: &'a CaptureDirectory,
    doc: &'a str,
    document: Option<CaptureDirectory>,
    page_name: String,
    absent: bool,
    asset_directory: Option<CaptureDirectory>,
}

impl<'a> FrozenPage<'a> {
    fn open(
        root: &'a CaptureDirectory,
        doc: &'a str,
        page: &str,
        absent: bool,
    ) -> io::Result<Self> {
        let document = root.child(doc)?;
        if document.is_none() && !absent {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "capture document is absent",
            ));
        }
        let asset_directory = match &document {
            Some(directory) => directory.child(page)?,
            None => None,
        };
        let view = Self {
            root,
            doc,
            document,
            page_name: format!("{page}.rm"),
            absent,
            asset_directory,
        };
        view.check_absent_page()?;
        Ok(view)
    }

    fn check_absent_page(&self) -> io::Result<()> {
        if !self.absent {
            return Ok(());
        }
        self.root.check_path()?;
        let Some(document) = &self.document else {
            if optional_directory(&self.root.file, OsStr::new(self.doc))?.is_some() {
                return Err(invalid("native document appeared while staging"));
            }
            return Ok(());
        };
        document.check_path()?;
        match regular_file(&document.file, OsStr::new(&self.page_name), MAX_PAGE_BYTES) {
            Ok(_) => Err(invalid("page declared absent exists in the capture view")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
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
            page: (!self.absent).then(|| Page {
                file: format!("{side}.rm"),
                sha256: "0".repeat(64),
            }),
            assets,
        })
    }

    // The same inventory drives the preflight digest and the checked copy.
    fn input<'b>(&'b self, item: &Payload<'b>) -> io::Result<(&'b File, &'b str)> {
        let (directory, name) = match item.asset {
            Some(name) => (&self.asset_directory, name),
            None => (&self.document, self.page_name.as_str()),
        };
        let dir = directory.as_ref().ok_or_else(|| invalid("missing staging directory"))?;
        Ok((&dir.file, name))
    }

    fn hash(&self, branch: &mut Branch) -> io::Result<()> {
        let digests = branch.payloads()
            .map(|item| {
                let (dir, name) = self.input(&item)?;
                let file = regular_file(dir, OsStr::new(name), item.limit())?;
                hash_payload(&file, item.limit(), item.asset.is_some(), None)
            })
            .collect::<io::Result<Vec<_>>>()?;
        let fields = branch.page.iter_mut().map(|p| &mut p.sha256)
            .chain(branch.assets.iter_mut().map(|a| &mut a.sha256));
        for (field, digest) in fields.zip(digests) {
            *field = digest;
        }
        Ok(())
    }

    fn copy(&self, draft: &File, branch: &Branch) -> io::Result<()> {
        for item in branch.payloads() {
            let (dir, name) = self.input(&item)?;
            check_payload(dir, name, &item, Some(draft), false)?;
        }
        Ok(())
    }

    fn verify_inventory(&self, page: &str, branch: &Branch) -> io::Result<()> {
        self.check_absent_page()?;
        let Some(document) = &self.document else {
            return Ok(());
        };
        document.check_path()?;
        let current = optional_directory(&document.file, OsStr::new(page))?;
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
    pub(crate) manifest_sha256: String,
}

fn sync_inbox(inbox: &File) -> io::Result<()> {
    inbox.sync_all()?;
    // The inbox itself may have been created just before staging began.
    open_at(inbox, OsStr::new(".."), libc::O_RDONLY | libc::O_DIRECTORY)?.sync_all()
}

struct ExistingStage {
    status: &'static str,
    path: PathBuf,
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
    for entry in fs::read_dir(&inbox.path)? {
        if entry?.file_name() == OsStr::new(&name) {
            return Ok(Some(ExistingStage { status, path: inbox.path.join(name), directory }));
        }
    }
    Err(invalid("existing capture directory has a different spelling"))
}

/// Stage two isolated, already quiescent views without opening the live store
/// for content or assigning either view a common ancestor.
pub(crate) fn stage(
    inbox: &Path,
    (local, incoming): (&Path, &Path),
    native_root: &Path,
    capture_id: &str,
    doc: &str,
    page: &str,
    absent: Option<AbsentSide>,
) -> io::Result<StageReceipt> {
    if !uuid(capture_id) || !uuid(doc) || !uuid(page) {
        return Err(invalid("invalid capture UUID"));
    }
    let inbox = CaptureDirectory::open(inbox)?;
    let local = CaptureDirectory::open(local)?;
    let incoming = CaptureDirectory::open(incoming)?;
    check_roots(&[&inbox, &local, &incoming], native_root)?;
    require_private(&inbox.file, "capture inbox must be private to the receiver")?;
    let local = FrozenPage::open(&local, doc, page, matches!(absent, Some(AbsentSide::Local)))?;
    let incoming = FrozenPage::open(
        &incoming,
        doc,
        page,
        matches!(absent, Some(AbsentSide::Incoming)),
    )?;
    let mut capture = Capture {
        version: if absent.is_some() { 2 } else { 1 },
        capture_id: capture_id.to_ascii_lowercase(),
        doc: doc.to_owned(),
        page: page.to_owned(),
        local: local.inventory("local")?,
        incoming: incoming.inventory("incoming")?,
    };
    let check_absence = || match absent {
        Some(AbsentSide::Local) => local.check_absent_page(),
        Some(AbsentSide::Incoming) => incoming.check_absent_page(),
        None => Ok(()),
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
    let id = &capture.capture_id;
    let receipt = |status, directory| StageReceipt {
        status,
        directory,
        manifest_sha256: hex::encode(Sha256::digest(&manifest)),
    };
    let reuse = |original: &File| -> io::Result<_> {
        // Hash outside the lock. A ready job may become retained in the meantime.
        verify_frozen(original, READY_MANIFEST, &manifest, &payloads)?;
        let _lock = InboxLock::take(&inbox.file)?;
        let job = find_stage(&inbox, id)?
            .ok_or_else(|| invalid("staged capture was removed during retry"))?;
        check_directory_identity(original, &job.directory)?;
        check_absence()?;
        sync_inbox(&inbox.file)?;
        Ok(receipt(job.status, job.path))
    };
    let existing = {
        let _lock = InboxLock::take(&inbox.file)?;
        find_stage(&inbox, id)?
    };
    if let Some(job) = existing {
        return reuse(&job.directory);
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

        let lock = InboxLock::take(&inbox.file)?;
        if let Some(job) = find_stage(&inbox, id)? {
            drop(lock);
            return reuse(&job.directory);
        }
        let ready = format!("ready-{id}");
        check_inbox_entry(&inbox.file, draft_name, &draft)?;
        check_absence()?;
        rename_new(&inbox.file, draft_name, OsStr::new(&ready))?;
        published = true;
        check_inbox_entry(&inbox.file, OsStr::new(&ready), &draft)?;
        sync_inbox(&inbox.file)?;
        Ok(receipt("ready", inbox.path.join(ready)))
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
    let inbox = &roots.input.file;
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
    roots.input.check_path()?;
    roots.spool.check_path()?;
    check_inbox_entry(inbox, name, &source)?;
    // The producer must keep this directory immutable until acknowledgment.
    // Rename is exclusive and keeps the producer's original inode and bytes.
    rename_new(inbox, name, retained)?;
    *acknowledged = true;
    check_inbox_entry(inbox, retained, &source)
}

fn scan_inbox(roots: &CaptureRoots) -> io::Result<()> {
    roots.input.check_path()?;
    roots.spool.check_path()?;
    let mut acknowledged = false;
    for entry in fs::read_dir(&roots.input.path)? {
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
        roots.input.file.sync_all()?;
    }
    Ok(())
}

pub(crate) fn watch_inbox(inbox: &Path, spool: &Path, native_root: &Path) -> io::Result<()> {
    let roots = open_roots(inbox, spool, native_root)?;
    require_private(
        &roots.input.file,
        "capture inbox must be private to the receiver",
    )?;
    // Certify an acknowledgment a previous process might have renamed before
    // it stopped. An acknowledgment is written only after the durable archive.
    sync_inbox(&roots.input.file)?;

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
        watcher.watch(&roots.input.path, RecursiveMode::NonRecursive)?;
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
    #[cfg(target_os = "linux")]
    use super::{check_directory_path, directory};
    use super::{invalid, paths_overlap};
    use std::ffi::OsString;
    #[cfg(target_os = "linux")]
    use std::fs::{self, File};
    use std::io;
    #[cfg(target_os = "linux")]
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStringExt;
    use std::path::{Component, Path, PathBuf};

    #[derive(Debug)]
    struct Mount {
        id: u64,
        device: Vec<u8>,
        root: PathBuf,
        point: PathBuf,
        overlay: Option<Vec<u8>>,
    }

    impl Mount {
        fn origin(&self, path: &Path) -> io::Result<Origin<'_>> {
            if !self.root.is_absolute() {
                return Err(invalid("capture mount root is not a filesystem path"));
            }
            let relative = path
                .strip_prefix(&self.point)
                .map_err(|_| invalid("capture path is outside its opened mount"))?;
            Ok(Origin {
                device: &self.device,
                path: self.root.join(relative),
            })
        }
    }

    pub(super) struct Table {
        mounts: Vec<Mount>,
        ambient_overlay_device: Option<Vec<u8>>,
    }

    #[derive(Debug)]
    pub(super) struct Origin<'a> {
        device: &'a [u8],
        path: PathBuf,
    }

    fn mountinfo_bytes(mut escaped: &[u8]) -> io::Result<Vec<u8>> {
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
        if raw.is_empty() || raw.contains(&0) {
            return Err(invalid("invalid mountinfo path"));
        }
        Ok(raw)
    }

    fn unescape_path(escaped: &[u8]) -> io::Result<PathBuf> {
        Ok(PathBuf::from(OsString::from_vec(mountinfo_bytes(escaped)?)))
    }

    fn backing_path(raw: Vec<u8>) -> io::Result<PathBuf> {
        let path = PathBuf::from(OsString::from_vec(raw));
        if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
            return Err(invalid(
                "capture overlay backing path must be absolute and stable",
            ));
        }
        Ok(path)
    }

    // The legacy lowerdir value has its own quoting below mountinfo's octal
    // escapes. A single colon separates merged layers, two start data layers.
    fn legacy_backing_paths(raw: &[u8], lower: bool) -> io::Result<Vec<PathBuf>> {
        let mut chars = raw.iter().copied().peekable();
        let mut paths = Vec::new();
        let mut path = Vec::new();
        let mut data = false;
        while let Some(byte) = chars.next() {
            match byte {
                b'\\' => path.push(
                    chars
                        .next()
                        .ok_or_else(|| invalid("invalid overlay path escape"))?,
                ),
                b':' if lower => {
                    paths.push(backing_path(std::mem::take(&mut path))?);
                    if chars.next_if_eq(&b':').is_some() {
                        data = true;
                    } else if data {
                        return Err(invalid("invalid overlay data layer order"));
                    }
                }
                _ => path.push(byte),
            }
        }
        paths.push(backing_path(path)?);
        Ok(paths)
    }

    fn overlay_backing_paths(options: &[u8]) -> io::Result<Vec<PathBuf>> {
        let mut paths = Vec::new();
        let (mut legacy, mut lower, mut data, mut upper, mut work) =
            (false, false, false, false, false);
        for entry in options.split(|&byte| byte == b',') {
            let Some(equal) = entry.iter().position(|&byte| byte == b'=') else {
                continue;
            };
            let value = &entry[equal + 1..];
            match &entry[..equal] {
                b"lowerdir" if !lower && !data => {
                    paths.extend(legacy_backing_paths(&mountinfo_bytes(value)?, true)?);
                    lower = true;
                    legacy = true;
                }
                b"lowerdir+" if !legacy && !data => {
                    paths.push(backing_path(mountinfo_bytes(value)?)?);
                    lower = true;
                }
                b"datadir+" if !legacy && lower => {
                    paths.push(backing_path(mountinfo_bytes(value)?)?);
                    data = true;
                }
                key @ (b"upperdir" | b"workdir") => {
                    let seen = if key == b"upperdir" {
                        &mut upper
                    } else {
                        &mut work
                    };
                    if std::mem::replace(seen, true) {
                        return Err(invalid("duplicate overlay backing option"));
                    }
                    let raw = mountinfo_bytes(value)?;
                    if raw.contains(&b'\\') {
                        // New kernels can render an FD's literal path under the
                        // same option name as a backslash-escaped string path.
                        paths.extend(legacy_backing_paths(&raw, false)?);
                    }
                    paths.push(backing_path(raw)?);
                }
                b"lowerdir" | b"lowerdir+" | b"datadir+" => {
                    return Err(invalid("invalid overlay lower layer options"));
                }
                _ => {}
            }
        }
        if !lower || upper != work {
            return Err(invalid("capture overlay backing roots are unavailable"));
        }
        Ok(paths)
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
        pub(super) fn reject_mounts_below(&self, path: &Path) -> io::Result<()> {
            if self.mounts.iter().any(|mount| mount.point != path && mount.point.starts_with(path)) {
                return Err(invalid("native library contains a separate mount"));
            }
            Ok(())
        }

        #[cfg(target_os = "linux")]
        pub(super) fn open() -> io::Result<Self> {
            let root = mount_id(&directory(Path::new("/"))?)?;
            Self::parse(&fs::read("/proc/self/mountinfo")?)?.with_ambient_mount(root)
        }

        fn with_ambient_mount(mut self, id: u64) -> io::Result<Self> {
            let root = self.mount(id)?;
            if root.point != Path::new("/") {
                return Err(invalid("capture namespace root mount changed"));
            }
            if root.overlay.is_some() {
                self.ambient_overlay_device = Some(root.device.clone());
            }
            Ok(self)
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
                fields
                    .by_ref()
                    .find(|&field| field == b"-")
                    .ok_or_else(invalid_mount)?;
                let filesystem = fields.next().ok_or_else(invalid_mount)?;
                let super_options = fields.nth(1).ok_or_else(invalid_mount)?;
                mounts.push(Mount {
                    id,
                    device,
                    root,
                    point,
                    overlay: (filesystem == b"overlay").then(|| super_options.to_owned()),
                });
            }
            Ok(Self {
                mounts,
                ambient_overlay_device: None,
            })
        }

        fn mount(&self, id: u64) -> io::Result<&Mount> {
            self.mounts
                .iter()
                .find(|mount| mount.id == id)
                .ok_or_else(|| invalid("capture mount changed while opening"))
        }

        #[cfg(target_os = "linux")]
        pub(super) fn origins(&self, path: &Path, dir: &File) -> io::Result<Vec<Origin<'_>>> {
            self.origins_at(path, mount_id(dir)?, &|backing| {
                let dir = directory(backing).map_err(|error| {
                    io::Error::new(
                        error.kind(),
                        format!("cannot verify capture overlay backing path {backing:?}: {error}"),
                    )
                })?;
                check_directory_path(&dir, backing)?;
                mount_id(&dir)
            })
        }

        fn origins_at(
            &self,
            path: &Path,
            id: u64,
            resolve: &impl Fn(&Path) -> io::Result<u64>,
        ) -> io::Result<Vec<Origin<'_>>> {
            let mount = self.mount(id)?;
            let mut origins = vec![mount.origin(path)?];
            self.add_backing_origins(mount, resolve, &mut Vec::new(), &mut origins)?;

            // The live store is a tree. Include known mounts below its root,
            // which can expose a different filesystem anywhere in that tree.
            // Namespace handles elsewhere have roots like net:[...], which
            // cannot describe a backing path in either capture tree.
            for nested in &self.mounts {
                if nested.point != path && nested.point.starts_with(path) {
                    origins.push(nested.origin(&nested.point)?);
                    self.add_backing_origins(nested, resolve, &mut Vec::new(), &mut origins)?;
                }
            }
            Ok(origins)
        }

        fn add_backing_origins<'a>(
            &'a self,
            mount: &'a Mount,
            resolve: &impl Fn(&Path) -> io::Result<u64>,
            overlays: &mut Vec<&'a [u8]>,
            origins: &mut Vec<Origin<'a>>,
        ) -> io::Result<()> {
            let Some(options) = mount.overlay.as_deref() else {
                return Ok(());
            };
            // A container normally starts inside an overlay whose host paths
            // are inaccessible. Treat that filesystem and its binds as opaque.
            let device = mount.device.as_slice();
            if self.ambient_overlay_device.as_deref() == Some(device) {
                return Ok(());
            }
            if overlays.contains(&device) {
                return Err(invalid("capture overlay backing origins are cyclic"));
            }
            overlays.push(device);
            for path in overlay_backing_paths(options)? {
                let backing = self.mount(resolve(&path)?)?;
                // Use the whole layer root. OverlayFS can redirect a lookup
                // beyond the path's corresponding subdirectory of a layer.
                origins.push(backing.origin(&path)?);
                self.add_backing_origins(backing, resolve, overlays, origins)?;
            }
            overlays.pop();
            Ok(())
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

        fn unused_backing(path: &Path) -> io::Result<u64> {
            panic!("unexpected backing lookup for {path:?}");
        }

        #[test]
        fn ignores_namespace_handles_only_outside_capture_trees() {
            let table = Table::parse(
                br"11 1 8:3 / / rw - ext4 /dev/sda3 rw
12 11 0:4 net:[4026532412] /run/docker/netns/fixture rw - nsfs nsfs rw",
            )
            .unwrap();
            let live = table
                .origins_at(Path::new("/data/live"), 11, &unused_backing)
                .unwrap();
            let incoming = table
                .origins_at(Path::new("/data/incoming"), 11, &unused_backing)
                .unwrap();
            assert!(!overlap(&live, &incoming));
            assert!(table
                .origins_at(Path::new("/run"), 11, &unused_backing)
                .is_err());
            assert!(table
                .origins_at(Path::new("/run/docker/netns/fixture"), 12, &unused_backing)
                .is_err());
            assert!(Table::parse(br"11 1 8:3 / relative rw - ext4 /dev/sda3 rw").is_err());
        }

        #[cfg(target_os = "linux")]
        #[test]
        fn independent_nested_mounts_need_a_separate_library_check() {
            let table = Table::parse(
                br"11 1 8:3 / / rw - ext4 /dev/sda3 rw
12 11 0:4 / /data/live/nested rw - tmpfs tmpfs rw",
            ).unwrap();
            let live = Path::new("/data/live");
            let working = Path::new("/data/working");
            let from = table.origins_at(live, 11, &unused_backing).unwrap();
            let to = table.origins_at(working, 11, &unused_backing).unwrap();
            assert!(!overlap(&from, &to));
            assert!(table.reject_mounts_below(live).is_err());
            table.reject_mounts_below(working).unwrap();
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
                .origins_at(Path::new("/home/live library"), 11, &unused_backing)
                .unwrap();
            let incoming = table
                .origins_at(Path::new("/isolated input/page"), 12, &unused_backing)
                .unwrap();
            let unrelated = table
                .origins_at(Path::new("/elsewhere"), 13, &unused_backing)
                .unwrap();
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
            let live = table
                .origins_at(Path::new("/home/live"), 11, &unused_backing)
                .unwrap();
            let spool = table
                .origins_at(Path::new("/spool"), 13, &unused_backing)
                .unwrap();
            let unrelated = table
                .origins_at(Path::new("/unrelated"), 14, &unused_backing)
                .unwrap();
            assert!(overlap(&spool, &live));
            assert!(!overlap(&unrelated, &live));
            assert!(table
                .origins_at(Path::new("/stale"), 13, &unused_backing)
                .is_err());
        }

        #[test]
        fn decodes_overlay_backing_paths_in_both_option_forms() {
            let cases: &[(&[u8], &[&str])] = &[
                (br"rw,lowerdir=/layer\134:colon:/layer\040space:/layer\134\134slash::/data\134:1::/data2,upperdir=/upper\040name:colon,workdir=/work\011name",
                 &["/layer:colon", "/layer space", "/layer\\slash", "/data:1", "/data2", "/upper name:colon", "/work\tname"]),
                (br"rw,lowerdir+=/one:layer,lowerdir+=/comma\054layer,datadir+=/literal\134data,upperdir=/upper\134\134name,workdir=/work,metacopy=on",
                 &["/one:layer", "/comma,layer", "/literal\\data", "/upper\\name", "/upper\\\\name", "/work"]),
            ];
            for (options, expected) in cases {
                assert_eq!(
                    overlay_backing_paths(options).unwrap(),
                    expected.iter().map(PathBuf::from).collect::<Vec<_>>()
                );
            }
            for invalid in [
                "rw",
                "rw,lowerdir=relative",
                "rw,lowerdir=/one/../live",
                "rw,lowerdir=/one:::/two",
                "rw,lowerdir=/one::/data:/two",
                "rw,lowerdir+=/one,lowerdir=/two",
                "rw,datadir+=/data",
                "rw,lowerdir=/one,upperdir=/upper",
            ] {
                assert!(
                    overlay_backing_paths(invalid.as_bytes()).is_err(),
                    "{invalid}"
                );
            }
        }

        #[test]
        fn checks_relevant_overlay_layers_and_bind_aliases_but_not_ambient_layers() {
            let table = Table::parse(br"11 1 0:40 / / rw - overlay overlay rw,lowerdir=/outside
12 11 0:40 /library /ambient-alias rw - overlay overlay rw,lowerdir=/outside
13 11 0:41 / /view rw - overlay overlay rw,lowerdir=/ambient-alias/native,upperdir=/upper,workdir=/work
14 11 0:41 /sub /bind-view rw - overlay overlay rw,lowerdir=/ambient-alias/native,upperdir=/upper,workdir=/work
15 11 0:42 / /library/inside rw - overlay overlay rw,lowerdir=/other
16 11 0:43 / /unrelated rw - overlay overlay rw,lowerdir=/unavailable")
                .unwrap().with_ambient_mount(11).unwrap();
            let resolve = |backing: &Path| match backing.to_str().unwrap() {
                "/ambient-alias/native" => Ok(12),
                "/upper" | "/work" | "/other" => Ok(11),
                _ => Err(invalid("test backing unavailable")),
            };
            let live = table
                .origins_at(Path::new("/library"), 11, &resolve)
                .unwrap();
            let ordinary = table
                .origins_at(Path::new("/ordinary"), 11, &unused_backing)
                .unwrap();
            let ambient = table
                .origins_at(Path::new("/ambient-alias/native"), 12, &unused_backing)
                .unwrap();
            let view = table.origins_at(Path::new("/view"), 13, &resolve).unwrap();
            let alias = table
                .origins_at(Path::new("/bind-view"), 14, &resolve)
                .unwrap();
            let other = table
                .origins_at(Path::new("/other"), 11, &unused_backing)
                .unwrap();
            assert!(overlap(&live, &ambient));
            assert!(overlap(&live, &view));
            assert!(overlap(&live, &alias));
            assert!(overlap(&live, &other));
            assert!(!overlap(&ordinary, &view));
            assert!(table
                .origins_at(Path::new("/unrelated"), 16, &resolve)
                .is_err());
        }

        #[test]
        fn follows_stacked_overlay_paths_and_rejects_a_cycle() {
            let table = Table::parse(
                br"11 1 8:3 / / rw - ext4 /dev/sda3 rw
12 11 0:41 / /inner rw - overlay overlay rw,lowerdir=/live
13 11 0:42 / /outer rw - overlay overlay rw,lowerdir=/inner/sub
14 11 0:43 / /cycle rw - overlay overlay rw,lowerdir=/cycle/sub",
            )
            .unwrap();
            let resolve = |backing: &Path| match backing.to_str().unwrap() {
                "/live" => Ok(11),
                "/inner/sub" => Ok(12),
                "/cycle/sub" => Ok(14),
                _ => Err(invalid("test backing unavailable")),
            };
            let live = table
                .origins_at(Path::new("/live"), 11, &unused_backing)
                .unwrap();
            let outer = table.origins_at(Path::new("/outer"), 13, &resolve).unwrap();
            assert!(overlap(&live, &outer));
            assert!(table.origins_at(Path::new("/cycle"), 14, &resolve).is_err());
        }
    }
}
