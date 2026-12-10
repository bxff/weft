//! Retain stable native page versions for their paired Weft account. Only stock and
//! Xochitl write the native store. Inotify and D-Bus notifications wake a
//! scan; neither is a proof of which revision produced the bytes.
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsStr,
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Read, Write},
    os::fd::AsRawFd,
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use notify::{RecursiveMode, Watcher};
use serde_json::Value;
use tokio::sync::Notify;

use crate::{
    cloud::CloudConfig,
    native_capture::{check_directory_path, free_bytes, open_at, StockAssetArchive, STOCK_FREE_RESERVE},
    stock_events::{StockEvents, StockWake},
    stock_intake::{uuid, DiscoveryMetadata, IntakeStatus, Preflight, StockIntake},
    store::{sha256_hex, sync_directory, FileStamp},
};

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
mod native_return;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
use native_return::NativeReturn;

const MAX_PAGE: u64 = 32 << 20;
const MAX_CATALOGUE: u64 = 4 << 20;
const MAX_OUTBOX: u64 = 256 << 20;
const PREPARING: &str = ".stock-preparing.";
const STOCK_BRANCH: &str = ".stock-branch.";
const MAX_PARENTS: usize = 128;
const MAX_CONTEXT: u64 = (37 * MAX_PARENTS) as u64;
const MAX_CAPTURE: u64 = MAX_PAGE + MAX_CONTEXT;
type Ancestors = BTreeSet<String>;

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn directory(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(path)
}

pub(crate) fn private_directory(path: &Path) -> io::Result<()> {
    match fs::DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => sync_directory(
            path.parent()
                .ok_or_else(|| invalid("missing state parent"))?,
        )?,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
        Err(e) => return Err(e),
    }
    let meta = directory(path)?.metadata()?;
    if path.canonicalize()? != path
        || meta.mode() & 0o077 != 0
        || meta.uid() != unsafe { libc::geteuid() }
    {
        return Err(invalid("stock observation state must be private"));
    }
    Ok(())
}

fn file_stamp(file: &File, limit: u64) -> io::Result<FileStamp> {
    let m = file.metadata()?;
    if !m.is_file() || m.nlink() != 1 || m.len() > limit {
        return Err(invalid("unsupported native file"));
    }
    FileStamp::from_metadata(&m).ok_or_else(|| invalid("file identity unavailable"))
}

fn read_capture(file: &File, before: &FileStamp, limit: u64) -> io::Result<Vec<u8>> {
    let mut bytes = vec![];
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit
        || bytes.len() as u64 != file.metadata()?.len()
        || *before != file_stamp(file, limit)?
    {
        return Err(invalid("native file changed during capture"));
    }
    Ok(bytes)
}

fn read_stable(dir: &File, name: &str, limit: u64) -> io::Result<(FileStamp, Vec<u8>)> {
    let file = open_at(dir, OsStr::new(name), libc::O_RDONLY)?;
    let before = file_stamp(&file, limit)?;
    let bytes = read_capture(&file, &before, limit)?;
    let after = open_at(dir, OsStr::new(name), libc::O_RDONLY)?;
    if before != file_stamp(&after, limit)? {
        return Err(invalid("native file changed during capture"));
    }
    Ok((before, bytes))
}

#[derive(PartialEq, Eq)]
struct Catalogue {
    members: Vec<String>,
    discovery: Option<DiscoveryMetadata>,
    ancestors: Ancestors,
    stamps: Vec<(String, FileStamp)>,
}

impl Catalogue {
    fn read(root: &File, doc: &str) -> io::Result<Option<Self>> {
        let mut id = doc.to_owned();
        let mut stamps = Vec::new();
        let mut seen = BTreeSet::new();
        let mut discovery = None;
        loop {
            if !uuid(&id) || !seen.insert(id.clone()) || seen.len() > 64 {
                return Err(invalid("invalid native ancestry"));
            }
            let name = format!("{id}.metadata");
            let (stamp, bytes) = read_stable(root, &name, MAX_CATALOGUE)?;
            let meta: Value = serde_json::from_slice(&bytes)?;
            let kind = if id == doc {
                "DocumentType"
            } else {
                "CollectionType"
            };
            if meta["type"].as_str() != Some(kind)
                || meta
                    .get("deleted")
                    .is_some_and(|v| v.as_bool() != Some(false))
            {
                return Ok(None);
            }
            if id == doc {
                discovery = meta["visibleName"]
                    .as_str()
                    .filter(|name| {
                        !name.trim().is_empty()
                            && name.len() <= 240
                            && !name.chars().any(char::is_control)
                    })
                    .map(|title| DiscoveryMetadata {
                        title: title.to_owned(),
                        times: ["createdTime", "lastModified", "lastOpened"].map(|key| {
                            meta[key]
                                .as_str()?
                                .parse::<u64>()
                                .ok()
                                .filter(|n| *n <= 9_007_199_254_740_991)
                        }),
                    });
            }
            stamps.push((name, stamp));
            match meta["parent"].as_str() {
                Some("") => break,
                Some("trash") => return Ok(None),
                Some(parent) => id = parent.to_owned(),
                None => return Err(invalid("missing native parent")),
            }
        }
        let name = format!("{doc}.content");
        let (stamp, bytes) = read_stable(root, &name, MAX_CATALOGUE)?;
        stamps.push((name, stamp));
        let content: Value = serde_json::from_slice(&bytes)?;
        if content["fileType"] != "notebook" {
            return Ok(None);
        }
        let mut pages = Vec::new();
        let mut ids = BTreeSet::new();
        let modern = content.get("cPages").is_some();
        let entries = if modern && content["formatVersion"] == 2 {
            content.pointer("/cPages/pages")
        } else if !modern && matches!(content["formatVersion"].as_u64(), None | Some(1)) {
            content.get("pages")
        } else {
            None
        };
        let entries = entries
            .and_then(Value::as_array)
            .ok_or_else(|| invalid("unsupported native catalogue"))?;
        for entry in entries {
            let id = (if modern { &entry["id"] } else { entry })
                .as_str()
                .filter(|id| uuid(id))
                .ok_or_else(|| invalid("invalid native page ID"))?;
            if !ids.insert(id) {
                return Err(invalid("duplicate native page"));
            }
            if let Some(deleted) = entry.get("deleted") {
                match deleted["value"].as_i64() {
                    Some(0) => (),
                    Some(1) => continue,
                    _ => return Err(invalid("ambiguous native deletion")),
                }
            }
            pages.push(id.to_owned());
        }
        seen.remove(doc);
        let single_blank = modern
            && entries.len() == 1
            && pages.len() == 1
            && entries[0]
                .pointer("/template/value")
                .and_then(Value::as_str)
                == Some("Blank")
            && (entries[0].get("redir").is_none()
                || entries[0].pointer("/redir/value").and_then(Value::as_i64) == Some(-1))
            && (content.get("pageCount").is_none() || content["pageCount"].as_u64() == Some(1));
        Ok(Some(Self {
            members: pages,
            discovery: if single_blank && seen.is_empty() {
                discovery
            } else {
                None
            },
            ancestors: seen,
            stamps,
        }))
    }

