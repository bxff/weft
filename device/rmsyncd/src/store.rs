//! Native file installation and editor refresh. The stock worker manages
//! its own index in the private library.

use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;
use weft_revisions::log::FileTarget;

mod page_catalogue;
#[cfg(target_os = "linux")]
mod qt_lock;
pub(crate) use page_catalogue::Swap;

#[cfg(all(test, target_os = "linux"))]
tokio::task_local! {
    pub(crate) static TEST_EDITOR_LOCKS: (PathBuf, Arc<tokio::sync::Notify>);
}

pub(crate) enum Ancestor {
    Live,
    Trash,
    Excluded,
    Cycle,
    Missing,
}

#[derive(Clone)]
pub struct Store {
    pub xochitl_dir: PathBuf,
    excluded: Arc<std::sync::RwLock<std::collections::BTreeSet<String>>>,
    /// Per-page write locks keyed by "doc/page".
    locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    /// All pages share one editor index. Lock it after the page lock.
    tree_lock: Arc<Mutex<()>>,
    // Native file events arrive before the coalesced capture wake. A relay
    // notification during a writing burst must never race a fresh install.
    recent: Arc<std::sync::Mutex<HashMap<String, Instant>>>,
    // A rename by this process also wakes the native watcher. Remember
    // the exact target inode briefly, never just a path or a time interval.
    published: Arc<std::sync::Mutex<Publications>>,
    extra_files: Arc<std::sync::Mutex<Option<ExtraFiles>>>,
    pub(crate) stock_owns_index: bool,
    // Only the stopped paired scan owns the strong reference. A cloned
    // store cannot keep that generation's handoff alive after it returns.
    pub(crate) stopped_downloads: std::sync::Weak<BTreeMap<String, FileStamp>>,
    #[cfg(target_os = "linux")]
    editor_page_locks: bool,
}

#[derive(Default)]
struct Publications {
    names: HashMap<PathBuf, (Publication, Instant)>,
    sweep: Option<Instant>,
}

enum Publication {
    File(FileStamp),
    // Child installs change directory timestamps. Only the exact directory
    // held open by an ongoing install can witness its own rename.
    Folder(std::sync::Weak<File>),
}

impl Publication {
    fn live_at(&self, until: Instant, now: Instant) -> bool {
        match self {
            Self::File(_) => now < until,
            // The enrolling writer owns the folder witness. A large or
            // slow restore can take longer than the native quiet period.
            Self::Folder(folder) => folder.strong_count() != 0,
        }
    }

    // Do not follow a replaced folder to the very same ink inode.
    fn matches(&self, root: &Path, relative: &Path) -> Option<bool> {
        use crate::native_capture::{optional_directory, regular_file};
        use std::os::unix::fs::MetadataExt;
        let mut dir = File::options()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(root)
            .ok()?;
        for component in relative.parent()?.components() {
            dir = optional_directory(&dir, component.as_os_str()).ok()??;
        }
        let name = relative.file_name()?;
        Some(match self {
            Self::File(stamp) => {
                let named = regular_file(&dir, name, stamp.size).ok()?.metadata().ok()?;
                FileStamp::from_metadata(&named).as_ref() == Some(stamp)
            }
            Self::Folder(folder) => {
                let named = optional_directory(&dir, name).ok()??.metadata().ok()?;
                let actual = folder.upgrade()?.metadata().ok()?;
                actual.dev() == named.dev() && actual.ino() == named.ino()
            }
        })
    }
}

struct ExtraFiles {
    root: FileStamp,
    by_doc: HashMap<String, Vec<PathBuf>>,
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

/// Check the opened file through EOF. A short read is not necessarily EOF,
/// and neither the length nor an unchanged timestamp proves equality.
pub(crate) fn same_file_bytes(mut reader: impl Read, bytes: &[u8]) -> io::Result<bool> {
    let mut buffer = [0; 64 * 1024];
    for expected in bytes.chunks(buffer.len()) {
        let block = &mut buffer[..expected.len()];
        match reader.read_exact(block) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(false),
            Err(e) => return Err(e),
        }
        if !same_block(block, expected) {
            return Ok(false);
        }
    }
    loop {
        match reader.read(&mut buffer[..1]) {
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            result => return result.map(|n| n == 0),
        }
    }
}

// Fixed-width comparisons were faster than equality on arbitrary slices
// on the tablet. Include the last partial block as well.
pub(crate) fn same_block(a: &[u8], b: &[u8]) -> bool {
    let (actual, end) = a.as_chunks::<32>();
    let (wanted, tail) = b.as_chunks::<32>();
    actual.len() == wanted.len() && end == tail && actual.iter().zip(wanted).all(|(a, b)| a == b)
}

pub(crate) fn installed_hash(
    file: &File,
    length: u64,
    target: &FileTarget,
) -> io::Result<Option<[u8; 32]>> {
    if let Some(view) = target.resident() {
        if view.bytes().len() as u64 != length || !same_file_bytes(file, view.bytes())? {
            return Ok(None);
        }
        let mut hash = [0; 32];
        hex::decode_to_slice(target.digest(), &mut hash).map_err(io::Error::other)?;
        return Ok(Some(hash));
    }
    let mut reader = file.take(length.saturating_add(1));
    let mut hasher = Sha256::new();
    let size = io::copy(&mut reader, &mut hasher)?;
    let hash: [u8; 32] = hasher.finalize().into();
    Ok((size == length && hex::encode(hash) == target.digest()).then_some(hash))
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub(crate) struct FileStamp {
    device: u64,
    inode: u64,
    size: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

/// A conflicting index is stable evidence, unlike a transient editor lock.
/// Keep the original file identity so a replacement ends the retry delay.
#[derive(Clone)]
pub(crate) struct IndexMismatch(PathBuf, FileStamp);

impl IndexMismatch {
    pub(crate) fn unchanged(&self) -> bool {
        self.0
            .symlink_metadata()
            .ok()
            .filter(|info| info.is_file())
            .and_then(|info| FileStamp::from_metadata(&info))
            .as_ref()
            == Some(&self.1)
    }
}

impl std::fmt::Display for IndexMismatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(".tree does not match this install's predecessor")
    }
}

impl std::fmt::Debug for IndexMismatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(self, f)
    }
}

impl std::error::Error for IndexMismatch {}

/// Read a newly opened native file only if it stays at the expected revision.
pub(crate) fn read_stable(
    file: &std::fs::File,
    limit: u64,
    expected: Option<&FileStamp>,
) -> io::Result<Vec<u8>> {
    let info = file.metadata()?;
    if !info.is_file() || info.len() > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid native file",
        ));
    }
    let changed = || io::Error::new(io::ErrorKind::WouldBlock, "native file changed during read");
    let before = FileStamp::from_metadata(&info).ok_or_else(changed)?;
    if expected.is_some_and(|stamp| stamp != &before) {
        return Err(changed());
    }
    let mut bytes = Vec::new();
    file.take(info.len().saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 != info.len()
        || FileStamp::from_metadata(&file.metadata()?) != Some(before)
    {
        return Err(changed());
    }
    Ok(bytes)
}

impl FileStamp {
    pub(crate) fn download_marker(metadata: &std::fs::Metadata) -> Option<Self> {
        use std::os::unix::fs::MetadataExt;
        if !metadata.is_file()
            || metadata.len() != 0
            || metadata.nlink() != 1
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o022 != 0
        {
            return None;
        }
        Self::from_metadata(metadata)
    }

    #[cfg(unix)]
    pub(crate) fn from_metadata(metadata: &std::fs::Metadata) -> Option<Self> {
        use std::os::unix::fs::MetadataExt;
        Some(Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            size: metadata.len(),
            modified: (metadata.mtime(), metadata.mtime_nsec()),
            changed: (metadata.ctime(), metadata.ctime_nsec()),
        })
    }

    #[cfg(not(unix))]
    pub(crate) fn from_metadata(_: &std::fs::Metadata) -> Option<Self> {
        None
    }
}