    fn unchanged(&self, root: &File) -> io::Result<bool> {
        for (name, stamp) in &self.stamps {
            if file_stamp(
                &open_at(root, OsStr::new(name), libc::O_RDONLY)?,
                MAX_CATALOGUE,
            )? != *stamp
            {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

pub(crate) fn eligible_page(path: &Path, doc: &str, page: &str, excluded: &[String]) -> bool {
    page_catalogue(path, doc, page, excluded).is_some()
}

fn page_catalogue(path: &Path, doc: &str, page: &str, excluded: &[String]) -> Option<Catalogue> {
    let root = directory(path).ok()?;
    let scope = Catalogue::read(&root, doc).ok()??;
    (scope.members.iter().any(|id| id == page)
        && !excluded.iter().any(|id| id == doc || scope.ancestors.contains(id))
        && scope.unchanged(&root).unwrap_or(false)).then_some(scope)
}

pub(crate) fn page_ancestry(path: &Path, doc: &str, page: &str) -> Option<Vec<String>> {
    Some(page_catalogue(path, doc, page, &[])?.stamps.into_iter().map(|(name, _)| name).collect())
}

fn parent_header(parents: &Ancestors) -> String {
    if parents.is_empty() {
        "root".into()
    } else {
        parents.iter().cloned().collect::<Vec<_>>().join(",")
    }
}

fn parse_parents(header: &[u8], digest: &str) -> Option<Ancestors> {
    if sha256_hex(header) != digest {
        return None;
    }
    let header = std::str::from_utf8(header).ok()?;
    if header == "root" {
        return Some(Ancestors::new());
    }
    let mut parents = Ancestors::new();
    for parent in header.split(',') {
        if !uuid(parent) || parents.len() == MAX_PARENTS || !parents.insert(parent.to_owned()) {
            return None;
        }
    }
    (parent_header(&parents) == header).then_some(parents)
}

fn hex_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn capture_parts(name: &str) -> Option<(&str, &str, &str, &str)> {
    let mut parts = name.split('.');
    let (doc, page, digest, context) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    (parts.next().is_none() && uuid(doc) && uuid(page) && hex_digest(digest) && hex_digest(context))
        .then_some((doc, page, digest, context))
}

fn capture_header(root: &File, name: &str, context: &str) -> io::Result<(FileStamp, Ancestors)> {
    let file = open_at(root, OsStr::new(name), libc::O_RDONLY)?;
    let stamp = file_stamp(&file, MAX_CAPTURE)?;
    let mut header = Vec::new();
    BufReader::new(file.take(MAX_CONTEXT)).read_until(b'\n', &mut header)?;
    if header.pop() != Some(b'\n')
        || stamp
            != file_stamp(
                &open_at(root, OsStr::new(name), libc::O_RDONLY)?,
                MAX_CAPTURE,
            )?
    {
        return Err(invalid("invalid stock capture ancestry header"));
    }
    let parents =
        parse_parents(&header, context).ok_or_else(|| invalid("invalid stock capture ancestry"))?;
    Ok((stamp, parents))
}

fn body_offset(frame: &[u8], digest: &str, context: &str) -> Option<usize> {
    let end = frame
        .iter()
        .take(MAX_CONTEXT as usize)
        .position(|byte| *byte == b'\n')?;
    parse_parents(&frame[..end], context)?;
    let start = end + 1;
    let body = &frame[start..];
    (!body.is_empty() && body.len() as u64 <= MAX_PAGE && sha256_hex(body) == digest)
        .then_some(start)
}

type CaptureKey = (String, String);
type CaptureStamps = BTreeMap<CaptureKey, (FileStamp, String)>;

struct RecoveryDelivery {
    seed: Arc<StockRecovery>,
    library: Arc<File>,
    queue: Arc<File>,
}

pub(crate) struct StockRecovery {
    epoch: String,
    unchanged: BTreeSet<String>,
    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    writes: Option<Arc<crate::stock_broker::RelayWrites>>,
    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    creations: Option<Arc<crate::stock_broker::StockCreations>>,
}

impl StockRecovery {
    pub(crate) fn suppresses(&self, capture: &str) -> bool {
        if self.unchanged.contains(capture) {
            return true;
        }
        #[cfg(all(feature = "paired-broker", target_os = "linux"))]
        if let Some((doc, page, digest, context)) = capture_parts(capture) {
            return self.writes.as_ref().is_some_and(|writes| writes.owns_capture(doc, page, digest, context))
                || self.creations.as_ref().is_some_and(|creations| creations.owns_capture(doc, page, digest, context));
        }
        false
    }
}

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
impl StockRecovery {
    pub(crate) fn new(epoch: String) -> Self {
        Self { epoch, unchanged: BTreeSet::new(), writes: None, creations: None }
    }

    pub(crate) fn track_relay_writes(&mut self, writes: Arc<crate::stock_broker::RelayWrites>) {
        self.writes = Some(writes);
    }

    pub(crate) fn track_creations(&mut self, creations: Arc<crate::stock_broker::StockCreations>) {
        self.creations = Some(creations);
    }

    pub(crate) fn remember(&mut self, path: &Path, digest: Option<&str>, parents: &Option<Ancestors>) {
        let Some(doc) = path.parent().and_then(Path::to_str).filter(|doc| uuid(doc)) else { return };
        let Some(file) = path.file_name().and_then(OsStr::to_str) else { return };
        let Some(page) = file.strip_suffix(".rm.remote").or_else(|| file.strip_suffix(".rm"))
            .filter(|page| uuid(page)) else { return };
        if let (Some(digest), Some(parents)) = (digest, parents) {
            let context = sha256_hex(parent_header(parents).as_bytes());
            self.unchanged.insert(format!("{doc}.{page}.{digest}.{context}"));
        }
    }
}

fn check_root(path: &Path, pinned: &File) -> io::Result<()> {
    let old = pinned.metadata()?;
    let current = directory(path)?.metadata()?;
    if (old.dev(), old.ino()) != (current.dev(), current.ino()) {
        return Err(invalid("observed library directory changed"));
    }
    Ok(())
}

struct Outbox {
    files: PathBuf,
    directory: Arc<File>,
    used: u64,
    asset_archive: Option<StockAssetArchive>,
    recovery: Option<Arc<StockRecovery>>,
    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    native_return: Option<Arc<NativeReturn>>,
    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    stock_completed: Option<(Arc<crate::stock_events::StockCompletions>, u64, crate::stock_events::CompletedPages)>,
}

impl Outbox {
    fn open(path: PathBuf) -> io::Result<Self> {
        private_directory(&path)?;
        let directory = Arc::new(directory(&path)?);
        if unsafe { libc::flock(directory.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(io::Error::last_os_error());
        }
        #[cfg(target_os = "linux")]
        let files = PathBuf::from(format!("/proc/self/fd/{}", directory.as_raw_fd()));
        #[cfg(not(target_os = "linux"))]
        let files = path;
        let mut outbox = Self {
            files,
            directory,
            used: 0,
            asset_archive: None,
            recovery: None,
            #[cfg(all(feature = "paired-broker", target_os = "linux"))]
            native_return: None,
            #[cfg(all(feature = "paired-broker", target_os = "linux"))]
            stock_completed: None,
        };
        outbox.recover_preparations()?;
        outbox.used = outbox.count_bytes()?;
        Ok(outbox)
    }

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    fn stock_finished(&self, doc: &str, page: &str, stamp: &FileStamp) -> bool {
        self.stock_completed.as_ref().is_some_and(|(fence, generation, docs)| {
            docs.get(doc).and_then(|pages| pages.get(page)) == Some(stamp) && fence.is_current(*generation)
        })
    }

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    fn stock_proof(&self, doc: &str, page: &str, stamp: &FileStamp, save: impl FnOnce() -> io::Result<()>) -> io::Result<bool> {
        let Some((fence, generation, docs)) = &self.stock_completed else { return Ok(false) };
        if docs.get(doc).and_then(|pages| pages.get(page)) != Some(stamp) { return Ok(false) }
        Ok(fence.while_current(*generation, save).transpose()?.is_some())
    }

    fn count_bytes(&self) -> io::Result<u64> {
        let mut used: u64 = 0;
        for entry in fs::read_dir(&self.files)? {
            match entry?.metadata() {
                Ok(m) => used = used.saturating_add(m.len().max(4096)),
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            }
        }
        Ok(used)
    }

    fn recover_preparations(&self) -> io::Result<()> {
        for entry in fs::read_dir(&self.files)?.collect::<io::Result<Vec<_>>>()? {
            let name = entry.file_name();
            let Some((target, suffix)) = name
                .to_str()
                .and_then(|name| name.strip_prefix(PREPARING))
                .and_then(|name| name.rsplit_once('.'))
            else {
                continue;
            };
            if suffix.len() != 6 || !suffix.bytes().all(|b| b.is_ascii_alphanumeric()) {
                continue;
            }
            let Some((_, _, digest, context)) = capture_parts(target.strip_prefix(STOCK_BRANCH).unwrap_or(target)) else {
                continue;
            };
            let Some(name) = name.to_str() else { continue };
            let Ok((_, bytes)) = read_stable(&self.directory, name, MAX_CAPTURE) else {
                continue;
            };
            if body_offset(&bytes, digest, context).is_none() {
                // Incomplete and legacy files stay available for inspection.
                continue;
            }
            match read_stable(&self.directory, target, MAX_CAPTURE) {
                Ok((_, existing)) if existing == bytes => {
                    // Sync the existing copy before releasing the known duplicate.
                    open_at(&self.directory, OsStr::new(target), libc::O_RDONLY)?.sync_all()?;
                    fs::remove_file(entry.path())?;
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    open_at(&self.directory, OsStr::new(name), libc::O_RDONLY)?.sync_all()?;
                    fs::rename(entry.path(), self.files.join(target))?;
                }
                _ => continue,
            }
            self.directory.sync_all()?;
        }
        Ok(())
    }

    fn stage(
        &mut self,
        doc: &str,
        page: &str,
        parents: &str,
        context: &str,
        bytes: &[u8],
    ) -> io::Result<()> {
        let digest = sha256_hex(bytes);
        let name = format!("{doc}.{page}.{digest}.{context}");
        if self.recovery.as_ref().is_some_and(|recovery| recovery.suppresses(&name)) {
            return Ok(());
        }
        self.stage_frame(&name, &digest, parents, context, bytes)
    }

    fn stage_frame(&mut self, name: &str, digest: &str, parents: &str, context: &str, bytes: &[u8]) -> io::Result<()> {
        let target = self.files.join(name);
        if target.try_exists()? {
            // Existing content may be an interrupted capture. Do not cache a
            // native file as staged until its retained copy has been verified.
            let (_, saved) = read_stable(&self.directory, name, MAX_CAPTURE)?;
            if body_offset(&saved, digest, context).is_none() {
                return Err(invalid("retained native version failed its digest check"));
            }
            return Ok(());
        }
        // Account for a temporary file and leave free space for the stock editor.
        let n = ((bytes.len() + parents.len() + 1) as u64).max(4096);
        let available = free_bytes(&self.directory)?;
        // Delivery removes acknowledged files on another task. Recount only
        // near the limit, instead of scanning the outbox on every pen save.
        if self.used.saturating_add(n) > MAX_OUTBOX {
            self.used = self.count_bytes()?;
        }
        if self.used.saturating_add(n) > MAX_OUTBOX || available < STOCK_FREE_RESERVE + n {
            return Err(io::Error::other(
                "stock outbox full; retained versions are pending",
            ));
        }
        let prefix = format!("{PREPARING}{name}.");
        let temp = tempfile::Builder::new()
            .prefix(&prefix)
            .rand_bytes(6)
            .tempfile_in(&self.files)?;
        // The addressable preparation survives a crash or interrupted write.
        let (mut file, prepared) = temp.keep().map_err(|error| error.error)?;
        self.used += n;
        file.write_all(parents.as_bytes())?;
        file.write_all(b"\n")?;
        file.write_all(bytes)?;
        file.sync_all()?;
        self.directory.sync_all()?;
        fs::rename(prepared, target)?;
        self.directory.sync_all()
    }
}

fn no_assets(docdir: &File, page: &str) -> io::Result<bool> {
    match open_at(docdir, OsStr::new(page), libc::O_RDONLY) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(true),
        Ok(_) => Ok(false),
        Err(e) => Err(e),
    }
}

fn capture_doc(
    dir: &File,
    doc: &str,
    selected_pages: Option<&BTreeSet<String>>,
    outbox: &mut Outbox,
    known: &mut CaptureStamps,
) -> io::Result<()> {
    let Some(catalogue) = Catalogue::read(dir, doc)? else {
        return Ok(());
    };
    let native = open_at(dir, OsStr::new(doc), libc::O_RDONLY | libc::O_DIRECTORY)?;
    let pinned = native.metadata()?;
    let parents = parent_header(&catalogue.ancestors);
    let context = sha256_hex(parents.as_bytes());
    for page in catalogue
        .members
        .iter()
        .filter(|page| selected_pages.is_none_or(|ids| ids.contains(*page)))
    {
        if let Some(archive) = outbox.asset_archive.as_mut() {
            match no_assets(&native, page) {
                Ok(false) => {
                    let result = archive.retain(doc, page, || {
                        let current = open_at(dir, OsStr::new(doc),
                            libc::O_RDONLY | libc::O_DIRECTORY)?.metadata()?;
                        if (current.dev(), current.ino()) != (pinned.dev(), pinned.ino())
                            || !catalogue.unchanged(dir)?
                        {
                            return Err(invalid("native catalogue changed during asset capture"));
                        }
                        Ok(())
                    });
                    match result {
                        Ok(true) => continue,
                        Ok(false) => (),
                        Err(error) => {
                            eprintln!("stock observation: could not retain {doc}/{page} and its assets: {error}");
                            continue;
                        }
                    }
                }
                Ok(true) => (),
                Err(error) => {
                    eprintln!("stock observation: could not inspect assets for {doc}/{page}: {error}");
                    continue;
                }
            }
        }
        let mut capture = |suffix: &str| -> io::Result<()> {
            let name = format!("{page}{suffix}");
            let file = match open_at(&native, OsStr::new(&name), libc::O_RDONLY) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
                result => result?,
            };
            let key = (doc.to_owned(), name.clone());
            let stamp = file_stamp(&file, MAX_PAGE)?;
            #[cfg(all(feature = "paired-broker", target_os = "linux"))]
            let stock_completed = suffix == ".rm" && outbox.stock_finished(doc, page, &stamp);
            #[cfg(not(all(feature = "paired-broker", target_os = "linux")))]
            let stock_completed = false;
            if (!stock_completed && known
                .get(&key)
                .is_some_and(|(prior, ancestry)| *prior == stamp && *ancestry == context))
                || !no_assets(&native, page)?
            {
                return Ok(());
            }
            // Reopening the path could select a replacement file.
            let bytes = read_capture(&file, &stamp, MAX_PAGE)?;
            if bytes.is_empty() {
                return Ok(());
            }
            let current =
                open_at(dir, OsStr::new(doc), libc::O_RDONLY | libc::O_DIRECTORY)?.metadata()?;
            if (current.dev(), current.ino()) != (pinned.dev(), pinned.ino())
                || !no_assets(&native, page)?
                || !catalogue.unchanged(dir)?
            {
                return Err(invalid("native catalogue changed during capture"));
            }
            #[cfg(all(feature = "paired-broker", target_os = "linux"))]
            if let Some(sender) = outbox.native_return.clone() {
                sender.capture(outbox, dir, doc, page, &parents, &context, &bytes, &stamp, suffix == ".rm")?;
                known.insert(key, (stamp, context.clone()));
                return Ok(());
            }
            outbox.stage(doc, page, &parents, &context, &bytes)?;
            known.insert(key, (stamp, context.clone()));
            Ok(())
        };
        // The editor can consume a stock conflict file after the next wake.
        // Retain it before copying the ordinary page.
        for suffix in [".rm.remote", ".rm"] {
            if let Err(error) = capture(suffix) {
                eprintln!("stock observation: could not retain {doc}/{page}{suffix}: {error}");
            }
        }
    }
    Ok(())
}

#[cfg(test)]
fn scan(
    store: &Path,
    wake: StockWake,
    outbox: &mut Outbox,
    known: &mut CaptureStamps,
) -> io::Result<bool> {
    let root = directory(store)?;
    scan_pinned(store, &root, wake, outbox, known)
}

fn scan_pinned(
    _store: &Path,
    root: &File,
    wake: StockWake,
    outbox: &mut Outbox,
    known: &mut CaptureStamps,
) -> io::Result<bool> {
    // A folder's move changes the scope of its descendants without rewriting
    // their metadata. Page-only wakes still scan just the changed pages.
    let folder_changed = match &wake {
        StockWake::Documents(docs) => docs.iter().any(|(id, pages)| {
            pages.is_none()
                && read_stable(root, &format!("{id}.metadata"), MAX_CATALOGUE)
                    .ok()
                    .and_then(|(_, bytes)| serde_json::from_slice::<Value>(&bytes).ok())
                    .is_some_and(|metadata| metadata["type"] == "CollectionType")
        }),
        StockWake::FullScan => false,
    };
    let docs = match wake {
        StockWake::Documents(ids) if !folder_changed => ids,
        _ => {
            let mut ids = BTreeMap::new();
            #[cfg(target_os = "linux")]
            let entries = fs::read_dir(format!("/proc/self/fd/{}", AsRawFd::as_raw_fd(root)))?;
            #[cfg(not(target_os = "linux"))]
            let entries = fs::read_dir(_store)?;
            for entry in entries {
                let name = entry?.file_name();
                if let Some(id) = name
                    .to_str()
                    .and_then(|n| n.strip_suffix(".metadata"))
                    .filter(|id| uuid(id))
                {
                    ids.insert(id.to_string(), None);
                }
            }
            ids
        }
    };
    for (doc, pages) in docs {
        if let Err(e) = capture_doc(root, &doc, pages.as_ref(), outbox, known) {
            eprintln!("stock observation: could not retain document {doc}: {e}");
        }
    }
    Ok(folder_changed)
}

fn capture_id(name: &str) -> String {
    let hash = sha256_hex(name.as_bytes());
    format!(
        "{}-{}-8{}-a{}-{}",
        &hash[..8],
        &hash[8..12],
        &hash[13..16],
        &hash[17..20],
        &hash[20..32]
    )
}

#[derive(PartialEq, Eq)]
struct PageScope {
    catalogue: Catalogue,
    directory: (u64, u64),
}

fn page_scope(store: &Path, doc: &str, page: &str) -> io::Result<Option<PageScope>> {
    let root = directory(store)?;
    let Some(catalogue) = Catalogue::read(&root, doc)? else {
        return Ok(None);
    };
    if !catalogue.members.iter().any(|id| id == page) {
        return Ok(None);
    }
    let native = open_at(&root, OsStr::new(doc), libc::O_RDONLY | libc::O_DIRECTORY)?;
    let page_file = open_at(&native, OsStr::new(&format!("{page}.rm")), libc::O_RDONLY)?;
    let current =
        open_at(&root, OsStr::new(doc), libc::O_RDONLY | libc::O_DIRECTORY)?.metadata()?;
    let pinned = native.metadata()?;
    if (current.dev(), current.ino()) != (pinned.dev(), pinned.ino())
        || file_stamp(&page_file, MAX_PAGE).is_err()
        || !no_assets(&native, page)?
        || !catalogue.unchanged(&root)?
    {
        return Ok(None);
    }
    Ok(Some(PageScope {
        catalogue,
        directory: (pinned.dev(), pinned.ino()),
    }))
}

fn visible_scope(store: &Path, doc: &str, page: &str) -> Option<PageScope> {
    match page_scope(store, doc, page) {
        Ok(scope) => scope,
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => {
            eprintln!("stock observation: cannot verify current page: {e}");
            None
        }
    }
}

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) fn paired_ink_scope(store: &Path, doc: &str, page: &str, excluded: &[String]) -> Option<(String, Vec<String>)> {
    let scope = page_scope(store, doc, page).ok()??;
    if excluded.iter().any(|id| id == doc || scope.catalogue.ancestors.contains(id)) {
        return None;
    }
    let native = store.join(doc);
    if [
        store.join(format!("{doc}.cloudarchive")),
        store.join(format!("{doc}.tombstone")),
        native.join(format!("{page}.rm.remote")),
        native.join(format!("{page}.rm.tmp")),
    ].iter().any(|path| !path.symlink_metadata().is_err_and(|e| e.kind() == io::ErrorKind::NotFound)) {
        return None;
    }
    Some((
        parent_header(&scope.catalogue.ancestors),
        scope.catalogue.stamps.into_iter().map(|(name, _)| name).collect(),
    ))
}

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) fn ancestry_header(catalogue_files: &[String]) -> String {
    let ordered = catalogue_files.iter().skip(1)
        .filter_map(|name| name.strip_suffix(".metadata"))
        .collect::<Vec<_>>();
    if ordered.is_empty() { "root".into() } else { ordered.join(",") }
}

// Discovery sends only an ordinary v6 ink scene. The relay validates its
// full semantics. Never send unknown block kinds or image sidecars here.
pub(crate) fn ordinary_discovery_page(bytes: &[u8]) -> bool {
    native_page_matches(bytes, |kind| matches!(kind, 0 | 1 | 2 | 4 | 5 | 9 | 10 | 13))
}

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) fn paired_asset_free_page(bytes: &[u8]) -> bool {
    // These are the native block kinds supported by rm-format apart from images.
    native_page_matches(bytes, |kind| matches!(kind, 0..=10 | 13))
}