pub use weft_revisions::catalogue::{safe_id, valid_asset_filename};

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl Store {
    pub fn new(xochitl_dir: PathBuf) -> Self {
        Self {
            xochitl_dir,
            excluded: Arc::default(),
            locks: Arc::new(Mutex::new(HashMap::new())),
            tree_lock: Arc::new(Mutex::new(())),
            recent: Arc::default(),
            published: Arc::default(),
            extra_files: Arc::default(),
            stock_owns_index: false,
            stopped_downloads: std::sync::Weak::new(),
            #[cfg(target_os = "linux")]
            editor_page_locks: false,
        }
    }

    pub(crate) fn published_event(&self, relative: &Path) -> bool {
        let mut published = self.published.lock().unwrap();
        let Some((stamp, until)) = published.names.get(relative) else {
            return false;
        };
        if stamp.live_at(*until, Instant::now())
            && stamp.matches(&self.xochitl_dir, relative) == Some(true)
        {
            return true;
        }
        published.names.remove(relative);
        false
    }

    // Only the rename and identity check are serialized with the watcher.
    // Keep the staged descriptor across publication. The name can already
    // point at a different pen save by the time we read the new ctime.
    fn publish(
        &self,
        path: &Path,
        staged: &File,
        expected: &FileStamp,
        rename: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<Option<Arc<File>>> {
        let name = path
            .strip_prefix(&self.xochitl_dir)
            .map_err(io::Error::other)?;
        let mut published = self.published.lock().unwrap();
        if FileStamp::from_metadata(&staged.metadata()?).as_ref() != Some(expected) {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        rename()?;
        let Ok(meta) = staged.metadata() else {
            return Ok(None);
        };
        let Some(after) = FileStamp::from_metadata(&meta) else {
            return Ok(None);
        };
        let folder = if meta.is_dir() {
            staged.try_clone().ok().map(Arc::new)
        } else {
            None
        };
        let mut before = expected.clone();
        before.changed = after.changed;
        if before == after {
            let now = Instant::now();
            let until = now + Store::QUIET;
            // Sweep once per window, not once per page of a large restore.
            if published.sweep.is_none_or(|at| at <= now) {
                published
                    .names
                    .retain(|_, (witness, end)| witness.live_at(*end, now));
                published.sweep = Some(until);
            }
            let witness = match &folder {
                Some(dir) => Publication::Folder(Arc::downgrade(dir)),
                None => Publication::File(after),
            };
            published.names.insert(name.to_path_buf(), (witness, until));
        }
        Ok(folder)
    }

    pub(crate) fn publish_new(
        &self,
        dir: &std::fs::File,
        from: &Path,
        path: &Path,
        expected: &FileStamp,
    ) -> io::Result<Option<Arc<File>>> {
        let source = from.file_name().ok_or(io::ErrorKind::InvalidInput)?;
        let target = path.file_name().ok_or(io::ErrorKind::InvalidInput)?;
        let rename = || crate::native_capture::rename_new(dir, source, target);
        let staged = File::options()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(from)?;
        self.publish(path, &staged, expected, rename)
    }

    pub(crate) fn publish_staged(
        &self,
        path: &Path,
        staged: tempfile::NamedTempFile,
        create: bool,
        check: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        let (file, tmp) = staged.into_parts();
        let expected =
            FileStamp::from_metadata(&file.metadata()?).ok_or(io::ErrorKind::InvalidData)?;
        check()?;
        self.publish(path, &file, &expected, || {
            if create {
                tmp.persist_noclobber(path)
            } else {
                tmp.persist(path)
            }
            .map_err(|err| err.error)
        })
        .map(drop)
    }

    pub(crate) fn publish_prepared_page(
        &self,
        path: &Path,
        mut page: PreparedPage,
        check: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
        if !dir.symlink_metadata()?.is_dir() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        // Hold the exact stamp from the completed private write, not a
        // fresh stamp obtained after the potentially slow journal commit.
        let staged = page.temp.as_ref().unwrap();
        let named = FileStamp::from_metadata(&staged.path().symlink_metadata()?);
        if named.as_ref() != Some(&page.stamp) {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let file = staged.as_file().try_clone()?;
        let expected = page.stamp.clone();
        // Keep the same check-to-rename boundary as the serial writer.
        // All temporary-file preparation is complete before this check.
        check()?;
        self.publish(path, &file, &expected, || {
            // Check the staged name under the publication lock as well
            // as its already-open descriptor. Retain guarded cleanup if
            // the checked rename fails.
            let name = page.temp.as_ref().unwrap().path();
            if FileStamp::from_metadata(&name.symlink_metadata()?).as_ref() != Some(&expected) {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            match page.temp.take().unwrap().persist(path) {
                Ok(_) => Ok(()),
                Err(err) => {
                    page.temp = Some(err.file);
                    Err(err.error)
                }
            }
        })?;
        sync_directory(dir)
    }

    pub(crate) fn publish_file(
        &self,
        path: &Path,
        bytes: &[u8],
        create: bool,
        check: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        path.strip_prefix(&self.xochitl_dir)
            .map_err(io::Error::other)?;
        write_checked(path, bytes, create.then_some(0o666), check, Some(self))
    }

    pub(crate) fn native_write(&self, doc: &str) {
        let mut recent = self.recent.lock().unwrap();
        let now = Instant::now();
        if let Some(until) = recent.get_mut(doc) {
            *until = now + Self::QUIET;
        } else {
            recent.retain(|_, until| *until > now);
            recent.insert(doc.to_owned(), now + Self::QUIET);
        }
    }

    const QUIET: Duration = Duration::from_millis(600);

    pub(crate) fn quiet_in(&self, doc: &str) -> Option<Duration> {
        let recent = self.recent.lock().unwrap();
        recent.get(doc)?.checked_duration_since(Instant::now())
    }

    // The last write remains a one-time scheduling hint when a slow
    // replay outlasts the quiet window. This never proves a complete save.
    pub(crate) fn recent_document(&self) -> Option<(String, Instant)> {
        let recent = self.recent.lock().unwrap();
        let (doc, until) = recent.iter().max_by_key(|(_, until)| **until)?;
        Some((doc.clone(), *until))
    }

    // This sibling belongs to xochitl, independently of our /tmp Qt
    // guards. Never open it, infer staleness from its contents or remove
    // it. A dangling link still occupies the lock's name.
    pub(crate) fn check_local_lock(&self, doc: &str) -> io::Result<()> {
        // rm-sync leaves an empty .dirty for xochitl after moving a download.
        // No editor runs in the stopped worker's private library. Only the
        // exact notification inventoried there may remain during capture.
        let downloads = self.stopped_downloads.upgrade();
        let marker = downloads
            .as_ref()
            .filter(|_| self.stock_owns_index)
            .and_then(|m| m.get(doc));
        for (suffix, expected) in [("lock", None), ("dirty", marker)] {
            let path = self.xochitl_dir.join(format!("{doc}.{suffix}"));
            let clear = match path.symlink_metadata() {
                Err(e) if e.kind() == io::ErrorKind::NotFound => expected.is_none(),
                Err(e) => return Err(e),
                Ok(info) => expected
                    .is_some_and(|stamp| FileStamp::download_marker(&info).as_ref() == Some(stamp)),
            };
            if !clear {
                // incomplete() distinguishes OS lock contention from partial
                // downloads by the presence of a raw OS error.
                return Err(io::Error::from_raw_os_error(libc::EWOULDBLOCK));
            }
        }
        Ok(())
    }

    pub(crate) fn check_quiet(&self, doc: &str) -> io::Result<()> {
        self.check_local_lock(doc)?;
        if self.quiet_in(doc).is_some() {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "Editor is saving",
            ));
        }
        Ok(())
    }

    // Unknown top-level siblings belong to their document too. Cache only
    // their names for one directory generation. A save always re-stats every
    // file, without listing the entire library for each notebook.
    pub(crate) fn extra_paths(&self, doc: &str) -> io::Result<Vec<PathBuf>> {
        let root = &self.xochitl_dir;
        let stamp = |info: &std::fs::Metadata| {
            FileStamp::from_metadata(info)
                .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))
        };
        let mut cache = self.extra_files.lock().unwrap();
        let info = root.symlink_metadata()?;
        let before = stamp(&info)?;
        let stable = info
            .modified()?
            .elapsed()
            .is_ok_and(|age| age >= Duration::from_millis(100));
        if !stable || cache.as_ref().is_none_or(|files| files.root != before) {
            let mut by_doc: HashMap<String, Vec<PathBuf>> = HashMap::new();
            for entry in std::fs::read_dir(root)? {
                let entry = entry?;
                let name = entry.file_name();
                // Preserve the native path for the reader. A bad extension
                // still belongs to its UUID and must fail that book visibly.
                let display = name.to_string_lossy();
                let Some((id, ext)) = display.split_once('.') else {
                    continue;
                };
                if !weft_revisions::catalogue::uuid(id)
                    || matches!(
                        ext,
                        "metadata"
                            | "lock" | "dirty" // Checked directly. Never capture a live marker.
                            | "content"
                            | "pagedata"
                            | "pdf"
                            | "epub"
                            | "tombstone"
                            | "cloudarchive"
                    )
                    || ext == "thumbnails" && entry.file_type()?.is_dir()
                    || self.stock_owns_index && matches!(ext, "metadata.remote" | "content.remote")
                {
                    continue;
                }
                by_doc.entry(id.to_owned()).or_default().push(entry.path());
            }
            if stamp(&root.symlink_metadata()?)? != before {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            // On Linux several directory changes in one clock tick can
            // have exactly the same inode, size, ctime and mtime. Never
            // cache a listing made inside that timestamp's write window.
            if !stable {
                *cache = None;
                return Ok(by_doc.remove(doc).unwrap_or_default());
            }
            *cache = Some(ExtraFiles {
                root: before,
                by_doc,
            });
        }
        Ok(cache
            .as_ref()
            .unwrap()
            .by_doc
            .get(doc)
            .cloned()
            .unwrap_or_default())
    }

    #[cfg(any(test, target_os = "linux"))]
    pub(crate) fn with_stock_index(mut self) -> Self {
        self.stock_owns_index = true;
        self
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn with_editor_page_locks(mut self) -> Self {
        self.editor_page_locks = true;
        self
    }

    #[cfg(target_os = "linux")]
    pub(crate) async fn yield_to_editor(&self) {
        if self.editor_page_locks {
            // If Weft reacquires immediately, the editor retries about
            // 100 ms later. Give it the first turn without holding a lock.
            tokio::time::sleep(Duration::from_millis(16)).await;
        }
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn check_editor_lock(&self, doc: &str) -> io::Result<()> {
        if self.editor_page_locks {
            qt_lock::NotebookLocks::preflight(doc)?;
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn lock_editor_page(&self, doc: &str) -> io::Result<Option<qt_lock::NotebookLocks>> {
        self.editor_page_locks
            .then(|| qt_lock::NotebookLocks::acquire(doc))
            .transpose()
    }

    pub fn page_path(&self, doc: &str, page: &str) -> PathBuf {
        self.xochitl_dir.join(doc).join(format!("{page}.rm"))
    }

    fn tree_path(&self) -> PathBuf {
        self.xochitl_dir.join(".tree")
    }

    pub(crate) async fn page_lock(&self, doc: &str, page: &str) -> Arc<Mutex<()>> {
        let mut locks = self.locks.lock().await;
        locks
            .entry(format!("{doc}/{page}"))
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub(crate) async fn certify_page_for_refresh(
        &self,
        doc: &str,
        page: &str,
        previous: &[String],
        revision: &FileTarget,
        earlier: impl FnOnce(&[u8], u64) -> bool,
        check_group: impl Fn() -> io::Result<()>,
    ) -> io::Result<Option<FileStamp>> {
        let lock = self.page_lock(doc, page).await;
        let _guard = lock.lock().await;
        // Never wait on another notebook's proof with Qt's shared
        // enumeration lock held. A competing writer needs it to finish.
        let _tree_guard = self.tree_lock.lock().await;
        self.check_local_lock(doc)?;
        #[cfg(target_os = "linux")]
        let native_locks = std::cell::RefCell::new(self.lock_editor_page(doc)?);
        let (hash, stamp) = self.sync_installed_page(doc, page, revision)?;
        if self.stock_owns_index {
            return Ok(stamp);
        }
        let path = self.page_path(doc, page);
        let verify_page = || {
            self.check_local_lock(doc)?;
            #[cfg(target_os = "linux")]
            if let Some(locks) = native_locks.borrow().as_ref() {
                locks.verify()?;
            }
            verify_installed_page_path(&path, &stamp)?;
            check_group()
        };
        verify_page()?;
        let previous = previous
            .iter()
            .map(|value| {
                let mut bytes = [0; 32];
                hex::decode_to_slice(value, &mut bytes).map_err(io::Error::other)?;
                Ok(bytes)
            })
            .collect::<io::Result<Vec<_>>>()?;
        let prove = |digest: &[u8], size| {
            // History replay can take seconds. Let xochitl keep writing.
            // Reacquire both native locks before verifying the exact tree
            // and installed page again in the checked rename.
            #[cfg(target_os = "linux")]
            if let Some(locks) = native_locks.take() {
                locks.verify()?;
                drop(locks);
            }
            let matches = earlier(digest, size);
            #[cfg(target_os = "linux")]
            if matches {
                native_locks.replace(self.lock_editor_page(doc)?);
            }
            Ok(matches)
        };
        self.patch_tree(doc, page, &previous, &hash, prove, verify_page)?;
        verify_page()?;
        Ok(stamp)
    }

    fn sync_installed_page(
        &self,
        doc: &str,
        page: &str,
        revision: &FileTarget,
    ) -> io::Result<([u8; 32], Option<FileStamp>)> {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

        let path = self.page_path(doc, page);
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() || metadata.nlink() != 1 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "invalid installed page file",
            ));
        }
        let stamp = FileStamp::from_metadata(&metadata);
        // Read the actual installed inode, without keeping another whole
        // page in memory. A concurrent append must still fail the check.
        let Some(new_hash) = installed_hash(&file, metadata.len(), revision)? else {
            verify_installed_page_path(&path, &stamp)?;
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "page changed during refresh",
            ));
        };
        file.sync_all()?;
        self.sync_document_directory(doc)
            .map_err(installed_page_disappeared)?;
        verify_installed_page_path(&path, &stamp)?;
        Ok((new_hash, stamp))
    }

    fn sync_document_directory(&self, doc: &str) -> std::io::Result<()> {
        sync_directory(&self.xochitl_dir.join(doc))?;
        sync_directory(&self.xochitl_dir)
    }

    // A post-mkdir stat could identify another writer's replacement.
    // Use the same exclusive rename and held directory as enrollment.
    pub(crate) fn publish_directory(&self, path: &Path) -> io::Result<Option<Arc<File>>> {
        let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
        let dir = File::options()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(parent)?;
        // Keep create_dir's mode and umask. Never recursively clean a
        // staging name that another writer might now own.
        let stage = tempfile::Builder::new()
            .prefix(DURABLE_TEMP_PREFIX)
            .tempdir_in(parent)?
            .keep();
        let meta = stage.symlink_metadata()?;
        if !meta.is_dir() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let stamp = FileStamp::from_metadata(&meta).ok_or(io::ErrorKind::InvalidData)?;
        let result = self.publish_new(&dir, &stage, path, &stamp);
        if result.is_err()
            && stage
                .symlink_metadata()
                .ok()
                .and_then(|m| FileStamp::from_metadata(&m))
                .as_ref()
                == Some(&stamp)
        {
            let _ = std::fs::remove_dir(stage);
        }
        result
    }

    pub(crate) fn write_asset_if(
        &self,
        doc: &str,
        page: &str,
        file: &str,
        bytes: &[u8],
        create: bool,
        check: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<Option<Arc<File>>> {
        if !safe_id(doc) || !safe_id(page) || !valid_asset_filename(file) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "unsafe asset path",
            ));
        }
        let (dir, folder) = self.initial_asset_directory(doc, page, true)?;
        // Preserve private asset permissions. A late native file must win
        // the race to an absent name even after the install check.
        write_checked(
            &dir.join(file),
            bytes,
            create.then_some(0o600),
            check,
            // Only a no-clobber publish proves a concurrent native rename
            // could not have landed here between the check and the install.
            create.then_some(self),
        )?;
        self.sync_document_directory(doc)?;
        Ok(folder)
    }

    fn initial_asset_directory(
        &self,
        doc: &str,
        page: &str,
        create: bool,
    ) -> io::Result<(PathBuf, Option<Arc<File>>)> {
        let mut folder = None;
        let document = self.xochitl_dir.join(doc);
        let directory = document.join(page);
        for path in [&document, &directory] {
            match std::fs::symlink_metadata(path) {
                Ok(metadata) if metadata.is_dir() => {}
                Ok(_) => return Err(std::io::Error::other("invalid first-page asset directory")),
                Err(error) if create && error.kind() == std::io::ErrorKind::NotFound => {
                    folder = self.publish_directory(path)?;
                }
                Err(error) => return Err(error),
            }
        }
        Ok((directory, folder))
    }

    pub(crate) fn certify_initial_asset(
        &self,
        doc: &str,
        page: &str,
        file: &Path,
    ) -> std::io::Result<()> {
        let (directory, _) = self.initial_asset_directory(doc, page, false)?;
        let parent = file
            .parent()
            .ok_or_else(|| std::io::Error::other("asset has no directory"))?;
        let nested = if parent == directory {
            None
        } else {
            let root = directory.canonicalize()?;
            if !parent.starts_with(&root) {
                return Err(std::io::Error::other(
                    "initial asset is outside the page directory",
                ));
            }
            Some(root)
        };
        std::fs::File::open(file)?.sync_all()?;
        if let Some(root) = nested {
            // A local asset link can resolve to a nested file. Flush every
            // directory entry on the target path, as well as the link below.
            for ancestor in parent.ancestors().take_while(|path| *path != root) {
                sync_directory(ancestor)?;
            }
        }
        sync_directory(&directory)?;
        sync_directory(&self.xochitl_dir.join(doc))?;
        sync_directory(&self.xochitl_dir)
    }

    pub(crate) fn publish_document_metadata(
        &self,
        doc: &str,
        parent: &str,
        bytes: &[u8],
        mode: u32,
        check: impl FnOnce() -> std::io::Result<()>,
    ) -> std::io::Result<()> {
        if !safe_id(doc) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "unsafe document ID",
            ));
        }
        let path = self.xochitl_dir.join(format!("{doc}.metadata"));
        install_new_file(&path, bytes, mode, || {
            check()?;
            if !self.can_apply_parent(doc, parent) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WouldBlock,
                    "native destination changed during creation",
                ));
            }
            Ok(())
        })
    }

    pub(crate) fn selection(&self, ids: std::collections::BTreeSet<String>) {
        *self.excluded.write().unwrap() = ids.into_iter().map(|s| s.to_ascii_lowercase()).collect();
    }

    pub(crate) fn excluded(&self, doc: &str) -> bool {
        let ids = self.excluded.read().unwrap();
        !ids.is_empty() && ids.contains(&doc.to_ascii_lowercase())
    }

    // A missing metadata file may be a fresh download. Invalid or incomplete
    // parent chains cannot authorize a capture or an upload.
    pub(crate) fn hidden(&self, doc: &str) -> io::Result<bool> {
        if self.excluded(doc) {
            return Ok(true);
        }
        let invalid = || io::Error::other("Incomplete native ancestry");
        let meta = match read_inventory_metadata(&self.xochitl_dir.join(format!("{doc}.metadata")))
        {
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e),
        };
        if let Some(v) = meta.get("deleted") {
            if v.as_bool().ok_or_else(invalid)? {
                return Ok(true);
            }
        }
        match self.ancestor(doc, meta["parent"].as_str().ok_or_else(invalid)?) {
            Some(Ancestor::Live) => Ok(false),
            Some(Ancestor::Trash | Ancestor::Excluded) => Ok(true),
            Some(Ancestor::Cycle) if meta["type"] == "CollectionType" => Ok(false),
            _ => Err(invalid()),
        }
    }

    // A valid relay move can still form a cycle with an offline native move.
    pub(crate) fn can_apply_parent(&self, doc: &str, parent: &str) -> bool {
        self.parent_trashed(doc, parent) == Some(false)
    }

    // Missing or cyclic ancestry is incomplete evidence of a deletion.
    pub(crate) fn parent_trashed(&self, doc: &str, parent: &str) -> Option<bool> {
        match self.ancestor(doc, parent)? {
            Ancestor::Live => Some(false),
            Ancestor::Trash | Ancestor::Excluded => Some(true),
            Ancestor::Cycle | Ancestor::Missing => None,
        }
    }

    pub(crate) fn ancestor(&self, doc: &str, parent: &str) -> Option<Ancestor> {
        if self.excluded(doc) {
            return Some(Ancestor::Excluded);
        }
        let mut ancestor = parent.to_owned();
        let mut visited = std::collections::HashSet::new();
        while !ancestor.is_empty() {
            if self.excluded(&ancestor) {
                return Some(Ancestor::Excluded);
            }
            if ancestor == "trash" {
                return Some(Ancestor::Trash);
            }
            if ancestor == doc {
                return Some(Ancestor::Cycle);
            }
            if !safe_id(&ancestor) || !visited.insert(ancestor.clone()) {
                return None;
            }
            if self.stock_owns_index {
                for ext in ["tombstone", "cloudarchive"] {
                    match std::fs::symlink_metadata(
                        self.xochitl_dir.join(format!("{ancestor}.{ext}")),
                    ) {
                        Ok(file) if file.is_file() => return Some(Ancestor::Trash),
                        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                        _ => return None,
                    }
                }
            }
            let path = self.xochitl_dir.join(format!("{ancestor}.metadata"));
            let metadata = match read_inventory_metadata(&path) {
                Ok(value) => value,
                Err(e)
                    if e.kind() == io::ErrorKind::NotFound
                        && weft_revisions::catalogue::uuid(&ancestor) =>
                {
                    return Some(Ancestor::Missing)
                }
                Err(_) => return None,
            };
            if metadata["type"] != "CollectionType" {
                return None;
            }
            if let Some(value) = metadata.get("deleted") {
                if value.as_bool()? {
                    return Some(Ancestor::Trash);
                }
            }
            ancestor = metadata["parent"].as_str()?.to_owned();
        }
        Some(Ancestor::Live)
    }

    // Only patch an index that still refers to the page we replaced.
    fn patch_tree(
        &self,
        doc: &str,
        page: &str,
        predecessors: &[[u8; 32]],
        new_hash: &[u8; 32],
        earlier: impl FnOnce(&[u8], u64) -> io::Result<bool>,
        check_installed_page: impl FnOnce() -> io::Result<()>,
    ) -> std::io::Result<()> {
        let tree_path = self.tree_path();
        // A proof can take longer than an ordinary hash comparison.
        // An identical replacement still belongs to a different editor save.
        // Missing indexes and pages without an indexed hash use the
        // ordinary refresh. Once the index exists, a lost file is an error.
        let info = match tree_path.symlink_metadata() {
            Ok(info) => info,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        let changed = || io::Error::new(io::ErrorKind::WouldBlock, ".tree changed during refresh");
        if !info.is_file() {
            return Err(changed());
        }
        let stamp = FileStamp::from_metadata(&info).ok_or_else(changed)?;
        let read_index = || {
            let file = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(&tree_path)
                .map_err(|e| {
                    if e.raw_os_error() == Some(libc::ELOOP) {
                        changed()
                    } else {
                        installed_page_disappeared(e)
                    }
                })?;
            let bytes = read_stable(&file, u64::MAX, Some(&stamp))?;
            let named = tree_path
                .symlink_metadata()
                .map_err(installed_page_disappeared)?;
            if !named.is_file() || FileStamp::from_metadata(&named).as_ref() != Some(&stamp) {
                return Err(changed());
            }
            Ok::<_, io::Error>(bytes)
        };
        let tree = read_index()?;
        let needle = format!("{doc}/{page}.rm");
        let invalid = |msg| io::Error::new(io::ErrorKind::InvalidData, msg);
        let mut matches = tree
            .windows(needle.len())
            .enumerate()
            .filter_map(|(i, w)| (w == needle.as_bytes()).then_some(i));
        let Some(start) = matches.next() else {
            return Ok(());
        };
        if matches.next().is_some() {
            return Err(invalid("ambiguous page path in .tree"));
        }
        let end = start + needle.len();
        // Only the next seven offsets may carry a SHA-256 length marker.
        let marker = tree[end..]
            .windows(2)
            .enumerate()
            .skip(1)
            .take(7)
            .find(|(_, bytes)| *bytes == [0, 32])
            .ok_or_else(|| invalid("hash marker not found after page path"))?;
        let off = end + marker.0 + 2;
        let stored = tree
            .get(off..off + 32)
            .ok_or_else(|| invalid(".tree truncated at hash"))?;
        if stored == new_hash.as_slice() {
            return Ok(()); // already current (a prior patch or xochitl's own save)
        }
        // Require the complete native page entry for a reconstructed
        // predecessor. Older unframed indexes retain the exact-hash path.
        let indexed_size = || {
            let prefix = tree.get(start.checked_sub(8)?..start)?;
            if prefix[..4] != 3u32.to_be_bytes()
                || prefix[4..] != u32::try_from(needle.len()).ok()?.to_be_bytes()
                || tree[end..off] != 32u32.to_be_bytes()
                || tree.get(off + 32..off + 44)? != [0; 12]
            {
                return None;
            }
            // The editor owns the timestamp after the size. Require the
            // complete field even though we preserve it verbatim.
            tree.get(off + 52..off + 60)?;
            Some(u64::from_be_bytes(
                tree.get(off + 44..off + 52)?.try_into().ok()?,
            ))
        };
        if !predecessors.iter().any(|old| stored == old.as_slice())
            && !indexed_size()
                .map(|size| earlier(stored, size))
                .transpose()?
                .unwrap_or(false)
        {
            crate::timing::index_mismatch();
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                IndexMismatch(tree_path, stamp),
            ));
        }
        let mut next = tree.clone();
        next[off..off + 32].copy_from_slice(new_hash);
        atomic_write_checked(&tree_path, &next, || {
            if read_index()? != tree {
                return Err(changed());
            }
            check_installed_page()
        })
        .map_err(installed_page_disappeared)
    }
}