fn native_page_matches(bytes: &[u8], allows_kind: impl Fn(u8) -> bool) -> bool {
    let Some(mut blocks) = bytes.strip_prefix(b"reMarkable .lines file, version=6          ")
    else {
        return false;
    };
    let mut seen = 0_u16;
    while !blocks.is_empty() {
        let Some(header) = blocks.get(..8) else {
            return false;
        };
        let len = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
        let kind = header[7];
        if len == 0
            || header[4] != 0
            || header[5] > header[6]
            || !allows_kind(kind)
        {
            return false;
        }
        let Some(rest) = blocks[8..].get(len..) else {
            return false;
        };
        blocks = rest;
        seen |= 1 << kind;
    }
    const SCENE: u16 = (1 << 1) | (1 << 2) | (1 << 4) | (1 << 9);
    seen & SCENE == SCENE
}

fn discovery_generation(
    store: &Path,
    doc: &str,
    page: &str,
    scope: &PageScope,
    bytes: &[u8],
) -> io::Result<Option<FileStamp>> {
    let root = directory(store)?;
    for suffix in ["pdf", "epub", "pagedata", "tombstone"] {
        let sidecar = format!("{doc}.{suffix}");
        match open_at(&root, OsStr::new(&sidecar), libc::O_RDONLY) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            _ => return Ok(None),
        }
    }
    let native = open_at(&root, OsStr::new(doc), libc::O_RDONLY | libc::O_DIRECTORY)?;
    let page_file = format!("{page}.rm");
    for entry in fs::read_dir(store.join(doc))? {
        if entry?.file_name() != page_file.as_str() {
            return Ok(None);
        }
    }
    let (stamp, current) = read_stable(&native, &page_file, MAX_PAGE)?;
    let metadata = native.metadata()?;
    if (metadata.dev(), metadata.ino()) != scope.directory
        || current != bytes
        || visible_scope(store, doc, page).as_ref() != Some(scope)
    {
        return Ok(None);
    }
    Ok(Some(stamp))
}

fn no_nonroot_capture(
    outbox: &Path,
    doc: &str,
    page: &str,
    digest: &str,
    context: &str,
) -> io::Result<bool> {
    let legacy = format!("{doc}.{page}.{digest}");
    for entry in fs::read_dir(outbox)? {
        let name = entry?.file_name();
        let Some(name) = name.to_str() else { continue };
        if name == legacy {
            return Ok(false);
        }
        let framed = name
            .strip_prefix(PREPARING)
            .and_then(|n| n.rsplit_once('.'))
            .map_or(name, |(n, _)| n);
        if let Some((d, p, sha, other)) = capture_parts(framed) {
            if (d, p, sha) == (doc, page, digest) && other != context {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

async fn deliver(
    outbox: &Path,
    store: &Path,
    config_path: &Path,
    original: &[u8],
    client: &StockIntake,
    recovery: Option<&RecoveryDelivery>,
) -> io::Result<()> {
    let check_source = || {
        if fs::read(config_path)? != original {
            return Err(invalid("Weft pairing changed"));
        }
        if let Some(recovery) = recovery {
            check_directory_path(&recovery.library, store)?;
            check_directory_path(&recovery.queue, outbox)?;
        }
        Ok(())
    };
    check_source()?;
    let root = match recovery {
        Some(recovery) => recovery.queue.try_clone()?,
        None => directory(outbox)?,
    };
    #[cfg(target_os = "linux")]
    let pinned_path = PathBuf::from(format!("/proc/self/fd/{}", root.as_raw_fd()));
    #[cfg(target_os = "linux")]
    let queue_path = if recovery.is_some() { &pinned_path } else { outbox };
    #[cfg(not(target_os = "linux"))]
    let queue_path = outbox;
    let mut queued = Vec::new();
    let mut antecedents = BTreeMap::<(String, String, String), Option<Ancestors>>::new();
    for entry in fs::read_dir(queue_path)? {
        let entry = entry?;
        let Some(name) = entry.file_name().into_string().ok() else {
            continue;
        };
        let Some((doc, page, digest, context)) = capture_parts(&name) else {
            continue;
        };
        if recovery.is_some_and(|recovery| recovery.seed.suppresses(&name)) {
            continue;
        }
        let key = (doc.to_owned(), page.to_owned(), digest.to_owned());
        let group = antecedents
            .entry(key.clone())
            .or_insert_with(|| Some(Ancestors::new()));
        match capture_header(&root, &name, context) {
            Ok((stamp, parents)) => {
                if let Some(known) = group {
                    known.extend(parents);
                    if known.len() > MAX_PARENTS {
                        *group = None;
                    }
                }
                queued.push((name, key, stamp));
            }
            Err(_) => *group = None,
        }
    }
    for (name, key, stamp) in queued {
        let Some((doc, page, digest, context)) = capture_parts(&name) else {
            continue;
        };
        let Some(Some(source)) = antecedents.get(&key) else {
            continue;
        };
        let Some(scope) = visible_scope(store, doc, page) else {
            continue;
        };
        let all_parents = source
            .union(&scope.catalogue.ancestors)
            .cloned()
            .collect::<Ancestors>();
        if all_parents.len() > MAX_PARENTS {
            continue;
        }
        let parents = parent_header(&all_parents);
        check_source()?;
        let capture = match recovery {
            Some(recovery) => capture_id(&format!("isolated-stock-v1:{}:{name}", recovery.seed.epoch)),
            None => capture_id(&name),
        };
        let receipt = match client
            .preflight(doc, page, &capture, digest, &parents)
            .await
        {
            Ok(Preflight::Received(status)) => enough_status(status, recovery),
            Ok(Preflight::UnknownPage) if recovery.is_some() => continue,
            Ok(admission) => {
                let discovery = matches!(admission, Preflight::UnknownPage);
                let metadata = if discovery {
                    let Some(metadata) = scope
                        .catalogue
                        .discovery
                        .as_ref()
                        .filter(|_| all_parents.is_empty())
                    else {
                        continue;
                    };
                    Some(metadata)
                } else {
                    None
                };
                let Ok((actual, mut frame)) = read_stable(&root, &name, MAX_CAPTURE) else {
                    continue;
                };
                let Some(offset) = body_offset(&frame, digest, context).filter(|_| actual == stamp)
                else {
                    eprintln!("stock observation: capture {capture} failed its digest check");
                    continue;
                };
                frame.drain(..offset);
                // Both checks must follow validation of the retained body.
                if visible_scope(store, doc, page).as_ref() != Some(&scope) {
                    continue;
                }
                check_source()?;
                if let Some(metadata) = metadata {
                    if !ordinary_discovery_page(&frame)
                        || !no_nonroot_capture(outbox, doc, page, digest, context)?
                    {
                        continue;
                    }
                    let Ok(Some(before)) = discovery_generation(store, doc, page, &scope, &frame)
                    else {
                        continue;
                    };
                    match client
                        .preflight_discovery(doc, page, &capture, digest)
                        .await
                    {
                        Ok(()) => {
                            if !capture_header(&root, &name, context)
                                .is_ok_and(|(current, _)| current == stamp)
                                || !no_nonroot_capture(outbox, doc, page, digest, context)?
                                || !discovery_generation(store, doc, page, &scope, &frame)
                                    .is_ok_and(|after| after.as_ref() == Some(&before))
                            {
                                continue;
                            }
                            if fs::read(config_path)? != original {
                                return Err(invalid("Weft pairing changed"));
                            }
                            client
                                .submit_discovery(doc, page, &capture, digest, metadata, frame)
                                .await
                        }
                        Err(error) => Err(error),
                    }
                } else {
                    client
                        .submit_historical(doc, page, &capture, digest, &parents, frame)
                        .await
                        .and_then(|status| enough_status(status, recovery))
                }
            }
            Err(e) => Err(e),
        };
        match receipt {
            Ok(_) if visible_scope(store, doc, page).as_ref() == Some(&scope) => {
                check_source()?;
                let retained = capture_header(&root, &name, context)
                    .is_ok_and(|(current, _)| current == stamp);
                if retained {
                    fs::remove_file(queue_path.join(&name))?;
                    root.sync_all()?;
                }
            }
            Ok(_) => (),
            Err(e) => {
                eprintln!("stock observation: relay has not acknowledged capture {capture}: {e}")
            }
        }
    }
    Ok(())
}

fn enough_status(status: IntakeStatus, recovery: Option<&RecoveryDelivery>) -> Result<(), crate::stock_intake::IntakeError> {
    if recovery.is_some() && status != IntakeStatus::Held {
        return Err("isolated stock recovery did not return a held receipt".into());
    }
    Ok(())
}

pub async fn run(
    store: &Path,
    config_path: &Path,
    events: StockEvents,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    observe(store, config_path, events, None, None,
        #[cfg(all(feature = "paired-broker", target_os = "linux"))]
        None,
    ).await
}

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) async fn retain_isolated(
    store: &Path,
    root: &File,
    config_path: &Path,
    events: StockEvents,
    retention: &Path,
    pairing_config: &[u8],
    recovery: Option<StockRecovery>,
    native: Option<(Arc<crate::stock_broker::RelayWrites>, Option<crate::stock_broker::EditorProcess>)>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    observe(store, config_path, events, Some((retention, root, pairing_config)), recovery, native).await
}

async fn observe(
    store: &Path,
    config_path: &Path,
    events: StockEvents,
    retention: Option<(&Path, &File, &[u8])>,
    recovery: Option<StockRecovery>,
    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    native: Option<(Arc<crate::stock_broker::RelayWrites>, Option<crate::stock_broker::EditorProcess>)>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let original = fs::read(config_path)?;
    if retention.is_some_and(|(_, _, expected)| original != expected) {
        return Err(invalid("Weft pairing changed before isolated capture").into());
    }
    let config: CloudConfig = serde_json::from_slice(&original)?;
    let client = (retention.is_none() || recovery.is_some()).then(|| StockIntake::new(&config)).transpose()?;
    let parent = retention.map(|(path, _, _)| path).or_else(|| config_path.parent())
        .ok_or_else(|| invalid("missing Weft configuration directory"))?;
    let _parent = crate::native_capture::open_separate_capture_directory(parent, store)?;
    let pinned = Arc::new(match retention { Some((_, root, _)) => root.try_clone()?, None => directory(store)? });
    let pairing = sha256_hex(&serde_json::to_vec(&[&config.url, &config.token])?);
    let recovery = recovery.map(Arc::new);
    let epoch = recovery.as_ref().map(|recovery| recovery.epoch.as_str());
    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    let epoch = epoch.or_else(|| native.as_ref().and_then(|(writes, _)| writes.stock_epoch()));
    let queue = match epoch {
        Some(epoch) => format!("stock-recovery-{pairing}-{epoch}"),
        None => format!("stock-outbox-{pairing}"),
    };
    let path = parent.join(queue);
    private_directory(&path)?;
    let _separate_outbox = crate::native_capture::open_separate_capture_directory(&path, store)?;
    let wake = events.file_waker();
    let watched_root = store.to_owned();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let Ok(event) = event else {
            wake(None, None);
            return;
        };
        if event.need_rescan() {
            wake(None, None);
            return;
        }
        if let notify::EventKind::Access(access) = event.kind {
            if access != notify::event::AccessKind::Close(notify::event::AccessMode::Write) {
                return;
            }
        }
        for path in event.paths {
            let Ok(relative) = path.strip_prefix(&watched_root) else {
                continue;
            };
            let mut components = relative.iter();
            let Some(first) = components.next().and_then(OsStr::to_str) else {
                continue;
            };
            let child = components.next();
            let doc = if child.is_some() {
                Some(first)
            } else {
                first
                    .strip_suffix(".metadata")
                    .or_else(|| first.strip_suffix(".content"))
                    .or_else(|| uuid(first).then_some(first))
            };
            if let Some(doc) = doc.filter(|id| uuid(id)) {
                let page = child
                    .and_then(OsStr::to_str)
                    .and_then(|name| {
                        if components.next().is_none() {
                            name.strip_suffix(".rm")
                                .or_else(|| name.strip_suffix(".rm.tmp"))
                                .or_else(|| name.strip_suffix(".rm.remote"))
                        } else {
                            Some(name) // page asset directory
                        }
                    })
                    .filter(|id| uuid(id));
                wake(Some(doc.to_owned()), page.map(str::to_owned));
            }
        }
    })?;
    watcher.watch(store, RecursiveMode::Recursive)?;
    let mut known = BTreeMap::new();
    let mut outbox = Outbox::open(path.clone())?;
    outbox.recovery = recovery.clone();
    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    let native_sender = native.map(|(writes, editor)| NativeReturn::new(writes, editor)).transpose()?.map(Arc::new);
    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    { outbox.native_return = native_sender.clone(); }
    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    if let Some(native) = &native_sender {
        native.release_unclaimed(&outbox, None, Some(Duration::ZERO))?;
    }
    let asset_path = parent.join(format!("stock-assets-{pairing}"));
    let dispatch = Arc::new(Notify::new());
    let sender_wake = Arc::clone(&dispatch);
    let send_path = path.clone();
    let send_config = config_path.to_owned();
    let send_store = store.to_owned();
    let send_original = original.clone();
    let sender_ownership = outbox.directory.clone();
    let recovery = recovery.map(|seed| RecoveryDelivery {
        seed,
        library: pinned.clone(),
        queue: sender_ownership.clone(),
    });
    let sender = tokio::spawn(async move {
        let _ownership = sender_ownership.clone();
        #[cfg(all(feature = "paired-broker", target_os = "linux"))]
        let has_sender = client.is_some() || native_sender.is_some();
        #[cfg(not(all(feature = "paired-broker", target_os = "linux")))]
        let has_sender = client.is_some();
        if !has_sender {
            return std::future::pending().await;
        }
        #[cfg(all(feature = "paired-broker", target_os = "linux"))]
        let retry = Duration::from_secs(if native_sender.is_some() { 10 } else { 30 });
        #[cfg(not(all(feature = "paired-broker", target_os = "linux")))]
        let retry = Duration::from_secs(30);
        #[cfg(all(feature = "paired-broker", target_os = "linux"))]
        let mut after = None;
        loop {
            if fs::read(&send_config)? != send_original {
                return Err(invalid("Weft pairing changed"));
            }
            #[cfg(all(feature = "paired-broker", target_os = "linux"))]
            if let Some(native) = &native_sender {
                after = native.deliver(&sender_ownership, &send_path, after).await?;
            }
            if let Some(client) = &client {
                if let Err(error) = deliver(
                    &send_path, &send_store, &send_config, &send_original, client, recovery.as_ref(),
                ).await {
                    eprintln!("stock observation: {error}");
                }
            }
            tokio::select! { _ = sender_wake.notified() => (), _ = tokio::time::sleep(retry) => () }
        }
        #[allow(unreachable_code)]
        Ok::<(), io::Error>(())
    });
    struct StopSender(tokio::task::AbortHandle);
    impl Drop for StopSender {
        fn drop(&mut self) {
            self.0.abort();
        }
    }
    let _stop_sender = StopSender(sender.abort_handle());
    tokio::pin!(sender);
    let full_scan_every = Duration::from_secs(60);
    let mut interval = tokio::time::interval_at(
        tokio::time::Instant::now() + full_scan_every,
        full_scan_every,
    );
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        let wake = tokio::select! {
            result=&mut sender=>return Err(result?.err().unwrap_or_else(||invalid("stock sender stopped")).into()),
            event=events.next()=>event,

            _=interval.tick()=>StockWake::FullScan,
        };
        if fs::read(config_path)? != original {
            return Err(invalid("Weft pairing changed").into());
        }
        check_root(store, &pinned)?;
        if outbox.recovery.is_some() {
            check_directory_path(&outbox.directory, &path)?;
        }
        if outbox.asset_archive.is_none() && matches!(wake, StockWake::FullScan) {
            match private_directory(&asset_path).and_then(|_| StockAssetArchive::open(&asset_path, store)).and_then(|archive| {
                archive.check_library(&pinned)?;
                Ok(archive)
            }) {
                Ok(archive) => outbox.asset_archive = Some(archive),
                Err(error) => eprintln!("stock observation: asset recovery is unavailable ({error}); retrying"),
            }
        }
        #[cfg(all(feature = "paired-broker", target_os = "linux"))]
        let wake = {
            let completions = events.completions();
            let (generation, completed) = completions.take();
            let mut wake = wake;
            if let StockWake::Documents(docs) = &mut wake {
                for doc in completed.keys() {
                    docs.insert(doc.clone(), None);
                }
            }
            outbox.stock_completed = Some((completions, generation, completed));
            wake
        };
        let previous = outbox.used;
        #[cfg(all(feature = "paired-broker", target_os = "linux"))]
        let full_scan = matches!(wake, StockWake::FullScan);
        let folder_changed = scan_pinned(store, &pinned, wake, &mut outbox, &mut known)?;
        #[cfg(all(feature = "paired-broker", target_os = "linux"))]
        let released = if let Some(native) = &outbox.native_return {
            let completed = outbox.stock_completed.as_ref().map(|(_, _, pages)| pages);
            native.release_unclaimed(&outbox, completed, full_scan.then_some(full_scan_every))?
        } else {
            false
        };
        #[cfg(not(all(feature = "paired-broker", target_os = "linux")))]
        let released = false;
        if released || folder_changed || outbox.used != previous {
            dispatch.notify_one();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::atomic_write_durable;
    use axum::{
        body::Bytes,
        http::{HeaderMap, StatusCode},
        response::IntoResponse,
        routing::get,
        Json, Router,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};

    const DOC: &str = "11111111-1111-4111-a111-111111111111";
    const OTHER: &str = "33333333-3333-4333-a333-333333333333";
    const PAGE: &str = "22222222-2222-4222-a222-222222222222";
    const BYTES: &[u8] = b"fixture native page bytes";
    const PARENT_A: &str = "44444444-4444-4444-a444-444444444444";
    const PARENT_B: &str = "55555555-5555-4555-a555-555555555555";

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    #[tokio::test]
    async fn isolated_retention_keeps_matching_page_ids_in_separate_outboxes() {
        use crate::stock_events::broker_wakes;

        let workspace = tempfile::tempdir().unwrap();
        let editor = workspace.path().join("editor");
        let stock = workspace.path().join("stock");
        let editor_state = workspace.path().join("editor-retention");
        let stock_state = workspace.path().join("stock-retention");
        for path in [&editor, &stock, &editor_state, &stock_state] {
            private_directory(path).unwrap();
        }
        notebook(&editor, DOC);
        notebook(&stock, DOC);
        let stock_bytes = b"separate stock version";
        fs::write(stock.join(DOC).join(format!("{PAGE}.rm")), stock_bytes).unwrap();
        let config_path = workspace.path().join("cloud.json");
        let config = br#"{"url":"not an HTTP URL","token":"fixture"}"#;
        fs::write(&config_path, config).unwrap();
        let cloud: CloudConfig = serde_json::from_slice(config).unwrap();
        assert!(StockIntake::new(&cloud).is_err());
        let pairing = sha256_hex(&serde_json::to_vec(&[cloud.url, cloud.token]).unwrap());
        let editor_root = directory(&editor).unwrap();
        let stock_root = directory(&stock).unwrap();
        let (editor_events, _) = broker_wakes(None);
        let (stock_events, _) = broker_wakes(None);
        let editor_observed = retain_isolated(&editor, &editor_root, &config_path, editor_events, &editor_state, config, None, None);
        let stock_observed = retain_isolated(&stock, &stock_root, &config_path, stock_events, &stock_state, config, None, None);
        let has_capture = |state: &Path, bytes: &[u8]| {
            let context = sha256_hex(b"root");
            let path = state.join(format!("stock-outbox-{pairing}/{DOC}.{PAGE}.{}.{context}", sha256_hex(bytes)));
            fs::read(path).is_ok_and(|saved| saved.strip_prefix(b"root\n") == Some(bytes))
        };
        tokio::select! {
            result = editor_observed => panic!("editor retention exited: {result:?}"),
            result = stock_observed => panic!("stock retention exited: {result:?}"),
            result = tokio::time::timeout(Duration::from_secs(3), async {
                while !has_capture(&editor_state, BYTES) || !has_capture(&stock_state, stock_bytes) {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }) => result.unwrap(),
        }
        assert!(!has_capture(&editor_state, stock_bytes));
        assert!(!has_capture(&stock_state, BYTES));
    }

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    #[tokio::test]
    async fn isolated_recovery_sends_only_changed_bytes_and_requires_held_receipt() {
        let fixture = tempfile::tempdir().unwrap();
        let store = fixture.path().join("stock");
        fs::create_dir(&store).unwrap();
        notebook(&store, DOC);
        let queue = fixture.path().join("queue");
        let mut outbox = Outbox::open(queue.clone()).unwrap();
        let path = Path::new(DOC).join(format!("{PAGE}.rm"));
        let mut seed = StockRecovery::new("fixture-epoch".into());
        seed.remember(&path, Some(&sha256_hex(BYTES)), &Some(Ancestors::new()));
        let seed = Arc::new(seed);
        outbox.recovery = Some(seed.clone());
        let context = sha256_hex(b"root");
        outbox.stage(DOC, PAGE, "root", &context, BYTES).unwrap();
        assert_eq!(fs::read_dir(&queue).unwrap().count(), 0);
        let changed = b"changed stock page";
        outbox.stage(DOC, PAGE, "root", &context, changed).unwrap();
        let digest = sha256_hex(changed);
        let name = format!("{DOC}.{PAGE}.{digest}.{context}");
        let id = capture_id(&format!("isolated-stock-v1:fixture-epoch:{name}"));
        assert_ne!(id, capture_id(&name));
        let expect_request = move |headers: &HeaderMap| {
            assert_eq!(headers["x-weft-stock-capture"], id);
            assert_eq!(headers["x-weft-stock-sha256"], digest);
            assert_eq!(headers["x-weft-stock-parents"], "root");
            (id.clone(), digest.clone())
        };
        let phase = Arc::new(AtomicUsize::new(0));
        let writes = Arc::new(AtomicUsize::new(0));
        let unexpected = Arc::new(AtomicUsize::new(0));
        let app = Router::new().route(
            &format!("/api/documents/{DOC}/pages/{PAGE}/stock-native"),
            get({
                let phase = phase.clone();
                let check = expect_request.clone();
                move |headers: HeaderMap| async move {
                    let (id, digest) = check(&headers);
                    let scope = [("x-weft-stock-scope", "parents-v2")];
                    match phase.fetch_add(1, Ordering::SeqCst) {
                        0 => (scope, Json(serde_json::json!({"status":"accepted","captureId":id,"sha256":digest}))).into_response(),
                        1 => (StatusCode::NOT_FOUND, scope, Json(serde_json::json!({"reason":"unknown-page"}))).into_response(),
                        2 => (StatusCode::NO_CONTENT, scope).into_response(),
                        _ => (scope, Json(serde_json::json!({"status":"held","captureId":id,"sha256":digest}))).into_response(),
                    }
                }
            }).put({
                let writes = writes.clone();
                move |headers: HeaderMap, body: Bytes| async move {
                    expect_request(&headers);
                    assert_eq!(headers["x-weft-stock-historical"], "1");
                    assert_eq!(body.as_ref(), changed);
                    writes.fetch_add(1, Ordering::SeqCst);
                    StatusCode::SERVICE_UNAVAILABLE
                }
            }),
        ).fallback({
            let unexpected = unexpected.clone();
            move || async move {
                unexpected.fetch_add(1, Ordering::SeqCst);
                StatusCode::NOT_FOUND
            }
        });
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = StockIntake::new(&CloudConfig {
            url: format!("http://{}", socket.local_addr().unwrap()),
            token: "fixture-only".into(),
        }).unwrap();
        let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
        let config_path = fixture.path().join("cloud.json");
        fs::write(&config_path, b"pairing").unwrap();
        let recovery = RecoveryDelivery {
            seed,
            library: Arc::new(directory(&store).unwrap()),
            queue: outbox.directory.clone(),
        };
        let displaced = fixture.path().join("displaced");
        fs::rename(&queue, &displaced).unwrap();
        private_directory(&queue).unwrap();
        assert!(deliver(&queue, &store, &config_path, b"pairing", &config, Some(&recovery)).await.is_err());
        assert_eq!(phase.load(Ordering::SeqCst), 0);
        fs::remove_dir(&queue).unwrap();
        fs::rename(displaced, &queue).unwrap();
        for acknowledged in [false, false, false, true] {
            deliver(&queue, &store, &config_path, b"pairing", &config, Some(&recovery)).await.unwrap();
            assert_eq!(!queue.join(&name).exists(), acknowledged);
        }
        assert_eq!(writes.load(Ordering::SeqCst), 1);
        assert_eq!(unexpected.load(Ordering::SeqCst), 0);
        assert_eq!(fs::read(store.join(path)).unwrap(), BYTES);
        server.abort();
    }

    fn notebook(root: &Path, doc: &str) {
        fs::create_dir(root.join(doc)).unwrap();
        fs::write(root.join(doc).join(format!("{PAGE}.rm")), BYTES).unwrap();
        fs::write(
            root.join(format!("{doc}.metadata")),
            r#"{"type":"DocumentType","parent":""}"#,
        )
        .unwrap();
        fs::write(
            root.join(format!("{doc}.content")),
            format!(r#"{{"fileType":"notebook","pages":["{PAGE}"]}}"#),
        )
        .unwrap();
    }

    #[test]
    fn restart_recovers_only_complete_scoped_preparations_under_exclusive_ownership() {
        let fixture = tempfile::tempdir().unwrap();
        let queue = fixture.path().canonicalize().unwrap().join("outbox");
        let owner = Outbox::open(queue.clone()).unwrap();
        let reader = owner.directory.clone();
        assert!(Outbox::open(queue.clone()).is_err());
        let capture = format!("{DOC}.{PAGE}.{}.{}", sha256_hex(BYTES), sha256_hex(b"root"));
        let orphan = |suffix| queue.join(format!("{PREPARING}{capture}.{suffix}"));
        let complete = [b"root\n".as_slice(), BYTES].concat();
        fs::write(orphan("ready1"), &complete).unwrap();
        fs::write(orphan("ready2"), &complete).unwrap();
        let partial = orphan("partia");
        fs::write(&partial, b"root\npartial").unwrap();
        fs::write(queue.join(".weft-durable-old"), b"unscoped bytes").unwrap();
        drop(owner);
        assert!(Outbox::open(queue.clone()).is_err());
        drop(reader);
        let reopened = Outbox::open(queue.clone()).unwrap();
        assert_eq!(fs::read(queue.join(&capture)).unwrap(), complete);
        assert!(!orphan("ready1").exists());
        assert!(!orphan("ready2").exists());
        assert_eq!(fs::read(partial).unwrap(), b"root\npartial");
        assert_eq!(
            fs::read(queue.join(".weft-durable-old")).unwrap(),
            b"unscoped bytes"
        );
        assert_eq!(reopened.used, 3 * 4096);
    }

    #[tokio::test]
    async fn unknown_page_discovers_only_a_still_current_scoped_blank_notebook() {
        const NATIVE: &[u8] = include_bytes!("../../../fixtures/ferrari-bridge-real-page.rm");
        let fixture = tempfile::tempdir().unwrap();
        let store = fixture.path().join("library");
        fs::create_dir(&store).unwrap();
        notebook(&store, DOC);
        let metadata = store.join(format!("{DOC}.metadata"));
        let title = "☕ Notes";
        let write_metadata = |title| {
            serde_json::to_vec(&serde_json::json!({
                "type": "DocumentType", "parent": "", "visibleName": title,
                "createdTime": "10", "lastModified": "9007199254740992", "lastOpened": "12",
            }))
            .unwrap()
        };
        fs::write(&metadata, write_metadata("Initial")).unwrap();
        fs::write(
            store.join(format!("{DOC}.content")),
            serde_json::to_vec(&serde_json::json!({
                "formatVersion": 2, "fileType": "notebook", "pageCount": 1, "cPages": { "pages": [
                    { "id": PAGE, "template": {"value": "Blank"}, "redir": {"value": -1} }
                ]}
            }))
            .unwrap(),
        )
        .unwrap();
        let page_path = store.join(DOC).join(format!("{PAGE}.rm"));
        fs::write(&page_path, NATIVE).unwrap();

        let queue = fixture.path().canonicalize().unwrap().join("outbox");
        let mut outbox = Outbox::open(queue.clone()).unwrap();
        scan(
            &store,
            StockWake::FullScan,
            &mut outbox,
            &mut BTreeMap::new(),
        )
        .unwrap();
        let native_gets = Arc::new(AtomicUsize::new(0));
        let new_gets = Arc::new(AtomicUsize::new(0));
        let new_puts = Arc::new(AtomicUsize::new(0));
        let prefix = format!("/api/documents/{DOC}/pages/{PAGE}");
        const SCOPE: [(&str, &str); 1] = [("x-weft-stock-scope", "parents-v2")];
        let check = move |headers: &HeaderMap| {
            let digest = sha256_hex(NATIVE);
            let context = sha256_hex(b"root");
            assert_eq!(headers["x-device-token"], "fixture-only");
            assert_eq!(
                headers["x-weft-stock-capture"],
                capture_id(&format!("{DOC}.{PAGE}.{digest}.{context}"))
            );
            assert_eq!(headers["x-weft-stock-sha256"], digest);
            assert_eq!(headers["x-weft-stock-parents"], "root");
            assert_eq!(headers["x-weft-stock-template"], "Blank");
        };
        let server = Router::new()
            .route(
                &format!("{prefix}/stock-native"),
                get({
                    let (native_gets, new_puts) = (native_gets.clone(), new_puts.clone());
                    move |headers: HeaderMap| async move {
                        let first = native_gets.fetch_add(1, Ordering::SeqCst) == 0;
                        if new_puts.load(Ordering::SeqCst) > 0 {
                            return (
                                SCOPE,
                                Json(serde_json::json!({
                                    "captureId": headers["x-weft-stock-capture"].to_str().unwrap(),
                                    "sha256": sha256_hex(NATIVE), "status": "accepted"
                                })),
                            )
                                .into_response();
                        }
                        let reason = if first {
                            "route-not-found"
                        } else {
                            "unknown-page"
                        };
                        (
                            StatusCode::NOT_FOUND,
                            SCOPE,
                            Json(serde_json::json!({ "reason": reason })),
                        )
                            .into_response()
                    }
                }),
            )
            .route(
                &format!("{prefix}/stock-new"),
                get({
                    let (new_gets, metadata) = (new_gets.clone(), metadata.clone());
                    move |headers: HeaderMap| async move {
                        check(&headers);
                        assert!(!headers.contains_key("x-weft-stock-title"));
                        assert!(!headers.contains_key("x-weft-stock-times"));
                        match new_gets.fetch_add(1, Ordering::SeqCst) {
                            0 => {
                                fs::write(metadata, write_metadata(title)).unwrap();
                                (SCOPE, StatusCode::NO_CONTENT).into_response()
                            }
                            1 => (SCOPE, StatusCode::NO_CONTENT).into_response(),
                            _ => panic!("committed discovery retried outside stock-native"),
                        }
                    }
                })
                .put({
                    let new_puts = new_puts.clone();
                    move |headers: HeaderMap, bytes: Bytes| async move {
                        check(&headers);
                        assert_eq!(headers["x-weft-stock-title"], "%E2%98%95%20%4E%6F%74%65%73");
                        assert_eq!(headers["x-weft-stock-times"], "[10,null,12]");
                        assert_eq!(&bytes[..], NATIVE);
                        new_puts.fetch_add(1, Ordering::SeqCst);
                        // The relay committed but the successful reply was lost.
                        StatusCode::SERVICE_UNAVAILABLE
                    }
                }),
            );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = StockIntake::new(&CloudConfig {
            url: format!("http://{}", socket.local_addr().unwrap()),
            token: "fixture-only".into(),
        })
        .unwrap();
        let server = tokio::spawn(async move { axum::serve(socket, server).await.unwrap() });
        let config = fixture.path().join("config");
        let original = b"fixture config";
        fs::write(&config, original).unwrap();
        let send = || deliver(&queue, &store, &config, original, &client, None);

        send().await.unwrap();
        assert_eq!(new_gets.load(Ordering::SeqCst), 0);
        fs::write(&page_path, b"newer page").unwrap();
        send().await.unwrap();
        assert_eq!(new_gets.load(Ordering::SeqCst), 0);
        fs::write(&page_path, NATIVE).unwrap();
        send().await.unwrap();
        assert_eq!(new_gets.load(Ordering::SeqCst), 1);
        assert_eq!(new_puts.load(Ordering::SeqCst), 0);
        send().await.unwrap();
        assert_eq!(new_puts.load(Ordering::SeqCst), 1);
        assert_eq!(fs::read_dir(&queue).unwrap().count(), 1);
        send().await.unwrap();
        assert_eq!(new_puts.load(Ordering::SeqCst), 1);
        assert_eq!(fs::read_dir(&queue).unwrap().count(), 0);
        server.abort();
    }

    #[test]
    fn retains_stock_conflict_after_the_editor_consumes_the_sidecar() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        let store = root.join("library");
        fs::create_dir(&store).unwrap();
        notebook(&store, DOC);
        let conflict = b"conflicting stock bytes";
        let sidecar = store.join(DOC).join(format!("{PAGE}.rm.remote"));
        fs::write(&sidecar, conflict).unwrap();
        let queue = root.join("outbox");
        let mut outbox = Outbox::open(queue.clone()).unwrap();
        scan(&store, StockWake::FullScan, &mut outbox, &mut BTreeMap::new()).unwrap();
        fs::remove_file(sidecar).unwrap();
        drop(outbox);

        let recovered = Outbox::open(queue.clone()).unwrap();
        let context = sha256_hex(b"root");
        for bytes in [BYTES, conflict] {
            let digest = sha256_hex(bytes);
            let name = format!("{DOC}.{PAGE}.{digest}.{context}");
            let (_, frame) = read_stable(&recovered.directory, &name, MAX_CAPTURE).unwrap();
            let offset = body_offset(&frame, &digest, &context).unwrap();
            assert_eq!(&frame[offset..], bytes);
        }
    }

    #[test]
    fn retains_replaced_images_even_when_the_native_page_is_unchanged() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        let store = root.join("library");
        fs::create_dir(&store).unwrap();
        notebook(&store, DOC);
        let resource_dir = store.join(DOC).join(PAGE);
        fs::create_dir(&resource_dir).unwrap();
        let asset = resource_dir.join("image.png");
        fs::write(&asset, b"original image").unwrap();
        let archive = root.join("assets");
        private_directory(&archive).unwrap();
        let queue = root.join("outbox");
        let open = || {
            let mut outbox = Outbox::open(queue.clone()).unwrap();
            outbox.asset_archive = Some(StockAssetArchive::open(&archive, &store).unwrap());
            outbox
        };
        let mut outbox = open();
        scan(&store, StockWake::FullScan, &mut outbox, &mut BTreeMap::new()).unwrap();
        let first = fs::read_dir(&archive).unwrap().next().unwrap().unwrap().path();
        let draft = archive.join(format!(".preparing-{}-0", std::process::id()));
        fs::rename(&first, &draft).unwrap();
        let partial = archive.join(format!(".preparing-{}-1", std::process::id()));
        fs::create_dir(&partial).unwrap();
        fs::copy(draft.join("capture.json"), partial.join("capture.json")).unwrap();
        fs::write(partial.join("local-asset-0"), b"uncatalogued saved bytes").unwrap();
        let empty = archive.join(format!(".preparing-{}-2", std::process::id()));
        fs::create_dir(&empty).unwrap();
        let replacement = resource_dir.join("replacement");
        fs::write(&replacement, b"replacement image").unwrap();
        fs::rename(replacement, &asset).unwrap();
        drop(outbox);

        let mut outbox = open();
        assert!(first.is_dir());
        assert!(!draft.exists());
        assert!(!empty.exists());
        assert_eq!(fs::read(partial.join("local-asset-0")).unwrap(), b"uncatalogued saved bytes");
        scan(&store, StockWake::FullScan, &mut outbox, &mut BTreeMap::new()).unwrap();
        scan(&store, StockWake::FullScan, &mut outbox, &mut BTreeMap::new()).unwrap();
        let mut images = Vec::new();
        for entry in fs::read_dir(archive).unwrap() {
            let capture = entry.unwrap().path();
            if capture == partial {
                continue;
            }
            assert_eq!(fs::read(capture.join("local.rm")).unwrap(), BYTES);
            let manifest: Value =
                serde_json::from_slice(&fs::read(capture.join("capture.json")).unwrap()).unwrap();
            assert_eq!(manifest["version"], 3);
            images.push(fs::read(capture.join("local-asset-0")).unwrap());
        }
        images.sort();
        assert_eq!(images, [b"original image".to_vec(), b"replacement image".to_vec()]);
        assert_eq!(fs::read_dir(queue).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn document_wakes_and_receipt_retries_preserve_unmapped_captures() {
        let fixture = tempfile::tempdir().unwrap();
        let store = fixture.path().join("library");
        fs::create_dir(&store).unwrap();
        notebook(&store, DOC);
        notebook(&store, OTHER);
        let queue = fixture.path().canonicalize().unwrap().join("outbox");
        let mut outbox = Outbox::open(queue.clone()).unwrap();
        let mut known = BTreeMap::new();
        let wake = || StockWake::Documents(BTreeMap::from([(DOC.to_owned(), None)]));
        scan(&store, wake(), &mut outbox, &mut known).unwrap();
        assert_eq!(known.len(), 1);
        assert!(known.contains_key(&(DOC.to_owned(), format!("{PAGE}.rm"))));
        fs::write(store.join(OTHER).join(format!("{PAGE}.rm")), []).unwrap();
        scan(
            &store,
            StockWake::Documents(BTreeMap::from([(OTHER.to_owned(), None)])),
            &mut outbox,
            &mut known,
        )
        .unwrap();
        assert_eq!(known.len(), 1);
        assert_eq!(fs::read_dir(&queue).unwrap().count(), 1);

        let catalogue = store.join(format!("{DOC}.content"));
        let original_catalogue = fs::read(&catalogue).unwrap();
        fs::write(
            &catalogue,
            format!(r#"{{"fileType":"notebook","pages":["{OTHER}","{PAGE}"]}}"#),
        )
        .unwrap();
        fs::write(store.join(DOC).join(format!("{OTHER}.rm")), b"sibling").unwrap();
        let mut fresh = BTreeMap::new();
        let selected = |page: &str| {
            StockWake::Documents(BTreeMap::from([(
                DOC.into(),
                Some(BTreeSet::from([page.into()])),
            )]))
        };
        scan(&store, selected(PAGE), &mut outbox, &mut fresh).unwrap();
        assert!(fresh == known);
        fs::write(&catalogue, original_catalogue).unwrap();
        scan(&store, selected(OTHER), &mut outbox, &mut fresh).unwrap();
        assert!(fresh == known); // retired sibling is still on disk
        assert_eq!(fs::read_dir(&queue).unwrap().count(), 1);

        let gets = Arc::new(AtomicUsize::new(0));
        let puts = Arc::new(AtomicUsize::new(0));
        let digest = sha256_hex(BYTES);
        let name = format!("{DOC}.{PAGE}.{digest}.{}", sha256_hex(b"root"));
        let id = capture_id(&name);
        let checked_receipt = move |headers: &HeaderMap| {
            assert_eq!(headers["x-device-token"], "fixture-only");
            assert_eq!(headers["x-weft-stock-capture"], id);
            assert_eq!(headers["x-weft-stock-sha256"], digest);
            assert_eq!(headers["x-weft-stock-parents"], "root");
            Json(serde_json::json!({ "status": "held", "captureId": id, "sha256": digest }))
        };
        let app = Router::new().route(
            &format!("/api/documents/{DOC}/pages/{PAGE}/stock-native"),
            get({
                let (gets, puts, receipt) = (gets.clone(), puts.clone(), checked_receipt.clone());
                move |headers: HeaderMap| async move {
                    let prior = gets.fetch_add(1, Ordering::SeqCst);
                    if prior >= 4 {
                        let digest = sha256_hex(BYTES);
                        let context_ids = [PARENT_A, PARENT_B].map(|parent| {
                            capture_id(&format!(
                                "{DOC}.{PAGE}.{digest}.{}",
                                sha256_hex(parent.as_bytes())
                            ))
                        });
                        assert!(context_ids
                            .iter()
                            .any(|id| headers["x-weft-stock-capture"] == id.as_str()));
                        assert_eq!(
                            headers["x-weft-stock-parents"],
                            format!("{PARENT_A},{PARENT_B}").as_str()
                        );
                        return StatusCode::FORBIDDEN.into_response();
                    }
                    let proof = receipt(&headers);
                    // A relay with legacy admission does not confirm the ancestry header.
                    if prior == 0 {
                        return StatusCode::NO_CONTENT.into_response();
                    }
                    if puts.load(Ordering::SeqCst) == 0 {
                        (
                            [("x-weft-stock-scope", "parents-v2")],
                            StatusCode::NO_CONTENT,
                        )
                            .into_response()
                    } else {
                        ([("x-weft-stock-scope", "parents-v2")], proof).into_response()
                    }
                }
            })
            .put({
                let puts = puts.clone();
                move |headers: HeaderMap, bytes: Bytes| async move {
                    let _ = checked_receipt(&headers);
                    assert_eq!(headers["x-weft-stock-historical"], "1");
                    assert_eq!(&bytes[..], BYTES);
                    puts.fetch_add(1, Ordering::SeqCst);
                    // Retained by the fixture relay but the acknowledgment did not arrive.
                    StatusCode::SERVICE_UNAVAILABLE
                }
            }),
        );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", socket.local_addr().unwrap()),
            token: "fixture-only".into(),
        };
        let config_path = fixture.path().join("config");
        let original = b"fixture config check";
        fs::write(&config_path, original).unwrap();
        let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
        let pending = queue.join(&name);
        let client = StockIntake::new(&config).unwrap();
        deliver(&queue, &store, &config_path, original, &client, None)
            .await
            .unwrap();
        assert!(pending.exists());
        assert_eq!(gets.load(Ordering::SeqCst), 1);
        assert_eq!(puts.load(Ordering::SeqCst), 0);
        deliver(&queue, &store, &config_path, original, &client, None)
            .await
            .unwrap();
        assert!(pending.exists());
        assert_eq!(gets.load(Ordering::SeqCst), 2);
        assert_eq!(puts.load(Ordering::SeqCst), 1);

        let catalogue = store.join(format!("{DOC}.content"));
        let saved = fs::read(&catalogue).unwrap();
        fs::write(&catalogue, br#"{"fileType":"notebook","pages":[]}"#).unwrap();
        deliver(&queue, &store, &config_path, original, &client, None)
            .await
            .unwrap();
        assert!(pending.exists());
        assert_eq!(gets.load(Ordering::SeqCst), 2);

        fs::write(&catalogue, saved).unwrap();
        let restarted = StockIntake::new(&config).unwrap();
        deliver(&queue, &store, &config_path, original, &restarted, None)
            .await
            .unwrap();
        assert!(!pending.exists());
        scan(&store, wake(), &mut outbox, &mut known).unwrap();
        assert!(!pending.exists());
        // A new file generation with identical bytes gets the same capture ID.
        atomic_write_durable(&store.join(DOC).join(format!("{PAGE}.rm")), BYTES).unwrap();
        scan(&store, wake(), &mut outbox, &mut known).unwrap();
        assert!(pending.exists());
        deliver(&queue, &store, &config_path, original, &restarted, None)
            .await
            .unwrap();
        assert!(!pending.exists());
        assert_eq!(gets.load(Ordering::SeqCst), 4);
        assert_eq!(puts.load(Ordering::SeqCst), 1);

        let legacy = queue.join(format!("{DOC}.{PAGE}.{}", sha256_hex(BYTES)));
        fs::write(&legacy, BYTES).unwrap();
        for parent in [PARENT_A, PARENT_B] {
            fs::write(
                store.join(format!("{parent}.metadata")),
                r#"{"type":"CollectionType","parent":""}"#,
            )
            .unwrap();
            fs::write(
                store.join(format!("{DOC}.metadata")),
                format!(r#"{{"type":"DocumentType","parent":"{parent}"}}"#),
            )
            .unwrap();
            scan(&store, wake(), &mut outbox, &mut known).unwrap();
        }
        deliver(&queue, &store, &config_path, original, &restarted, None)
            .await
            .unwrap();
        assert_eq!(gets.load(Ordering::SeqCst), 6);
        assert_eq!(puts.load(Ordering::SeqCst), 1);
        assert_eq!(fs::read_dir(&queue).unwrap().count(), 3);
        assert_eq!(fs::read(legacy).unwrap(), BYTES);

        // Moving a folder alone leaves the child's metadata and ink untouched.
        let move_folder = |parent: &str| {
            fs::write(
                store.join(format!("{PARENT_B}.metadata")),
                format!(r#"{{"type":"CollectionType","parent":"{parent}"}}"#),
            )
            .unwrap();
            StockWake::Documents(BTreeMap::from([(PARENT_B.into(), None)]))
        };
        assert!(scan(&store, move_folder(PARENT_A), &mut outbox, &mut known).unwrap());
        let new_scope = parent_header(&BTreeSet::from([PARENT_A.into(), PARENT_B.into()]));
        let new_capture = format!(
            "{DOC}.{PAGE}.{}.{}",
            sha256_hex(BYTES),
            sha256_hex(new_scope.as_bytes()),
        );
        assert!(queue.join(&new_capture).is_file());
        assert_eq!(fs::read_dir(&queue).unwrap().count(), 4);
        fs::remove_file(queue.join(new_capture)).unwrap();

        // Stock delivered two folder moves before a queued page was sent.
        for (id, parent) in [(PARENT_A, PARENT_B), (PARENT_B, PARENT_A)] {
            fs::write(store.join(format!("{id}.metadata")),
                format!(r#"{{"type":"CollectionType","parent":"{parent}"}}"#)).unwrap();
        }
        scan(&store, wake(), &mut outbox, &mut known).unwrap();
        deliver(&queue, &store, &config_path, original, &restarted, None).await.unwrap();
        assert_eq!(gets.load(Ordering::SeqCst), 6);
        assert_eq!(puts.load(Ordering::SeqCst), 1);
        assert_eq!(fs::read_dir(&queue).unwrap().count(), 3);
        assert_eq!(fs::read(store.join(DOC).join(format!("{PAGE}.rm"))).unwrap(), BYTES);
        server.abort();
    }
}