pub(crate) fn verify_installed_page_path(
    path: &Path,
    stamp: &Option<FileStamp>,
) -> std::io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let named = std::fs::symlink_metadata(path).map_err(installed_page_disappeared)?;
    if !named.is_file()
        || named.nlink() != 1
        || FileStamp::from_metadata(&named).as_ref() != stamp.as_ref()
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::WouldBlock,
            "installed page changed during verification",
        ));
    }
    Ok(())
}

fn installed_page_disappeared(error: std::io::Error) -> std::io::Error {
    if error.kind() == std::io::ErrorKind::NotFound {
        return std::io::Error::new(std::io::ErrorKind::WouldBlock, error);
    }
    error
}

fn read_inventory_metadata(path: &Path) -> io::Result<serde_json::Value> {
    const MAX_METADATA: u64 = 4 << 20;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let bytes = read_stable(&file, MAX_METADATA, None)?;
    let value: serde_json::Value = serde_json::from_slice(&bytes)?;
    if !value.is_object() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid native catalogue metadata",
        ));
    }
    Ok(value)
}

pub(crate) fn install_new_file(
    path: &Path,
    bytes: &[u8],
    mode: u32,
    check: impl FnOnce() -> std::io::Result<()>,
) -> std::io::Result<()> {
    write_checked(path, bytes, Some(mode), check, None)
}

pub(crate) const DURABLE_TEMP_PREFIX: &str = ".weft-durable-";

// Disposable fresh replacement. The native name is untouched until the
// journal's existing pending delivery and the private bytes are durable.
pub(crate) struct PreparedPage {
    temp: Option<tempfile::NamedTempFile>,
    stamp: FileStamp,
}

impl Drop for PreparedPage {
    fn drop(&mut self) {
        if let Some(temp) = &mut self.temp {
            // The page directory or temporary name may have been replaced
            // while staging the journal. Never unlink a different inode.
            let named = temp.path().symlink_metadata().ok()
                .and_then(|m| FileStamp::from_metadata(&m));
            if !named.is_some_and(|s| s.device == self.stamp.device
                && s.inode == self.stamp.inode)
            {
                temp.disable_cleanup(true);
            }
        }
    }
}

#[cfg(test)]
thread_local! {
    static NO_PREPARE_THREAD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    pub(crate) static EXIT_AFTER_PRIVATE_TEMP: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

// The caller holds its ordinary native/page guards. Only the private
// temporary write uses a scoped thread; the caller owns stage_delivery.
// A failed spawn executes the old serial path exactly once.
pub(crate) fn stage_with_page_temp(
    path: &Path,
    bytes: &[u8],
    stage: impl FnOnce() -> io::Result<()>,
) -> io::Result<Option<PreparedPage>> {
    #[cfg(test)]
    if NO_PREPARE_THREAD.with(|v| v.get()) {
        stage()?;
        return Ok(None);
    }
    std::thread::scope(|scope| {
        let worker = std::thread::Builder::new().spawn_scoped(scope, || {
            let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
            if !dir.symlink_metadata()?.is_dir() {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let mut temp = tempfile::Builder::new()
                .prefix(DURABLE_TEMP_PREFIX).tempfile_in(dir)?;
            temp.write_all(bytes)?;
            temp.as_file().sync_all()?;
            let stamp = FileStamp::from_metadata(&temp.as_file().metadata()?)
                .ok_or(io::ErrorKind::InvalidData)?;
            Ok::<_, io::Error>(PreparedPage { temp: Some(temp), stamp })
        });
        let Ok(worker) = worker else {
            stage()?;
            return Ok(None);
        };
        #[cfg(test)]
        if EXIT_AFTER_PRIVATE_TEMP.with(|v| v.get()) {
            // Isolated subprocess: force the allowed schedule where the
            // private temp is durable before intent commit begins.
            let prepared = worker.join().unwrap()?;
            assert!(prepared.temp.as_ref().unwrap().path().is_file());
            std::process::exit(86);
        }
        let intent = stage();
        // Join even when a durable intent failed. A temp failure after a
        // successful intent leaves the normal durable recovery obligation.
        let prepared = worker.join()
            .map_err(|_| io::Error::other("Native temporary write panicked"));
        intent?;
        prepared?.map(Some)
    })
}


#[cfg(test)]
static DIRECTORY_SYNC_FAILURES: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

#[cfg(test)]
pub(crate) fn fail_directory_sync_once(dir: &Path) {
    DIRECTORY_SYNC_FAILURES
        .lock()
        .unwrap()
        .push(dir.to_path_buf());
}

pub(crate) fn sync_directory(dir: &Path) -> std::io::Result<()> {
    #[cfg(test)]
    {
        let mut failures = DIRECTORY_SYNC_FAILURES.lock().unwrap();
        if let Some(index) = failures.iter().position(|path| path == dir) {
            failures.swap_remove(index);
            return Err(std::io::Error::other(
                "injected asset directory sync failure",
            ));
        }
    }
    let dir = if dir.as_os_str().is_empty() {
        Path::new(".")
    } else {
        dir
    };
    std::fs::File::open(dir)?.sync_all()
}

pub(crate) fn atomic_write_checked(
    path: &Path,
    bytes: &[u8],
    check: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    write_checked(path, bytes, None, check, None)
}

fn write_checked(
    path: &Path,
    bytes: &[u8],
    create_mode: Option<u32>,
    check: impl FnOnce() -> io::Result<()>,
    store: Option<&Store>,
) -> io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("missing parent"))?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(DURABLE_TEMP_PREFIX);
    if let Some(mode) = create_mode {
        builder.permissions(std::fs::Permissions::from_mode(mode));
    }
    let mut staged = builder.tempfile_in(dir)?;
    staged.write_all(bytes)?;
    staged.as_file().sync_all()?;
    if let Some(store) = store {
        store.publish_staged(path, staged, create_mode.is_some(), check)?;
    } else {
        check()?;
        if create_mode.is_some() {
            staged.persist_noclobber(path)
        } else {
            staged.persist(path)
        }
        .map_err(|err| err.error)?;
    }
    sync_directory(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_install_comparison_checks_boundaries_short_reads_and_eof() -> io::Result<()> {
        struct Short<'a>(&'a [u8]);
        impl Read for Short<'_> {
            fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
                let len = out.len().min(71);
                self.0.read(&mut out[..len])
            }
        }
        let size = 64 * 1024;
        let data: Vec<_> = (0..=size * 2).map(|i| i as u8).collect();
        for n in [0, 1, 31, 32, 33, size - 1, size, size + 1, size * 2] {
            let expected = &data[..n];
            assert!(same_file_bytes(Short(expected), expected)?);
            assert!(!same_file_bytes(Short(&data[..n + 1]), expected)?);
            if n != 0 {
                assert!(!same_file_bytes(Short(&data[..n - 1]), expected)?);
                for i in [0, n / 2, n - 1] {
                    let mut changed = expected.to_vec();
                    changed[i] ^= 1;
                    assert!(!same_file_bytes(Short(&changed), expected)?);
                }
            }
        }
        Ok(())
    }

    #[test]
    fn install_comparison_retries_an_interrupted_end_probe_and_propagates_io_errors() {
        struct End(bool);
        impl Read for End {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                if std::mem::take(&mut self.0) {
                    Err(io::ErrorKind::Interrupted.into())
                } else {
                    Err(io::ErrorKind::UnexpectedEof.into())
                }
            }
        }
        let stream = (&b"page"[..]).chain(End(true));
        let error = same_file_bytes(stream, b"page").unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof);
    }

    #[test]
    fn page_temp_overlap_keeps_private_bytes_and_exact_stamp() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::new(root.path().to_owned());
        let path = root.path().join("one.rm");
        std::fs::write(&path, b"old")?;
        let mut staged = 0;
        let pending = stage_with_page_temp(&path, b"new", || {
            staged += 1;
            assert_eq!(std::fs::read(&path)?, b"old");
            assert!(!store.published_event(Path::new("one.rm")));
            Ok(())
        })?.unwrap();
        assert_eq!(staged, 1);
        let temporary = pending.temp.as_ref().unwrap().path().to_owned();
        assert_eq!(std::fs::read(&temporary)?, b"new");
        assert_eq!(std::fs::read(&path)?, b"old");
        store.publish_prepared_page(&path, pending, || {
            assert_eq!(std::fs::read(&path)?, b"old");
            Ok(())
        })?;
        assert_eq!(std::fs::read(&path)?, b"new");
        assert!(!temporary.exists());
        assert!(store.published_event(Path::new("one.rm")));

        // Real private temp write concurrent with a failed intent.
        let error = stage_with_page_temp(&path, b"second", || {
            Err(io::Error::other("failed durable intent"))
        }).err().unwrap();
        assert_eq!(error.to_string(), "failed durable intent");
        assert_eq!(std::fs::read(&path)?, b"new");
        assert_eq!(std::fs::read_dir(root.path())?.count(), 1);

        // Failure to prepare a temp after the intent: no target exposed.
        let missing = root.path().join("missing/one.rm");
        let error = stage_with_page_temp(&missing, b"second", || {
            staged += 1;
            Ok(())
        }).err().unwrap();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
        assert_eq!(staged, 2);
        assert!(!missing.exists());

        // Exact identity checked against the earlier durable temp, not
        // against a new snapshot taken after an intervening modification.
        let pending = stage_with_page_temp(&path, b"second", || Ok(()))?.unwrap();
        std::fs::write(pending.temp.as_ref().unwrap().path(), b"hijack")?;
        assert_eq!(store.publish_prepared_page(&path, pending, || Ok(()))
            .unwrap_err().kind(), io::ErrorKind::WouldBlock);
        assert_eq!(std::fs::read(&path)?, b"new");
        assert_eq!(std::fs::read_dir(root.path())?.count(), 1);

        // A replaced temporary name is not an owned cleanup target.
        let pending = stage_with_page_temp(&path, b"second", || Ok(()))?.unwrap();
        let temp_name = pending.temp.as_ref().unwrap().path().to_owned();
        std::fs::remove_file(&temp_name)?;
        std::fs::write(&temp_name, b"independent")?;
        assert!(store.publish_prepared_page(&path, pending, || Ok(())).is_err());
        assert_eq!(std::fs::read(&temp_name)?, b"independent");
        std::fs::remove_file(&temp_name)?;

        // If a thread cannot be created, stage once and use ordinary
        // publication. No temp should have been written.
        NO_PREPARE_THREAD.with(|v| v.set(true));
        let result = stage_with_page_temp(&path, b"fallback", || {
            staged += 1;
            Ok(())
        });
        NO_PREPARE_THREAD.with(|v| v.set(false));
        assert!(result?.is_none());
        assert_eq!(staged, 3);
        assert_eq!(std::fs::read_dir(root.path())?.count(), 1);
        store.publish_file(&path, b"fallback", false, || Ok(()))?;
        assert_eq!(std::fs::read(&path)?, b"fallback");
        Ok(())
    }

    #[test]
    fn suppress_only_the_exact_installed_page_echo() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::new(root.path().to_owned());
        let page = Path::new("one.rm");
        let file = root.path().join(page);
        store.publish_file(&file, b"first", true, || Ok(()))?;
        assert!(store.published_event(page));
        assert!(store.published_event(page));
        // A simultaneous pen write to another page must keep its quiet gate.
        assert!(!store.published_event(Path::new("two.rm")));
        store.native_write("doc");
        store.publish_file(&file, b"second", false, || Ok(()))?;
        assert!(store.published_event(page));
        assert!(store.quiet_in("doc").is_some());
        std::fs::write(&file, b"physical pen")?;
        assert!(!store.published_event(page));
        store.publish_file(&file, b"third", false, || Ok(()))?;
        atomic_write_checked(&file, b"third", || Ok(()))?;
        assert!(!store.published_event(page));
        store.publish_file(&file, b"fourth", false, || Ok(()))?;
        std::fs::remove_file(file)?;
        assert!(!store.published_event(page));
        Ok(())
    }

    fn stamp(path: &Path) -> FileStamp {
        FileStamp::from_metadata(&path.symlink_metadata().unwrap()).unwrap()
    }

    #[test]
    fn late_native_image_wins_and_rejected_writes_issue_no_proof() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::new(root.path().to_owned());
        let relative = Path::new("book/page/test.png");
        let file = root.path().join(relative);
        let png = include_bytes!("../../../fixtures/test-photo.png");
        let late = store.write_asset_if("book", "page", "test.png", png, true, || {
            std::fs::write(&file, b"late stock file")
        });
        assert_eq!(late.unwrap_err().kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read(&file)?, b"late stock file");
        assert!(!store.published_event(relative));
        assert!(!store.published_event(relative.parent().unwrap()));

        let before = stamp(&file);
        let denied = store.write_asset_if("book", "page", "test.png", png, false, || {
            Err(io::ErrorKind::WouldBlock.into())
        });
        assert_eq!(denied.unwrap_err().kind(), io::ErrorKind::WouldBlock);
        assert!(before == stamp(&file));
        assert!(!store.published_event(relative));
        Ok(())
    }

    #[test]
    fn image_proof_is_limited_to_new_assets_and_the_installing_process() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::new(root.path().to_owned());
        let relative = Path::new("book/page/test.png");
        let png = include_bytes!("../../../fixtures/test-photo.png");
        let _folder = store.write_asset_if("book", "page", "test.png", png, true, || Ok(()))?;
        assert!(store.published_event(relative));
        let restarted = Store::new(root.path().to_owned());
        assert!(!restarted.published_event(relative));
        assert!(!restarted.published_event(relative.parent().unwrap()));

        // Stock saved identical bytes via rename. Its queued event can arrive
        // after a legitimate replacement has changed the same path again.
        let stock = root.path().join("stock");
        std::fs::write(&stock, png)?;
        std::fs::rename(stock, root.path().join(relative))?;
        let red = hex::decode("89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc0000003010100c9fe92ef0000000049454e44ae426082").unwrap();
        let _ = store.write_asset_if("book", "page", "test.png", &red, false, || Ok(()))?;
        assert_eq!(std::fs::read(root.path().join(relative))?, red);
        assert!(!store.published_event(relative));
        Ok(())
    }

    #[test]
    fn image_folder_proof_ends_with_the_install_and_never_clears_a_pen_save() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::new(root.path().to_owned());
        let relative = Path::new("book/page");
        let png = include_bytes!("../../../fixtures/test-photo.png");
        store.native_write("book");
        let proof = store.write_asset_if("book", "page", "test.png", png, true, || Ok(()))?;
        assert!(store.published_event(relative));
        assert!(store.published_event(&relative.join("test.png")));
        assert!(store.quiet_in("book").is_some());
        drop(proof);
        assert!(!store.published_event(relative));
        Ok(())
    }

    #[test]
    fn asset_directory_publication_is_exclusive_and_preserves_umask() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        let store = Store::new(root.into());
        let control = root.join("control");
        std::fs::create_dir(&control)?;
        let target = root.join("page");
        let _live = store.publish_directory(&target)?;
        assert_eq!(
            target.metadata()?.permissions().mode(),
            control.metadata()?.permissions().mode(),
        );
        let before = stamp(&target);
        assert_eq!(
            store.publish_directory(&target).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert!(stamp(&target) == before);
        std::fs::write(target.join("other.png"), b"native")?;
        assert!(store.publish_directory(&target).is_err());
        assert_eq!(std::fs::read(target.join("other.png"))?, b"native");
        assert_eq!(std::fs::read_dir(root)?.count(), 2);
        std::fs::rename(&target, root.join("saved"))?;
        std::os::unix::fs::symlink("saved", &target)?;
        assert!(!store.published_event(Path::new("page")));
        assert!(store.publish_directory(&target).is_err());
        assert!(target.symlink_metadata()?.is_symlink());
        Ok(())
    }

    #[test]
    fn newly_published_image_still_requires_every_directory_sync() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        let store = Store::new(root.into());
        let doc = root.join("book");
        let folder = doc.join("page");
        std::fs::create_dir_all(&folder)?;
        let png = include_bytes!("../../../fixtures/test-photo.png");
        let control = tempfile::NamedTempFile::new_in(&folder)?;
        let mode = control.as_file().metadata()?.permissions().mode();
        for (i, dir) in [folder.as_path(), doc.as_path(), root]
            .into_iter()
            .enumerate()
        {
            let name = format!("new-{i}.png");
            fail_directory_sync_once(dir);
            let result = store.write_asset_if("book", "page", &name, png, true, || Ok(()));
            assert_eq!(
                result.unwrap_err().to_string(),
                "injected asset directory sync failure"
            );
            let target = folder.join(name);
            assert_eq!(std::fs::read(&target)?, png);
            assert_eq!(target.metadata()?.permissions().mode(), mode);
            store.certify_initial_asset("book", "page", &target)?;
        }
        Ok(())
    }

    #[test]
    fn staged_data_must_still_match_the_verified_file() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::new(root.path().to_owned());
        let path = root.path().join("one.rm");
        let result = store.publish_file(&path, b"ink", true, || {
            let tmp = std::fs::read_dir(root.path())?.next().unwrap()?.path();
            std::fs::write(tmp, b"different bytes")
        });
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::WouldBlock);
        assert!(!path.exists());
        assert!(!store.published_event(Path::new("one.rm")));
        let ready = root.path().join(".weft-install-book");
        let meta = root.path().join("book.metadata");
        std::fs::write(&ready, b"first")?;
        let expected = stamp(&ready);
        atomic_write_checked(&ready, b"first", || Ok(()))?;
        assert!(store
            .publish_new(&File::open(root.path())?, &ready, &meta, &expected)
            .is_err());
        assert!(!meta.exists());
        assert!(!store.published_event(Path::new("book.metadata")));
        Ok(())
    }

    #[test]
    fn enrollment_echo_requires_the_live_folder_and_exact_files() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::new(root.path().to_owned());
        let dir = File::open(root.path())?;
        let stage = tempfile::tempdir_in(root.path())?;
        let folder = root.path().join("book");
        let enrollment = store.publish_new(&dir, stage.path(), &folder, &stamp(stage.path()))?;
        let page = Path::new("book/page.rm");
        let mut pen = tempfile::NamedTempFile::new_in(&folder)?;
        pen.write_all(b"first")?;
        store.publish_staged(&root.path().join(page), pen, true, || Ok(()))?;
        let installed = |name: &str| store.published_event(Path::new(name));
        // The staged page changed the parent timestamps before its notification.
        assert!(installed("book"));
        assert!(installed("book/page.rm"));
        std::fs::write(folder.join("other.rm"), b"pen")?;
        assert!(!installed("book/other.rm"));
        let ready = root.path().join(".weft-install-book");
        let meta = root.path().join("book.metadata");
        std::fs::write(&ready, b"first")?;
        store.publish_new(&dir, &ready, &meta, &stamp(&ready))?;
        assert!(installed("book.metadata"));
        std::fs::write(&ready, b"second")?;
        assert!(store
            .publish_new(&dir, &ready, &meta, &stamp(&ready))
            .is_err());
        assert_eq!(std::fs::read(&meta)?, b"first");
        // Even the same bytes at a different inode must arm the pen gate.
        atomic_write_checked(&meta, b"first", || Ok(()))?;
        assert!(!installed("book.metadata"));
        std::fs::write(folder.join("page.rm"), b"edit")?;
        assert!(!installed("book/page.rm"));
        drop(enrollment);
        assert!(!installed("book"));
        Ok(())
    }

    #[test]
    fn folder_echo_lives_for_enrollment_not_the_quiet_period() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::new(root.path().to_owned());
        let dir = File::open(root.path())?;
        let stage = tempfile::tempdir_in(root.path())?;
        let relative = Path::new("book");
        let folder = root.path().join(relative);
        let enrollment = store.publish_new(&dir, stage.path(), &folder, &stamp(stage.path()))?;
        let page = Path::new("book/page.rm");
        store.publish_file(&root.path().join(page), b"ink", true, || Ok(()))?;
        {
            // Expire both records deterministically, without a wall-clock sleep.
            let mut published = store.published.lock().unwrap();
            let expired = Instant::now() - Duration::from_secs(1);
            published.names.get_mut(relative).unwrap().1 = expired;
            published.names.get_mut(page).unwrap().1 = expired;
            published.sweep = None;
        }
        // A later publication sweeps expired records. Keep only the live
        // enrollment witness, never an old file echo.
        store.publish_file(&root.path().join("other"), b"other", true, || Ok(()))?;
        assert!(store.published_event(relative));
        assert!(!store.published_event(page));
        std::fs::write(folder.join("new.rm"), b"native")?;
        // A native child is still a separate event, even while the old
        // folder witness is alive.
        assert!(!store.published_event(Path::new("book/new.rm")));
        drop(enrollment);
        assert!(!store.published_event(relative));
        Ok(())
    }

    #[test]
    fn replacing_an_enrolling_directory_and_native_locks_always_win() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::new(root.path().to_owned());
        let dir = File::open(root.path())?;
        let stage = tempfile::tempdir_in(root.path())?;
        let folder = root.path().join("book");
        let _enrollment = store.publish_new(&dir, stage.path(), &folder, &stamp(stage.path()))?;
        assert!(store.published_event(Path::new("book")));
        store.publish_file(&folder.join("page.rm"), b"ink", true, || Ok(()))?;
        std::fs::rename(&folder, root.path().join("other"))?;
        std::os::unix::fs::symlink("other", &folder)?;
        assert!(!store.published_event(Path::new("book/page.rm")));
        std::fs::remove_file(&folder)?;
        std::fs::create_dir(&folder)?;
        assert!(!store.published_event(Path::new("book")));
        std::fs::write(root.path().join("book.lock"), b"")?;
        assert_eq!(
            store.check_quiet("book").unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        Ok(())
    }

    #[test]
    fn capture_requires_the_inventoried_file() {
        let f = tempfile::NamedTempFile::new().unwrap();
        let prior = FileStamp::from_metadata(&f.as_file().metadata().unwrap());
        std::fs::write(f.path(), b"ink").unwrap();
        assert_eq!(
            read_stable(f.as_file(), 3, prior.as_ref())
                .unwrap_err()
                .kind(),
            io::ErrorKind::WouldBlock
        );
        assert!(read_stable(f.as_file(), 2, None).is_err());
        assert_eq!(read_stable(f.as_file(), 3, None).unwrap(), b"ink");
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn paired_pull_respects_native_editor_lock() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_owned()).with_editor_page_locks();
        let id = std::fs::read_to_string("/proc/sys/kernel/random/uuid").unwrap();
        let doc = id.trim();
        let page = "21141ef3-d100-4f5c-bbe3-f9b506f90268";
        let path = store.page_path(doc, page);
        std::fs::create_dir(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"old page").unwrap();
        let lock_path = PathBuf::from(format!("/tmp/{doc}.lock"));
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
            .unwrap();
        let _editor_lock = tempfile::TempPath::try_from_path(lock_path).unwrap();
        assert_eq!(
            store.check_editor_lock(doc).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        let result = store
            .certify_page_for_refresh(
                doc,
                page,
                &[],
                &FileTarget::from_digest(sha256_hex(b"old page")),
                |_, _| unreachable!(),
                || Ok(()),
            )
            .await;
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::WouldBlock);
        assert_eq!(std::fs::read(path).unwrap(), b"old page");
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn waiting_on_the_index_never_takes_native_locks() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::new(dir.path().to_owned()).with_editor_page_locks();
        let id = std::fs::read_to_string("/proc/sys/kernel/random/uuid")?;
        let doc = id.trim();
        let page = "21141ef3-d100-4f5c-bbe3-f9b506f90268";
        let path = store.page_path(doc, page);
        std::fs::create_dir(path.parent().unwrap())?;
        std::fs::write(&path, b"ink")?;
        let guard = store.tree_lock.lock().await;
        let hash = FileTarget::from_digest(sha256_hex(b"ink"));
        let certify =
            store.certify_page_for_refresh(doc, page, &[], &hash, |_, _| unreachable!(), || Ok(()));
        tokio::pin!(certify);
        let mut context = std::task::Context::from_waker(std::task::Waker::noop());
        assert!(std::future::Future::poll(certify.as_mut(), &mut context).is_pending());
        assert!(!Path::new(&format!("/tmp/{doc}.lock")).exists());
        // A different notebook can finish its proof while we wait.
        drop(store.lock_editor_page(doc)?);
        drop(guard);
        certify.await.map(drop)
    }

    #[tokio::test]
    async fn refresh_requires_the_installed_page_and_the_previous_index() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        std::fs::create_dir(dir.path().join("doc")).unwrap();
        std::fs::write(store.page_path("doc", "page"), b"ink").unwrap();
        let old = sha256_hex(b"old");
        let ink = FileTarget::from_digest(sha256_hex(b"ink"));
        let tree = |data: &[u8]| [b"doc/page.rm\0\0 ".as_slice(), &Sha256::digest(data)].concat();
        std::fs::write(store.tree_path(), tree(b"old")).unwrap();
        let unrelated = [sha256_hex(b"wrong")];
        let err = store
            .certify_page_for_refresh(
                "doc",
                "page",
                &unrelated,
                &ink,
                |_, _| unreachable!(),
                || Ok(()),
            )
            .await
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::WouldBlock);
        assert_eq!(std::fs::read(store.tree_path()).unwrap(), tree(b"old"));
        let prior = [sha256_hex(b"v3 rendering"), old];
        store
            .certify_page_for_refresh(
                "doc",
                "page",
                &prior,
                &ink,
                |_, _| unreachable!(),
                || Ok(()),
            )
            .await
            .unwrap();
        store
            .certify_page_for_refresh("doc", "page", &[], &ink, |_, _| unreachable!(), || Ok(()))
            .await
            .unwrap();
        assert_eq!(std::fs::read(store.tree_path()).unwrap(), tree(b"ink"));
    }

    #[tokio::test]
    async fn refresh_rechecks_both_files_after_proving_the_older_index() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::new(dir.path().into());
        std::fs::create_dir(dir.path().join("doc"))?;
        let path = store.page_path("doc", "page");
        let tree = store.tree_path();
        let name = b"doc/page.rm";
        let old = Sha256::digest(b"old");
        let mut indexed = 3u32.to_be_bytes().to_vec();
        indexed.extend((name.len() as u32).to_be_bytes());
        indexed.extend(name);
        indexed.extend(32u32.to_be_bytes());
        indexed.extend(old);
        indexed.extend([0; 12]);
        indexed.extend(3u64.to_be_bytes());
        indexed.extend(1u64.to_be_bytes());
        let replacement = dir.path().join("new");
        for (target, bytes) in [
            (&path, b"new pen".as_slice()),
            (&tree, b"new index"),
            (&tree, &indexed),
        ] {
            std::fs::write(&path, b"ink")?;
            std::fs::write(&tree, &indexed)?;
            std::fs::write(&replacement, bytes)?;
            let err = store
                .certify_page_for_refresh(
                    "doc",
                    "page",
                    &[],
                    &FileTarget::from_digest(sha256_hex(b"ink")),
                    |hash, size| {
                        assert_eq!(hash, old.as_slice());
                        assert_eq!(size, 3);
                        std::fs::rename(&replacement, target).unwrap();
                        true
                    },
                    || Ok(()),
                )
                .await
                .unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::WouldBlock);
            assert_eq!(
                std::fs::read(&path)?,
                if target == &path { bytes } else { b"ink" }
            );
            assert_eq!(
                std::fs::read(&tree)?,
                if target == &tree { bytes } else { &indexed }
            );
        }
        let link = dir.path().join("link");
        std::fs::write(&replacement, &indexed)?;
        std::os::unix::fs::symlink(&replacement, &link)?;
        let err = store
            .certify_page_for_refresh(
                "doc",
                "page",
                &[],
                &FileTarget::from_digest(sha256_hex(b"ink")),
                |_, _| {
                    std::fs::rename(link, &tree).unwrap();
                    true
                },
                || Ok(()),
            )
            .await
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::WouldBlock);
        assert_eq!(tree.read_link()?, replacement);
        assert_eq!(std::fs::read(&tree)?, indexed);
        Ok(())
    }

    #[test]
    fn a_lost_temporary_index_does_not_count_as_an_unindexed_page() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::new(dir.path().into());
        let tree = store.tree_path();
        let old: [u8; 32] = Sha256::digest(b"old").into();
        let new: [u8; 32] = Sha256::digest(b"new").into();
        let indexed = [b"doc/page.rm\0\0 ".as_slice(), &old].concat();
        let patch =
            |check| store.patch_tree("doc", "page", &[old], &new, |_, _| unreachable!(), check);
        let remove_staged = || {
            for entry in std::fs::read_dir(dir.path())? {
                let entry = entry?;
                if entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(DURABLE_TEMP_PREFIX)
                {
                    std::fs::remove_file(entry.path())?;
                }
            }
            Ok(())
        };
        patch(remove_staged)?;
        std::fs::write(&tree, b"unrelated")?;
        patch(remove_staged)?;
        assert_eq!(std::fs::read(&tree)?, b"unrelated");
        std::fs::write(&tree, &indexed)?;
        assert_eq!(
            patch(remove_staged).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        assert_eq!(std::fs::read(&tree)?, indexed);
        Ok(())
    }

    #[test]
    fn asset_filename_allowlist() {
        assert!(valid_asset_filename(
            "5f80365d-972e-415d-8030-6f4dee13ac92.png"
        ));
        assert!(valid_asset_filename("photo_1.jpg"));
        assert!(valid_asset_filename("a.jpeg"));
        assert!(!valid_asset_filename("../../etc/passwd.png"));
        assert!(!valid_asset_filename("a/b.png"));
        assert!(!valid_asset_filename("x.svg"));
        assert!(!valid_asset_filename(".png"));
        assert!(!valid_asset_filename("noext"));
        assert!(!valid_asset_filename(&format!("{}.png", "a".repeat(65))));
    }
}
