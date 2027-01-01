//! A notebook's native files are local inputs. Only the sealed journal may
//! cross the relay boundary, including while a tablet is catching up.
mod delivery;
mod library;
mod opaque;
mod relay;
mod restore;
mod worker;

// Real tablet saves cut immediately after complete pen records.
#[cfg(test)]
fn recordings() -> Vec<&'static [u8]> {
    use weft_revisions::codec;
    const RECORDING: &[u8] = include_bytes!("../../../fixtures/ferrari-poc-append-history.rm");
    let mut rest = RECORDING.strip_prefix(codec::HEADER).unwrap();
    let mut cuts = vec![];
    while !rest.is_empty() && cuts.len() < 14 {
        let block = codec::read_frame(&mut rest).unwrap();
        let end = RECORDING.len() - rest.len();
        if end >= 2450 && block.header[3] == 5 {
            cuts.push(&RECORDING[..end]);
        }
    }
    assert_eq!(
        cuts[..4].iter().map(|v| v.len()).collect::<Vec<_>>(),
        [2450, 3437, 3878, 4193]
    );
    cuts
}

use crate::native_capture::{
    migration::linked_image, open_separate_capture_directory, regular_file, require_private, uuid,
    MAX_ASSET_BYTES, MAX_PAGE_BYTES,
};
use crate::store::{sync_directory, valid_asset_filename, FileStamp};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io,
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use weft_revisions::{
    catalogue::private_file, source_files, Journal, Provenance, Vault, MAX_SOURCE_BYTES,
};

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(crate) enum Profile {
    Books {
        encrypted: Vec<Enrollment>,
        sync: Option<relay::Connection>,
    },
    Directory {
        #[serde(deserialize_with = "named")]
        directory: library::Key,
        #[serde(deserialize_with = "named")]
        sync: relay::Connection,
    },
}

// Serde also accepts structs as positional arrays.
fn named<'de, D: serde::Deserializer<'de>, T: serde::de::DeserializeOwned>(
    d: D,
) -> Result<T, D::Error> {
    struct Named<T>(std::marker::PhantomData<T>);
    impl<'de, T: Deserialize<'de>> serde::de::Visitor<'de> for Named<T> {
        type Value = T;
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("a named configuration")
        }
        fn visit_map<M: serde::de::MapAccess<'de>>(self, map: M) -> Result<T, M::Error> {
            T::deserialize(serde::de::value::MapAccessDeserializer::new(map))
        }
    }
    d.deserialize_map(Named(std::marker::PhantomData))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Enrollment {
    document: String,
    library: String,
    key: String,
    #[serde(default, deserialize_with = "weft_revisions::relay::pin")]
    from: Option<String>,
}

pub struct EnrollmentSet {
    #[cfg(target_os = "linux")]
    pub(crate) peer: Option<Arc<crate::paired::Peer>>,
    directory: Option<Box<library::Directory>>,
    books: Vec<Notebook>,
    sync: Option<relay::Connection>,
}

// A running daemon can still be fetching the first notebook or
// verifying a changed key. Only the editor's first capture proves that
// future changes can be recorded locally without either service.
type Writers = BTreeMap<String, std::sync::Weak<relay::Signal>>;

#[derive(Default)]
struct Progress {
    writers: Writers,
    scanned: bool,
    stock_pending: bool,
    paired_pending: Option<usize>,
    registration_pending: usize,
    refused: Option<relay::StorageLimit>,
    // The editor and stopped stock copy are scanned independently.
    // Key by document so one missing file counts once. A true value means
    // that the source exceeded the tablet's file limit.
    skipped: [BTreeMap<String, bool>; 2],
}

#[derive(Default, Clone)]
pub(crate) struct OfflineHistory(Arc<Mutex<Progress>>);

impl OfflineHistory {
    pub(crate) fn report(&self, health: &mut serde_json::Value) {
        use std::sync::atomic::Ordering::Acquire;
        let progress = self.0.lock().unwrap();
        let mut refused = progress.refused;
        let mut waiting = 0usize;
        let mut pending = BTreeMap::new();
        for (doc, oversized) in progress.skipped.iter().flatten() {
            *pending.entry(doc).or_default() |= oversized;
        }
        for (doc, writer) in &progress.writers {
            let Some(signal) = writer.upgrade() else {
                pending.entry(doc).or_default();
                continue;
            };
            if !signal.recording.load(Acquire) {
                *pending.entry(doc).or_default() |= signal.oversized.load(Acquire);
            }
            if !signal.hidden() {
                refused = refused.or_else(|| *signal.refused.lock().unwrap());
            }
            waiting += usize::from(signal.held.load(Acquire));
        }
        if let Some(reason) = refused {
            health["uploadPaused"] = serde_json::json!(reason);
        }
        health["historyPending"] = progress.scanned.then_some(pending.len()).into();
        if progress.registration_pending > 0 {
            health["registrationPending"] = progress.registration_pending.into();
        }
        let oversized = pending.values().filter(|&&large| large).count();
        if oversized > 0 {
            health["sourceOversized"] = oversized.into();
        }
        if waiting != 0 {
            health["mergePending"] = waiting.into();
        }
        if let Some(count) = progress
            .paired_pending
            .filter(|_| progress.scanned && !progress.stock_pending)
        {
            health["pairedPending"] = count.into();
        }
        if progress.stock_pending {
            health["stockScanPending"] = true.into();
        }
    }
}

impl EnrollmentSet {
    pub(crate) fn offline_history(&self) -> Option<OfflineHistory> {
        self.directory.as_ref().map(|d| d.offline.clone())
    }
}

struct Pins {
    selected: String,
    first: Option<String>,
}

// The editor and the private cloud copy share the journal. Only the
// latter needs a live account handoff and a stopped stock worker.
#[derive(Clone, Copy)]
struct Local<'a> {
    state: &'a crate::server::AppState,
    writer: Option<&'a str>,
    stock: Option<&'a (dyn Fn() -> bool + Sync)>,
    wake: &'a tokio::sync::Notify,
    deliver: bool,
}

impl Local<'_> {
    fn capture(
        self,
        log: &mut Journal,
        writer: &str,
        doc: &str,
        changes: impl IntoIterator<Item = io::Result<(String, Vec<u8>)>>,
        verify: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        // Once the input bytes are owned, briefly lock and verify the
        // physical generation. A later stroke must not invalidate this
        // observation while the private save is being encoded or synced.
        #[cfg(target_os = "linux")]
        self.state.store.check_editor_lock(doc)?;
        #[cfg(not(target_os = "linux"))]
        let _ = doc;
        let snapshot = || {
            self.verify_document(doc)?;
            #[cfg(target_os = "linux")]
            let guards = self.state.store.lock_editor_page(doc)?;
            verify()?;
            #[cfg(target_os = "linux")]
            if let Some(guard) = &guards {
                guard.verify()?;
            }
            self.verify_document(doc)
        };
        if self.stock.is_some() {
            // Stock must remain stopped up to the commit boundary.
            log.capture(writer, changes, snapshot)
        } else {
            log.capture_observed(writer, changes, snapshot, || self.verify_document(doc))
        }
    }

    fn verify_document(self, doc: &str) -> io::Result<()> {
        self.verify()?;
        self.state.store.check_local_lock(doc)
    }

    fn verify(self) -> io::Result<()> {
        if self.state.store.stock_owns_index != self.stock.is_some()
            || self.stock.is_some_and(|current| {
                self.state.dbus.is_some() || self.writer.is_none() || !current()
            })
        {
            return Err(io::Error::other("Tablet account changed"));
        }
        Ok(())
    }

    fn attach(self, journal: &mut Journal, pin: Option<&str>) -> io::Result<()> {
        self.verify()?;
        let Some(id) = self.writer else { return Ok(()) };
        let before = journal.progress();
        if self.stock.is_some() {
            journal.attach(id, Provenance::Stock, pin)?;
        } else {
            journal.attach(id, Provenance::Editor, pin)?;
        }
        if before != journal.progress() {
            self.wake.notify_one();
        }
        Ok(())
    }
}

enum Join {
    Waiting,
    AwaitingReceipt,
    Untouched,
    Recheck,
}

struct Notebook {
    document: String,
    library: String,
    kind: Option<String>,
    journal: Arc<Mutex<Journal>>,
    relay: Option<relay::Relay>,
    stamps: Files,
    indexed: Option<Arc<Mutex<Option<String>>>>,
}

type Files = BTreeMap<String, (PathBuf, FileStamp)>;

fn reader_update(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::Unsupported && error.to_string() == delivery::READER_UPDATE
}

// Never include a path, a notebook identifier, an untrusted error, or an
// encrypted frame in diagnostics. Only an exact, known error gets a label.
fn pending_reason(error: &io::Error) -> &'static str {
    if reader_update(error) {
        return " (tablet reader incompatible)";
    }
    if error.kind() != io::ErrorKind::Other {
        return "";
    }
    match error.to_string().as_str() {
        "Incomplete legacy journal" => " (legacy layout)",
        "Revision does not follow this history" => " (legacy sequence)",
        "Invalid encrypted object" => " (object validation)",
        "Invalid encrypted notebook" => " (notebook validation)",
        "Invalid installed registration" => " (registration)",
        "Invalid installed membership" => " (membership)",
        "Invalid installed catalogue" => " (installed catalogue)",
        "Invalid native inventory" => " (native inventory)",
        "Incomplete native ancestry" => " (native ancestry)",
        "Notebook changed during capture" => " (concurrent edit)",
        "Tablet account changed" => " (account switch)",
        "Missing original tablet journal" => " (deferred journal)",
        "Page needs an earlier edit or an updated reader" => " (page dependencies)",
        "Read the original saves for this version" => " (history dependencies)",
        _ => "",
    }
}

#[test]
fn pending_reason_is_redacted() {
    let update = io::Error::new(io::ErrorKind::Unsupported, delivery::READER_UPDATE);
    assert!(reader_update(&update));
    assert_eq!(
        pending_reason(&update),
        " (tablet reader incompatible)"
    );
    assert!(!reader_update(&io::Error::other(delivery::READER_UPDATE)));
    assert!(!reader_update(&io::ErrorKind::Unsupported.into()));
    assert_eq!(pending_reason(&invalid()), " (notebook validation)");
    assert_eq!(
        pending_reason(&io::Error::other(
            "Invalid encrypted notebook at /private/document"
        )),
        ""
    );
    assert_eq!(
        pending_reason(&io::Error::from(io::ErrorKind::NotFound)),
        ""
    );
}

fn invalid() -> io::Error {
    io::Error::other("Invalid encrypted notebook")
}

// Reject positional arrays even though Serde can decode them as structs.
pub(crate) fn config_object<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> io::Result<T> {
    if !bytes.trim_ascii_start().starts_with(b"{") {
        return Err(invalid());
    }
    serde_json::from_slice(bytes).map_err(|_| invalid())
}

fn check_books(encrypted: &[Enrollment], sync: Option<&relay::Connection>) -> io::Result<()> {
    let mut documents = BTreeSet::new();
    let mut libraries = BTreeSet::new();
    let pinned = encrypted.iter().filter(|b| b.from.is_some()).count();
    let single = sync.is_some_and(|s| s.from.is_some());
    if encrypted.is_empty()
        || (single && encrypted.len() != 1)
        || (pinned > 0 && (single || sync.is_none() || pinned != encrypted.len()))
        || encrypted.iter().any(|b| {
            !documents.insert(b.document.to_ascii_lowercase()) || !libraries.insert(&b.library)
        })
    {
        return Err(invalid());
    }
    Ok(())
}

pub fn read_config(path: &Path) -> io::Result<(File, Vec<u8>)> {
    read_private_path(path, 1 << 20)
}

fn read_private_path(path: &Path, limit: u64) -> io::Result<(File, Vec<u8>)> {
    let path = std::path::absolute(path)?;
    let parent =
        crate::native_capture::directory(&path.parent().ok_or_else(invalid)?.canonicalize()?)?;
    let file = regular_file(&parent, path.file_name().ok_or_else(invalid)?, limit)?;
    let bytes = crate::store::read_stable(&file, limit, None)?;
    Ok((file, bytes))
}

// Validate a staged profile before stopping either sync service. Upgrades
// may replace a revoked token or extend the same library’s key history.
fn identity(path: &std::ffi::OsStr) -> io::Result<serde_json::Value> {
    let (file, bytes) = read_config(Path::new(path))?;
    require_private(&file, "Private notebook configuration required")?;
    match config_object(&bytes)? {
        Profile::Directory { directory, sync } => {
            directory.connect(&sync)?;
        }
        Profile::Books {
            encrypted,
            sync: Some(sync),
        } => {
            check_books(&encrypted, Some(&sync))?;
            for book in encrypted {
                book.connect(Some(&sync))?;
            }
        }
        _ => return Err(invalid()),
    }
    profile_identity(&bytes)
}

fn profile_identity(bytes: &[u8]) -> io::Result<serde_json::Value> {
    let mut data: serde_json::Value = serde_json::from_slice(bytes)?;
    if data["encrypted"]
        .as_array()
        .is_some_and(|books| books.iter().any(|b| !b.is_object()))
    {
        return Err(invalid());
    }
    data["sync"]
        .as_object_mut()
        .ok_or_else(invalid)?
        .remove("token");
    Ok(data)
}

// Credential renewal keeps the original writer, directory and first key.
// The journal separately verifies every extension of that key.
#[cfg(target_os = "linux")]
pub(crate) fn pairing_digest(bytes: &[u8]) -> io::Result<String> {
    let mut identity = profile_identity(bytes)?;
    let key = identity["directory"]["key"].as_str().ok_or_else(invalid)?;
    identity["directory"]["key"] = key.split('.').next().ok_or_else(invalid)?.into();
    Ok(crate::store::sha256_hex(&serde_json::to_vec(&identity)?))
}

fn extends_key(new: &str, old: &str) -> bool {
    new.strip_prefix(old)
        .is_some_and(|suffix| suffix.starts_with('.'))
}

pub fn preflight(args: &[std::ffi::OsString]) -> io::Result<()> {
    match args {
        [flag, staged] if flag == "--check-encrypted-profile" => {
            identity(staged)?;
        }
        [flag, staged, config, previous]
            if flag == "--check-encrypted-profile" && config == "--cloud-config" =>
        {
            let next = identity(staged)?;
            let mut prior = identity(previous)?;
            if let (Some(a), Some(b)) = (
                next["directory"]["key"].as_str(),
                prior["directory"]["key"].as_str(),
            ) {
                if extends_key(a, b) {
                    prior["directory"]["key"] = a.into();
                }
            }
            if prior != next {
                return Err(invalid());
            }
        }
        _ => return Err(invalid()),
    }
    Ok(())
}

pub fn open(path: &Path, live: &Path, file: &File, profile: Profile) -> io::Result<EnrollmentSet> {
    let meta = path.symlink_metadata()?;
    require_private(file, "Private notebook configuration required")?;
    let root = path.canonicalize()?;
    let parent = root.parent().ok_or_else(invalid)?;
    let live = live.canonicalize()?;
    if !meta.is_file() || parent.starts_with(&live) {
        return Err(invalid());
    }
    let (encrypted, sync) = match profile {
        Profile::Directory { directory, sync } => {
            return Ok(EnrollmentSet {
                #[cfg(target_os = "linux")]
                peer: None,
                directory: Some(Box::new(directory.open(&sync, parent, &live)?)),
                books: vec![],
                sync: Some(sync),
            })
        }
        Profile::Books { encrypted, sync } => (encrypted, sync),
    };
    check_books(&encrypted, sync.as_ref())?;
    let mut books = Vec::new();
    for (index, book) in encrypted.into_iter().enumerate() {
        match book.open(parent, Home::Standalone(&live), sync.as_ref(), None, None) {
            Ok(book) => books.push(book),
            Err(e) => eprintln!(
                "Encrypted notebook {} unavailable at startup: {}",
                index + 1,
                e.kind()
            ),
        }
    }
    if books.is_empty() {
        return Err(io::Error::other("No encrypted notebook could be opened"));
    }
    Ok(EnrollmentSet {
        #[cfg(target_os = "linux")]
        peer: None,
        directory: None,
        books,
        sync,
    })
}

enum Home<'a> {
    Standalone(&'a Path),
    Library(&'a File),
}

impl Home<'_> {
    fn prepare(&self, dir: &Path) -> io::Result<File> {
        if restore::absent(dir)? {
            fs::DirBuilder::new().mode(0o700).create(dir)?;
            sync_directory(dir.parent().ok_or_else(invalid)?)?;
        }
        if !dir.symlink_metadata()?.is_dir() {
            return Err(invalid());
        }
        match self {
            Self::Standalone(live) => {
                let opened = open_separate_capture_directory(dir, live)?;
                require_private(&opened, "Private history directory required")?;
                Ok(opened)
            }
            Self::Library(parent) => crate::native_capture::private_child(parent, dir),
        }
    }
}

impl Enrollment {
    fn connect(
        &self,
        sync: Option<&relay::Connection>,
    ) -> io::Result<(Vault, Option<relay::Relay>)> {
        if !uuid(&self.document) {
            return Err(invalid());
        }
        let vault = Vault::from_hex(&self.library, &self.key).map_err(io::Error::other)?;
        let relay = sync
            .map(|c| c.connect(&self.library, self.from.clone()))
            .transpose()?;
        Ok((vault, relay))
    }

    fn open(
        self,
        root: &Path,
        home: Home<'_>,
        sync: Option<&relay::Connection>,
        kind: Option<String>,
        stock: Option<&str>,
    ) -> io::Result<Notebook> {
        let (journal, relay) = self.journal(root, home, sync)?;
        self.finish(journal, relay, kind, stock)
    }

    fn journal(
        &self,
        root: &Path,
        home: Home<'_>,
        sync: Option<&relay::Connection>,
    ) -> io::Result<(Journal, Option<relay::Relay>)> {
        let (vault, mut relay) = self.connect(sync)?;
        let library = &self.library;
        let nested = matches!(home, Home::Library(_));
        if let Some(r) = relay.as_mut().filter(|_| nested) {
            r.select_book();
        }
        let joining = relay.as_mut().filter(|r| r.from.is_some());
        let dir = root.join(match &joining {
            _ if nested => library.clone(),
            Some(r) => format!("history-{library}-{}", r.writer),
            None => format!("history-{library}"),
        });
        home.prepare(&dir)?;
        Ok((Journal::open(&dir, vault)?, relay))
    }

    fn finish(
        self,
        mut journal: Journal,
        mut relay: Option<relay::Relay>,
        kind: Option<String>,
        stock: Option<&str>,
    ) -> io::Result<Notebook> {
        let Self {
            document, library, ..
        } = self;
        let nested = kind.is_some();
        let joining = relay.as_mut().filter(|r| r.from.is_some());
        if let Some(tip) = journal.head(&library) {
            // A partially fetched prefix may predate the registered catalogue.
            // A new writer checks it after bootstrap, before installing files.
            let ready = joining
                .as_ref()
                .is_none_or(|r| journal.head(&r.writer).is_some());
            if ready || !nested {
                verify_member(&journal, &tip, &document, kind.as_deref())?;
            }
        } else if joining.is_none() && journal.ids().len() != 0 {
            return Err(invalid());
        }
        if let Some(r) = joining {
            if let Some(pin) = journal.attached(&r.writer) {
                let registered = r.from.as_deref().ok_or_else(invalid)?;
                if !journal.live_range(&library, registered, pin) || !nested && pin != registered {
                    return Err(io::Error::other("Invalid installed registration"));
                }
                if nested {
                    verify_member(&journal, registered, &document, kind.as_deref())?;
                }
                r.from = Some(pin.to_owned());
            }
        } else if let Some(id) = stock {
            journal.attach(id, Provenance::Stock, None)?;
        } else if let Some(r) = &relay {
            journal.attach(&r.writer, Provenance::Editor, None)?;
        } else if journal.originating_writer().is_some() {
            return Err(invalid());
        }
        Ok(Notebook {
            document,
            library,
            kind,
            journal: Arc::new(Mutex::new(journal)),
            relay,
            stamps: Files::new(),
            indexed: None,
        })
    }
}

fn verify_member(log: &Journal, id: &str, doc: &str, kind: Option<&str>) -> io::Result<()> {
    if log.read(id, "document")?.as_deref() != Some(doc.as_bytes()) {
        return Err(io::Error::other("Invalid installed membership"));
    }
    if let Some(kind) = kind {
        let bytes = log.read(id, "content")?.ok_or_else(invalid)?;
        let content: serde_json::Value = serde_json::from_slice(&bytes)
            .map_err(|_| io::Error::other("Invalid installed catalogue"))?;
        if weft_revisions::catalogue::document_kind(&content) != Some(kind)
            || weft_revisions::catalogue::document_order(&content).is_none()
        {
            return Err(io::Error::other("Invalid installed catalogue"));
        }
    }
    Ok(())
}

fn add(files: &mut Files, key: String, path: PathBuf) -> io::Result<()> {
    let meta = path.symlink_metadata()?;
    if matches!(key.as_str(), "pdf" | "epub") && meta.is_file() && meta.len() > MAX_SOURCE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::FileTooLarge,
            "PDF or EPUB exceeds 128 MiB",
        ));
    }
    // A standalone capture must also fit a fresh tablet's asset limit.
    if !meta.is_file()
        || meta.len() > MAX_ASSET_BYTES && key.rsplit('/').next().is_some_and(valid_asset_filename)
    {
        return Err(invalid());
    }
    files.insert(
        key,
        (path, FileStamp::from_metadata(&meta).ok_or_else(invalid)?),
    );
    Ok(())
}

type Inputs = Box<dyn Iterator<Item = io::Result<(String, Vec<u8>)>>>;

fn changed_files<'a>(
    root: &'a Path,
    files: &'a Files,
    prior: &'a Files,
) -> impl Iterator<Item = io::Result<(String, Vec<u8>)>> + 'a {
    files
        .iter()
        .filter(|(key, (_, stamp))| prior.get(*key).is_none_or(|(_, old)| old != stamp))
        .flat_map(move |(key, (path, stamp))| {
            capture_file(root, key, path, stamp)
                .unwrap_or_else(|e| Box::new(std::iter::once(Err(e))))
        })
}

fn capture_file(root: &Path, key: &str, path: &Path, stamp: &FileStamp) -> io::Result<Inputs> {
    if opaque::opaque(key) {
        let bytes = opaque::read(root, key, path, stamp)?;
        return Ok(Box::new(std::iter::once(Ok((key.into(), bytes)))));
    }
    if matches!(key, "pdf" | "epub") {
        let file = open_source(path, stamp)?;
        return Ok(Box::new(source_files(key, file)?));
    }
    let bytes = read_stamped(path, stamp)?;
    if bytes.is_empty()
        && !key.ends_with("/ink")
        && !matches!(key, "pagedata" | "tombstone" | "cloudarchive")
        || matches!(key, "metadata" | "content")
            && !serde_json::from_slice::<serde_json::Value>(&bytes).is_ok_and(|v| v.is_object())
    {
        return Err(invalid());
    }
    Ok(Box::new(std::iter::once(Ok((key.into(), bytes)))))
}

fn open_source(path: &Path, stamp: &FileStamp) -> io::Result<File> {
    let dir = File::open(path.parent().ok_or_else(invalid)?)?;
    let file = regular_file(
        &dir,
        path.file_name().ok_or_else(invalid)?,
        MAX_SOURCE_BYTES,
    )?;
    if FileStamp::from_metadata(&file.metadata()?).as_ref() != Some(stamp) {
        return Err(io::ErrorKind::WouldBlock.into());
    }
    Ok(file)
}

// A partial download is safe to archive. A failed OS lock is not.
fn incomplete(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::WouldBlock && error.raw_os_error().is_none()
}

enum Snapshot {
    Exact,
    Editor,
    Stock,
}

// Keep one set of candidates across the complete capture. A tablet with
// yesterday's ink and today's metadata may match neither revision.
fn matching_snapshot<'a>(
    log: &Journal,
    pins: Vec<(&'a str, BTreeSet<&str>, bool)>,
    inputs: impl Iterator<Item = io::Result<(String, Vec<u8>)>>,
    mode: Snapshot,
) -> io::Result<(&'a str, Vec<String>)> {
    let mut candidates = pins
        .into_iter()
        .map(|(pin, added, partial)| (pin, added, partial, Vec::new()))
        .collect::<Vec<_>>();
    for item in inputs {
        let (key, bytes) = item?;
        for i in (0..candidates.len()).rev() {
            let (pin, added, partial, independent) = &mut candidates[i];
            if !log.verify_entry(pin, &key, &bytes)? {
                if matches!(mode, Snapshot::Stock) && log.pinned_source(pin, &key) {
                    // Keep checking every other file. A complete match at
                    // another pin still wins over a partial stock download.
                    *partial = true;
                } else if !matches!(mode, Snapshot::Exact)
                    && (added.contains(key.as_str())
                        || log.independent_file(pin, &key, &bytes)?
                        || log.initialized_file(pin, &key, &bytes)?
                        || key == "metadata" && log.enrollment_metadata(pin, &bytes)?)
                {
                    independent.push(key.clone());
                } else if matches!(mode, Snapshot::Stock)
                    && matches!(key.as_str(), "metadata" | "content" | "pagedata")
                {
                    // A valid but divergent stock listing is not a base for
                    // installation. Preserve it privately, then let rm-sync
                    // fetch updates. Keep checking the actual ink and assets.
                    *partial = true;
                } else {
                    candidates.remove(i);
                }
            }
        }
        if candidates.is_empty() {
            break;
        }
    }
    let (pin, _, partial, independent) = candidates
        .into_iter()
        .min_by_key(|(_, _, partial, independent)| (*partial, !independent.is_empty()))
        .ok_or_else(|| io::Error::other("Tablet differs from the recovery revision"))?;
    if partial {
        return Err(io::ErrorKind::WouldBlock.into());
    }
    Ok((pin, independent))
}

fn verify_capture(
    log: &Journal,
    pin: &str,
    root: &Path,
    key: &str,
    path: &Path,
    stamp: &FileStamp,
) -> io::Result<()> {
    // Compare cold sources one verified chunk at a time. An annotation
    // must stay on exactly the background named by its installed receipt.
    if matches!(key, "pdf" | "epub") {
        let file = open_source(path, stamp)?;
        let same = log.verify_source(pin, key, &file)?;
        if FileStamp::from_metadata(&file.metadata()?).as_ref() != Some(stamp) {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        return same.then_some(()).ok_or_else(invalid);
    }
    matching_snapshot(
        log,
        vec![(pin, BTreeSet::new(), false)],
        capture_file(root, key, path, stamp)?,
        Snapshot::Exact,
    )
    .map(drop)
}

fn read_stamped(path: &Path, stamp: &FileStamp) -> io::Result<Vec<u8>> {
    let dir = File::open(path.parent().ok_or_else(invalid)?)?;
    let file = regular_file(&dir, path.file_name().ok_or_else(invalid)?, MAX_PAGE_BYTES)?;
    crate::store::read_stable(&file, MAX_PAGE_BYTES, Some(stamp))
}

// An erased photo can remain in history and on the editor filesystem while
// stock omits it. Only an exact v6 scene and a complete set of live bindings
// can prove this. Never synthesize a missing file or discard its history.
fn unreferenced_photo(log: &Journal, pin: &str, key: &str, files: &Files) -> io::Result<bool> {
    let Some((page, name)) = key
        .split_once('/')
        .filter(|(p, n)| uuid(p) && valid_asset_filename(n))
    else {
        return Ok(false);
    };
    let ink = format!("{page}/ink");
    let Some((path, stamp)) = files.get(&ink) else {
        return Ok(false);
    };
    let scene = read_stamped(path, stamp)?;
    if files.contains_key(key)
        || !log.verify_entry(pin, &ink, &scene)?
        || !weft_revisions::ink::framed(&scene)
        || !log
            .read(pin, key)?
            .is_some_and(|data| weft_revisions::catalogue::valid_image(name, &data))
    {
        return Ok(false);
    }
    let Some(names) = weft_revisions::ink::images(&scene) else {
        return Ok(false);
    };
    for asset in names {
        let id = format!("{page}/{asset}");
        let Some((path, stamp)) = files.get(&id) else {
            return Ok(false);
        };
        let bytes = read_stamped(path, stamp)?;
        if asset.eq_ignore_ascii_case(name)
            || !weft_revisions::catalogue::valid_image(&asset, &bytes)
            || !log.verify_entry(pin, &id, &bytes)?
        {
            return Ok(false);
        }
    }
    Ok(true)
}

fn native_keys<'a>(
    log: &Journal,
    tip: &str,
    keys: impl IntoIterator<Item = &'a str>,
) -> io::Result<BTreeSet<&'a str>> {
    let mut native = BTreeSet::new();
    let has_epub = std::cell::LazyCell::new(|| log.keys(tip).contains("epub"));
    for key in keys {
        if opaque::opaque(key) {
            let document = log.read(tip, "document")?.ok_or_else(invalid)?;
            let doc = std::str::from_utf8(&document).map_err(|_| invalid())?;
            let data = log.read(tip, key)?.ok_or_else(invalid)?;
            opaque::validate(key, doc, &data)?;
            if weft_revisions::catalogue::local_metadata(key, &data, doc, *has_epub) {
                continue;
            }
        }
        if private_file(key) {
            log.check_file(tip, key)?;
        } else {
            native.insert(key);
        }
    }
    Ok(native)
}

fn document_files(root: &Path, doc: &str) -> io::Result<Files> {
    let mut files = backing_files(root, doc)?;
    add(
        &mut files,
        "metadata".into(),
        root.join(format!("{doc}.metadata")),
    )?;
    Ok(files)
}

fn backing_files(root: &Path, doc: &str) -> io::Result<Files> {
    let files = available_files(root, doc, &["content", "pagedata", "pdf", "epub"])?;
    if !files.contains_key("content") {
        return Err(io::ErrorKind::NotFound.into());
    }
    Ok(files)
}

fn available_files(root: &Path, doc: &str, names: &[&str]) -> io::Result<Files> {
    let mut files = Files::new();
    for &ext in names {
        let path = root.join(format!("{doc}.{ext}"));
        if !restore::absent(&path)? {
            add(&mut files, ext.into(), path)?;
        }
    }
    Ok(files)
}

fn inventory(store: &crate::store::Store, doc: &str) -> io::Result<Files> {
    scan_pages(document_files(&store.xochitl_dir, doc)?, store, doc)
}

fn scan_pages(mut files: Files, store: &crate::store::Store, doc: &str) -> io::Result<Files> {
    let root = &store.xochitl_dir;
    store.check_local_lock(doc)?;
    for path in store.extra_paths(doc)? {
        if opaque::local_metadata(root, doc, &path, files.contains_key("epub"))? {
            continue;
        }
        opaque::include(&mut files, root, doc, path)?;
    }
    let folder = root.join(doc);
    if restore::absent(&folder)? {
        return Ok(files);
    }
    if !folder.symlink_metadata()?.is_dir() {
        return Err(invalid());
    }
    for entry in fs::read_dir(&folder)? {
        let entry = entry?;
        let name = entry.file_name().into_string().map_err(|_| invalid())?;
        if let Some(page) = name.strip_suffix(".rm").filter(|id| uuid(id)) {
            add(&mut files, format!("{page}/ink"), entry.path())?;
        } else if uuid(&name) {
            if !entry.file_type()?.is_dir() {
                return Err(invalid());
            }
            for image in fs::read_dir(entry.path())? {
                let image = image?;
                let file = image.file_name().into_string().map_err(|_| invalid())?;
                if valid_asset_filename(&file) {
                    let key = format!("{name}/{file}");
                    if image.file_type()?.is_symlink() {
                        let (path, meta) = linked_image(root, &image.path())?;
                        files.insert(
                            key,
                            (path, FileStamp::from_metadata(&meta).ok_or_else(invalid)?),
                        );
                    } else {
                        add(&mut files, key, image.path())?;
                    }
                } else if !file.starts_with(".weft-") {
                    opaque::include(&mut files, root, doc, image.path())?;
                }
            }
        } else if !name.starts_with(".weft-")
            && !(store.stock_owns_index && name.strip_suffix(".rm.remote").is_some_and(uuid))
        {
            opaque::include(&mut files, root, doc, entry.path())?;
        }
    }
    Ok(files)
}

// Private archives for the directory and its independently running books
// share the same writer-scoped journal layout and checked manifest.
fn private_log(
    home: &File,
    path: PathBuf,
    (branch, vault): (String, Vault),
    changed: bool,
) -> io::Result<Option<(String, Journal)>> {
    let parent = Home::Library(home).prepare(&path)?;
    let slot = path.join(&branch);
    let existing = !restore::absent(&slot)?;
    Home::Library(&parent).prepare(&slot)?;
    if existing && !changed {
        return Ok(None);
    }
    Ok(Some((branch, Journal::open(&slot, vault)?)))
}

// A private snapshot has no merge semantics. In particular, another
// observed .rm must not turn an earlier archive into a replayed scene.
// Keep interpreted names out of the shared log's native readers.
fn archive_key(key: &str) -> String {
    if matches!(key, "metadata" | "content") || key.ends_with("/ink") {
        format!("raw/{key}.bin")
    } else {
        key.to_owned()
    }
}

fn archive_inputs<'a>(
    root: &'a Path,
    files: &'a Files,
    receipt: Option<(&str, &str)>,
) -> io::Result<impl Iterator<Item = io::Result<(String, Vec<u8>)>> + 'a> {
    let paths = files
        .keys()
        .map(|key| (key, archive_key(key)))
        .collect::<BTreeMap<_, _>>();
    let manifest = serde_json::to_vec(&serde_json::json!({
        "version": 2, "receipt": receipt, "files": paths,
    }))?;
    let inputs = files.iter().map(move |(key, (path, stamp))| {
        let bytes = if opaque::opaque(key) {
            opaque::read(root, key, path, stamp)?
        } else if matches!(key.as_str(), "pdf" | "epub") {
            let file = open_source(path, stamp)?;
            crate::store::read_stable(&file, MAX_SOURCE_BYTES, Some(stamp))?
        } else {
            read_stamped(path, stamp)?
        };
        Ok((archive_key(key), bytes))
    });
    Ok(std::iter::once(Ok(("files".into(), manifest))).chain(inputs))
}

fn archive_files(
    (branch, mut log): (String, Journal),
    root: &Path,
    files: &Files,
    verify: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    log.capture(&branch, archive_inputs(root, files, None)?, verify)
}

impl Notebook {
    // A sealed delivery may be in progress, or another writer may have
    // removed and reused this page key. Keep each subsequent physical
    // observation in a separate, local-only journal before any handoff.
    fn archive_unresolved(
        &self,
        local: Local<'_>,
        log: &Journal,
        files: &Files,
        receipt: (&str, &str),
        verify: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        let writer = local.writer.ok_or_else(invalid)?;
        let doc = &self.document;
        let path = log.local_parent()?;
        let home = crate::native_capture::directory(path)?;
        require_private(&home, "Private library required")?;
        let key = log.local_copy(writer, doc)?;
        let (branch, mut archive) =
            private_log(&home, path.join(format!("unresolved-{doc}")), key, true)?
                .ok_or_else(invalid)?;
        let changes = archive_inputs(&local.state.store.xochitl_dir, files, Some(receipt))?;
        local.capture(&mut archive, &branch, doc, changes, || {
            log.check_root()?;
            verify()
        })
    }

    // Local enrollment never waits for the network. While one copy is
    // waiting for an editor reload the other can still exchange changes.
    #[cfg(test)]
    async fn join(&mut self, local: Local<'_>, pin: &str, deferred: bool) -> io::Result<bool> {
        Ok(!matches!(
            self.join_state(local, pin, deferred).await?,
            Join::Waiting | Join::AwaitingReceipt
        ))
    }

    async fn join_state(
        &mut self,
        local: Local<'_>,
        pin: &str,
        deferred: bool,
    ) -> io::Result<Join> {
        local.verify_document(&self.document)?;
        let writer = local.writer.ok_or_else(invalid)?;
        let root = &local.state.store.xochitl_dir;
        let joined = {
            let mut log = self.journal.lock().unwrap();
            if log.head(writer).is_some() {
                local.attach(&mut log, None)?;
                true
            } else if log.is_confirmed(pin) || deferred && local.stock.is_some() {
                // The private copy may join this tablet's own sealed first save
                // before the optional Free window admits it to Weft.
                false
            } else {
                return Err(invalid());
            }
        };
        let staged = !restore::absent(&root.join(self.staged_metadata(writer)))?;
        let marker = root
            .join(&self.document)
            .join(format!(".weft-enroll-{writer}"));
        if !joined
            && !local.deliver
            && restore::absent(&root.join(format!("{}.metadata", self.document)))?
            && restore::absent(&marker)?
        {
            return Ok(Join::Waiting);
        }
        if joined && !staged && restore::absent(&marker)? {
            return Ok(Join::Untouched);
        }
        let slot = relay::SCANS.acquire().await.unwrap();
        let selected = tokio::task::block_in_place(|| {
            let mut pins = if self.kind.is_some() {
                let Some(pins) =
                    self.restore_pins(root, pin, writer, local.stock.map(|_| deferred))?
                else {
                    return Ok(None);
                };
                pins
            } else {
                Pins {
                    selected: pin.to_owned(),
                    first: None,
                }
            };
            let published = if !joined || staged {
                match self.restore_missing(local, &pins.selected, writer)? {
                    restore::Installation::CaptureExisting => {
                        self.capture(local, Some(&mut pins))?;
                        None
                    }
                    restore::Installation::Installed(folder) => folder,
                }
            } else {
                None
            };
            Ok::<_, io::Error>(Some((pins.selected, published)))
        })?;
        drop(slot);
        local.verify_document(&self.document)?;
        // The folder rename can reach the watcher after the files are
        // installed. Hold the exact descriptor through the reload receipt.
        let Some((selected, _published_folder)) = selected else {
            return Ok(Join::AwaitingReceipt);
        };
        self.finish_restore(local.state, writer, &selected).await?;
        Ok(Join::Recheck)
    }

    fn capture(&mut self, local: Local<'_>, join: Option<&mut Pins>) -> io::Result<bool> {
        self.capture_observed(local, join, None)
    }

    fn capture_observed(
        &mut self,
        local: Local<'_>,
        join: Option<&mut Pins>,
        observed: Option<Files>,
    ) -> io::Result<bool> {
        let _timing = crate::timing::CAPTURE.start();
        local.verify_document(&self.document)?;
        let store = &local.state.store;
        let writer = local.writer;
        let root = &store.xochitl_dir;
        let enrolling = join.is_some();
        let mut files = match observed.map_or_else(|| inventory(store, &self.document), Ok) {
            Err(e) if local.stock.is_some() && e.kind() == io::ErrorKind::NotFound => {
                return Err(io::ErrorKind::WouldBlock.into())
            }
            result => result?,
        };
        if files == self.stamps {
            return Ok(false);
        }
        let mut journal = self.journal.lock().unwrap();
        if enrolling && journal.install_blocked() {
            return Err(io::ErrorKind::Unsupported.into());
        }
        let start = journal.ids().len();
        if !enrolling {
            local.attach(&mut journal, None)?;
        }
        let mut private = Files::new();
        let mut missing = BTreeMap::new();
        let mut staged = BTreeMap::new();
        if self.kind.is_some() {
            let (path, stamp) = files.get("content").ok_or_else(invalid)?;
            let content = serde_json::from_slice(&read_stamped(path, stamp)?)?;
            staged = opaque::combined(root, &self.document, &files, &content)?;
            let has = |key: &str| files.contains_key(key) || staged.contains_key(key);
            let incomplete_book = |e: &'static str| {
                if local.stock.is_some() {
                    io::Error::from(io::ErrorKind::WouldBlock)
                } else {
                    io::Error::other(e)
                }
            };
            if enrolling && staged.is_empty() && self.kind.as_deref() == Some("notebook") {
                let (kind, pages) = weft_revisions::catalogue::inventory_kind(&content, has)
                    .map_err(incomplete_book)?;
                if kind != "notebook" {
                    return Err(incomplete_book("Notebook type changed"));
                }
                for page in pages {
                    let key = format!("{page}/ink");
                    if !has(&key) {
                        let blank = weft_revisions::ink::empty_page(&page).ok_or_else(invalid)?;
                        missing.insert(key, blank);
                    }
                }
            } else {
                weft_revisions::catalogue::complete(&content, self.kind.as_deref(), has)
                    .map_err(|_| incomplete_book("Invalid native inventory"))?;
            }
            // An older .lines file cannot replace a newer native save just
            // because its individual files are temporarily unavailable.
            if !enrolling && !staged.is_empty() {
                if let Some(basis) = journal.head(writer.unwrap_or(&self.library)) {
                    for (key, bytes) in &staged {
                        if !journal.verify_entry(&basis, key, bytes)? {
                            return Err(incomplete_book(
                                "Combined notebook differs from installed pages",
                            ));
                        }
                    }
                }
            }
            if local.stock.is_none() && writer.is_some() {
                let retired = journal.retired_originals(&self.library, &content)?;
                private = files
                    .extract_if(.., |k, _| {
                        k.split_once('/').is_some_and(|(p, _)| retired.contains(p))
                    })
                    .collect();
            }
        }
        let verify = |files: &Files| {
            let current = inventory(store, &self.document)?;
            let changed = current.len() != files.len() + private.len()
                || files
                    .iter()
                    .chain(&private)
                    .any(|(k, stamp)| current.get(k) != Some(stamp));
            // An editor write can outrun its last filesystem notification.
            // Discard this observation and rescan after the quiet period.
            // Stock treats WouldBlock as an incomplete download.
            if (changed && (local.stock.is_some() || enrolling))
                || (self.kind.is_some() && store.hidden(&self.document)?)
            {
                return Err(io::Error::other("Notebook changed during capture"));
            }
            if changed {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            local.verify_document(&self.document)
        };
        if let Some(writer) = writer.filter(|_| !enrolling) {
            let stale = journal.stale_keys(writer);
            if !stale.is_empty() {
                // Include the page's own resources and catalogue, without
                // re-reading an unrelated backing PDF after each pen lift.
                let affected = files
                    .iter()
                    .filter(|(key, _)| {
                        matches!(key.as_str(), "content" | "metadata")
                            || stale.contains(*key)
                            || key
                                .split_once('/')
                                .is_some_and(|(p, _)| stale.contains(&format!("{p}/ink")))
                    })
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect::<Files>();
                if affected.iter().any(|(k, v)| self.stamps.get(k) != Some(v)) {
                    let parent = journal.head(writer).ok_or_else(invalid)?;
                    let source = journal.head(&self.library).ok_or_else(invalid)?;
                    self.archive_unresolved(
                        local,
                        &journal,
                        &affected,
                        (&parent, &source),
                        || verify(&files),
                    )?;
                }
            }
        }
        if !private.is_empty() {
            let home = journal.local_parent()?;
            let archive = crate::native_capture::directory(home)?;
            require_private(&archive, "Private library required")?;
            let path = home.join(format!("retired-{}", self.document));
            let key = journal.local_copy(writer.ok_or_else(invalid)?, &self.document)?;
            let changed = private.iter().any(|(k, v)| self.stamps.get(k) != Some(v));
            if let Some(history) = private_log(&archive, path, key, changed)? {
                archive_files(history, root, &private, || {
                    journal.check_root()?;
                    verify(&files)
                })?;
            }
        }
        // An already-paired download can reuse an old filename before the
        // corresponding asset arrives. Keep the partial scan private until
        // stock finishes it or the confirmed mirror can prove the binding.
        if let Some(pin) = writer
            .filter(|_| !enrolling && local.stock.is_some() && self.kind.is_some())
            .and_then(|id| journal.head(id))
        {
            let known = journal.keys(&pin);
            let pages = known
                .iter()
                .filter_map(|&key| {
                    let (page, name) = key.split_once('/')?;
                    (valid_asset_filename(name) && !files.contains_key(key)).then_some(page)
                })
                .collect::<BTreeSet<_>>();
            for page in pages {
                let Some((path, stamp)) = files.get(&format!("{page}/ink")) else {
                    continue;
                };
                let scene = read_stamped(path, stamp)?;
                if weft_revisions::ink::images(&scene).is_some_and(|names| {
                    names.iter().any(|n| {
                        let key = format!("{page}/{n}");
                        known.contains(key.as_str()) && !files.contains_key(&key)
                    })
                }) {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
            }
        }
        let inputs = changed_files(root, &files, &self.stamps).map(|input| {
            let (key, bytes) = input?;
            if self.kind.is_some() {
                if opaque::opaque(&key) {
                    opaque::validate(&key, &self.document, &bytes)?;
                } else if key.ends_with("/ink") {
                    // Keep malformed stock input in the private archive while
                    // the handoff stays stopped. The editor can still record
                    // such a page as opaque alongside unaffected native pages.
                    if local.stock.is_some()
                        && !weft_revisions::ink::framed(&bytes)
                        && !opaque::versioned_page(&bytes)
                    {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "Unrecognized native page",
                        ));
                    }
                } else if key.contains('/') {
                    delivery::checked_item(&key, &bytes)?;
                } else if key == "metadata" {
                    let meta = serde_json::from_slice(&bytes)?;
                    let parent =
                        weft_revisions::catalogue::document_parent(&meta).ok_or_else(invalid)?;
                    if !store.can_apply_parent(&self.document, parent) {
                        return Err(invalid());
                    }
                }
            }
            Ok((key, bytes))
        });
        let pin = if let Some(candidates) = join {
            let keys = files
                .keys()
                .chain(staged.keys())
                .map(String::as_str)
                .chain(["document"])
                .collect();
            // A reinstalled tablet can hold any complete published revision.
            // Never turn an exact older save into an independent new edit.
            let preferred = if let Some(first) = &candidates.first {
                let document = ("document".to_owned(), self.document.as_bytes().to_vec());
                let prior = Files::new();
                let local = std::iter::once(Ok(document))
                    .chain(changed_files(root, &files, &prior))
                    .chain(
                        missing
                            .iter()
                            .chain(&staged)
                            .map(|(key, blank)| Ok((key.clone(), blank.clone()))),
                    );
                journal.enrollment_point(first, &candidates.selected, local)?
            } else {
                None
            };
            let mut pins = Vec::new();
            // A complete exact match always wins. For two independently
            // changed listings, prefer the one whose native pages agree.
            let ends = std::iter::once(candidates.selected.as_str())
                .chain(candidates.first.as_deref())
                .filter(|pin| Some(*pin) != preferred);
            for pin in preferred.into_iter().chain(ends) {
                if !journal.live_contains(&self.library, pin)
                    || journal.read(pin, "document")?.as_deref() != Some(self.document.as_bytes())
                {
                    continue;
                }
                let expected = native_keys(&journal, pin, journal.keys(pin))?;
                // A sparse PDF is complete without ink, but the registered
                // copy can have an annotation still in transit. Check every
                // present byte before allowing stock to fetch missing files.
                let mut partial = missing
                    .iter()
                    .chain(&staged)
                    .any(|(k, v)| !journal.matches_entry(pin, k, v));
                for &key in expected.difference(&keys) {
                    if !missing.contains_key(key)
                        && !journal.local_backup(pin, key)
                        && !(local.stock.is_some()
                            && self.kind.is_some()
                            && journal.is_confirmed(pin)
                            && unreferenced_photo(&journal, pin, key, &files)?)
                    {
                        partial = true;
                        break;
                    }
                }
                if partial && local.stock.is_none() {
                    continue;
                }
                // Stock may already have annotated a different sheet. Check
                // additions even while the missing files prevent enrollment.
                let mut added: BTreeSet<_> = keys.difference(&expected).copied().collect();
                let stock_base = (local.stock.is_some() && self.kind.is_some())
                    .then(|| candidates.first.as_deref().unwrap_or(&candidates.selected));
                if !added.is_empty() || stock_base.is_some() {
                    if self.kind.is_none() {
                        continue;
                    }
                    match journal.enrollment_additions(pin, stock_base, &added, |key| {
                        let (path, stamp) = files.get(key).ok_or(io::ErrorKind::NotFound)?;
                        read_stamped(path, stamp)
                    }) {
                        Ok(true) => (),
                        Ok(false) => continue,
                        Err(e) if incomplete(&e) => {
                            if local.stock.is_none() {
                                continue;
                            }
                            partial = true;
                        }
                        Err(e) => return Err(e),
                    }
                    // The new pages and their checked catalogue travel together.
                    added.insert("content");
                }
                pins.push((pin, added, partial));
            }
            let mode = if self.kind.is_none() {
                Snapshot::Exact
            } else if local.stock.is_some() {
                Snapshot::Stock
            } else {
                Snapshot::Editor
            };
            let (selected, independent) = matching_snapshot(&journal, pins, inputs, mode)?;
            candidates.selected = selected.to_owned();
            let selected = candidates.selected.as_str();
            verify(&files)?;
            // The exact selected revision proves a never-materialized blank.
            // Create it without replacement so the normal delivery path has
            // its real parent bytes, even on a restart or concurrent pen save.
            if !missing.is_empty() {
                store.check_quiet(&self.document)?;
            }
            for (key, bytes) in missing {
                if !journal.verify_entry(selected, &key, &bytes)? {
                    return Err(invalid());
                }
                let path = delivery::native_file(store, &self.document, &key, &bytes)?.1;
                let folder = root.join(&self.document);
                if restore::absent(&folder)? {
                    fs::create_dir(&folder)?;
                    sync_directory(root)?;
                }
                crate::store::install_new_file(&path, &bytes, 0o666, || verify(&files))?;
                add(&mut files, key.clone(), path)?;
                let (path, stamp) = &files[&key];
                if read_stamped(path, stamp)? != bytes {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
            }
            if !independent.is_empty() {
                let writer = writer.ok_or_else(invalid)?;
                if local.stock.is_some() {
                    journal.attach(writer, Provenance::Stock, Some(selected))?;
                } else {
                    journal.attach(writer, Provenance::Import, Some(selected))?;
                }
                // Keep the entire first save before releasing the book.
                // Reopen only the differing files, one at a time.
                let inputs = independent.into_iter().map(|key| {
                    let (path, stamp) = &files[&key];
                    Ok((key, read_stamped(path, stamp)?))
                });
                local.capture(&mut journal, writer, &self.document, inputs, || {
                    verify(&files)
                })?;
                files.append(&mut private);
                self.stamps = files;
                local.wake.notify_one();
                return Ok(true);
            }
            Some(selected)
        } else {
            let branch = writer
                .filter(|w| journal.head(w).is_some())
                .unwrap_or(&self.library);
            let first = journal
                .head(branch)
                .is_none()
                .then(|| Ok(("document".into(), self.document.as_bytes().to_vec())));
            let converted = staged
                .iter()
                .map(|(key, page)| Ok((key.clone(), page.clone())));
            let changes = first.into_iter().chain(inputs).chain(converted);
            if let Err(error) = local.capture(&mut journal, branch, &self.document, changes, || {
                verify(&files)
            }) {
                // A replacement source can change what every annotation
                // refers to. Retain this physical generation separately,
                // without publishing it or installing the older original.
                if local.stock.is_none()
                    && writer == Some(branch)
                    && error.kind() == io::ErrorKind::InvalidData
                {
                    let parent = journal.head(branch).ok_or_else(invalid)?;
                    let source = journal.head(&self.library).ok_or_else(invalid)?;
                    self.archive_unresolved(local, &journal, &files, (&parent, &source), || {
                        verify(&files)
                    })?;
                }
                return Err(error);
            }
            if !staged.is_empty() {
                // Verify every v5 page and its original file in the sealed
                // capture before recording the successful native inventory.
                let captured = journal.head(branch).ok_or_else(invalid)?;
                for (key, bytes) in &staged {
                    if !journal.verify_entry(&captured, key, bytes)? {
                        return Err(invalid());
                    }
                }
                let id = opaque::key(&format!("{}.lines", self.document));
                let (path, stamp) = files.get(&id).ok_or_else(invalid)?;
                if !journal.verify_entry(&captured, &id, &opaque::read(root, &id, path, stamp)?)? {
                    return Err(invalid());
                }
            }
            None
        };
        if enrolling || start == 0 {
            local.attach(&mut journal, pin)?;
        }
        let captured = journal.ids().len() != start;
        files.append(&mut private);
        self.stamps = files;
        Ok(captured)
    }
}

// Document UUID -> opaque scope and the two local wakeups. The root
// directory has no document UUID. Only scopes and tips leave the tablet.
type Registered = BTreeMap<String, (String, Arc<relay::Signal>)>;

#[derive(Clone, Default)]
struct Registry {
    writers: Arc<Mutex<Registered>>,
    recheck: Arc<tokio::sync::Notify>,
}

impl Registry {
    fn lock(&self) -> std::sync::LockResult<std::sync::MutexGuard<'_, Registered>> {
        self.writers.lock()
    }
}

fn start(
    mut book: Notebook,
    state: &crate::server::AppState,
    registry: &Registry,
    paused: bool,
    initial: relay::Priority,
) -> tokio::task::JoinHandle<()> {
    let signal = relay::Signal::watch(&book.journal.lock().unwrap(), registry.recheck.clone());
    signal.pause(paused);
    registry.lock().unwrap().insert(
        book.document.clone(),
        (book.library.clone(), signal.clone()),
    );
    if !paused {
        registry.recheck.notify_waiters();
    }
    let root = registry.lock().unwrap().get("").map(|(_, s)| s.clone());
    if book.kind.is_some() {
        let directory = root.clone();
        let state = state.store.clone();
        let doc = book.document.clone();
        let active = signal.clone();
        book.relay.as_mut().unwrap().guard_writes(move || {
            let signal = directory.as_ref().ok_or_else(invalid)?;
            let directory = signal.directory.lock().unwrap().clone();
            if active.hidden()
                || state.excluded(&doc)
                || !state.stock_owns_index && state.hidden(&doc)?
            {
                active.hide(true);
                return Err(io::ErrorKind::WouldBlock.into());
            }
            Ok(directory)
        });
    }
    if state.store.stock_owns_index {
        // Only the stopped stock generation can access its physical files.
        return tokio::spawn(relay::run(
            book.relay.unwrap(),
            book.journal,
            signal,
            root,
            initial,
        ));
    }
    let state = state.clone();
    let writer = book.relay.as_ref().map(|r| r.writer.clone());
    tokio::spawn(async move {
        let connection = book.relay.take();
        let pin = connection.as_ref().and_then(|r| r.from.clone());
        let copy = Local {
            state: &state,
            writer: writer.as_deref(),
            stock: None,
            wake: &signal.wake,
            deliver: true,
        };
        // A registration handoff must stop both halves of this writer.
        let log = book.journal.clone();
        let exchange = async {
            if let Some(relay) = connection {
                relay::run(relay, log, signal.clone(), root.clone(), initial).await;
            }
        };
        let local = worker::run(&mut book, copy, pin, &signal, root.as_deref());
        tokio::join!(biased; exchange, local);
    })
}

// A missed save must get a repair pass even without more editor events.
// Spread only the timer over the original cycle. A real overflow or a
// requested rescan still notifies everyone immediately.
struct RepairSweep {
    groups: usize,
    turn: usize,
    step: Duration,
}

impl RepairSweep {
    fn new(watching: bool) -> Self {
        let (groups, step) = if watching {
            (30, Duration::from_secs(2))
        } else {
            (20, Duration::from_millis(250))
        };
        Self {
            groups,
            turn: groups,
            step,
        }
    }

    fn advance(&mut self) {
        self.turn = self.turn.checked_sub(1).unwrap_or(self.groups - 1);
    }

    fn due(&self, registration: usize) -> bool {
        registration % self.groups == self.turn
    }
}

pub fn spawn(enrolled: EnrollmentSet, state: &crate::server::AppState, watching: bool) {
    let mut events = state.events.subscribe();
    let registry = Registry::default();
    let state = state.clone();
    #[cfg(target_os = "linux")]
    let state = crate::server::AppState {
        store: state.store.with_editor_page_locks(),
        ..state
    };
    for book in enrolled.books {
        start(book, &state, &registry, false, relay::Priority::Live);
    }
    if let Some(connection) = enrolled.sync {
        let connection = Arc::new(connection);
        if let Some(directory) = enrolled.directory {
            #[cfg(target_os = "linux")]
            let mut directory = directory;
            #[cfg(target_os = "linux")]
            if let Some(peer) = enrolled.peer {
                let stock = peer.attach(&state);
                directory.paired = Some((peer, stock));
            }
            directory.spawn(connection, state, registry.clone());
        } else {
            tokio::spawn(relay::poll(connection, registry.clone()));
        }
    }
    tokio::spawn(async move {
        use crate::watch::Change;
        use tokio::sync::broadcast::error::RecvError;
        // A missed event cannot strand a save, even with a busy editor.
        let mut repairs = RepairSweep::new(watching);
        let mut scan = tokio::time::interval(repairs.step);
        // A delayed tablet task must not replay a burst of missed ticks
        // or skip an unlucky registration on every slow cycle.
        scan.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        scan.tick().await;
        loop {
            let next = tokio::select! {
                event = events.recv() => event,
                _ = scan.tick() => {
                    repairs.advance();
                    for (_, signal) in registry.lock().unwrap().values() {
                        if repairs.due(signal.registration) {
                            signal.received.notify_one();
                        }
                    }
                    continue;
                },
            };
            let clients = registry.lock().unwrap();
            match next {
                Ok(Change::Rescan) | Err(RecvError::Lagged(_)) => {
                    for (_, signal) in clients.values() {
                        signal.received.notify_one();
                    }
                }
                Err(RecvError::Closed) => return,
                Ok(change) => {
                    if let Change::Book(doc) = change {
                        if let Some((_, signal)) = clients.get(&doc) {
                            if !signal.hidden() {
                                signal.received.notify_one();
                                continue;
                            }
                        }
                    }
                    // The directory also records unlisted and private saves.
                    if let Some((_, root)) = clients.get("") {
                        root.received.notify_one();
                    }
                }
            }
        }
    });
}

#[test]
fn periodic_repairs_visit_each_writer_once_without_a_startup_burst() {
    for watching in [true, false] {
        let mut sweep = RepairSweep::new(watching);
        assert_eq!(
            sweep.step * sweep.groups as u32,
            Duration::from_secs(if watching { 60 } else { 5 })
        );
        let mut visits = [0; 270];
        for _ in 0..sweep.groups * 2 {
            sweep.advance();
            let mut count = 0;
            for (registration, visits) in visits.iter_mut().enumerate() {
                if sweep.due(registration) {
                    *visits += 1;
                    count += 1;
                }
            }
            assert!(count <= if watching { 9 } else { 14 });
        }
        assert_eq!(visits, [2; 270]);
    }
}

#[cfg(test)]
fn assert_native_projection(log: &Journal, tip: &str, key: &str, observed: &[&[u8]]) -> Vec<u8> {
    // Native replay retains author reservations, even when a later writer
    // reused the same slot. Compute the exact expected native page directly
    // from the observations before checking what the journal delivered.
    use weft_revisions::ink::{native_apply, native_changes};
    let mut prior = None;
    let mut changes = Vec::new();
    for input in observed {
        let change = native_changes(prior.as_deref(), input).unwrap();
        changes.push(change);
        prior = Some(if changes.len() == 1 {
            input.to_vec()
        } else {
            native_apply(None, &changes).unwrap().page().to_vec()
        });
    }
    let bytes = log.read(tip, key).unwrap().unwrap();
    assert!(
        prior.as_ref().unwrap() == &bytes,
        "native projection differs"
    );
    bytes
}

#[cfg(test)]
fn stock_photo_placement() -> Vec<u8> {
    hex::decode(concat!(
    "72654d61726b61626c65202e6c696e65732066696c652c2076657273696f6e3d36202020202020202020203100000000",
    "000009020c13000000100101010101010101010101010101010101000c13000000100202020202020202020202020202",
    "0202020007000000000101001f010121013100190000000000010a140100000024000000003400000000440000000054",
    "0000000010000000000101011f000b2f000031014c030000001f00011c000000000102021f00012c0a0000001f00002c",
    "0200000000013c050000001f0000210123000000000102021f000b2c110000001f000c2c0900000007014c6179657220",
    "313c050000001f000021011a000000000101041f00012f000d3f00004f000054000000006c04000000022f000b610000",
    "000003030e1c5c000000010c56000000000000de00000040a0000000000000011c320000001f020e2c2a000000280164",
    "653030303030302d303030302d343030302d613030302d3030303030303030303030312e706e672c0a0000001f020e2c",
    "0200000011009b0000000002020f1f000b2f020f3f00004f000054000000006c85000000071c180000001f020e2c1000",
    "0000000000de00000040a0000000000000012f020f3c4100000010000000000000964300000000000000000000484300",
    "0096430000803f0000000000004843000016440000803f0000803f0000000000001644000000000000803f4c19000000",
    "06000000000100000002000000020000000300000000000000",
    )).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{server::AppState, store::Store};

    fn test_state(store: Store) -> AppState {
        AppState {
            store,
            dbus: None,
            events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(),
            model: String::new(),
        }
    }

    #[test]
    fn retired_originals_stay_private_until_a_page_has_history() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let doc = "00000000-1111-2222-3333-444444444444";
        let live = "10000000-1111-2222-3333-444444444444";
        let gone = "20000000-1111-2222-3333-444444444444";
        let main = "01".repeat(16);
        let writer = "02".repeat(16);
        let mut log = Journal::open(temp.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
        let content = serde_json::json!({
            "fileType":"notebook","formatVersion":2,
            "cPages":{"pages":[{"id":live,"idx":{"value":"ba"}},{"id":gone,"deleted":{"value":1}}]}
        });
        log.capture(
            &main,
            [Ok(("content".into(), serde_json::to_vec(&content)?))],
            || Ok(()),
        )?;
        assert_eq!(
            log.retired_originals(&main, &content)?,
            BTreeSet::from([gone.into()])
        );
        let mut mismatch = content.clone();
        mismatch["cPages"]["pages"][1]["id"] = doc.into();
        assert!(log.retired_originals(&main, &mismatch)?.is_empty());

        let ink = format!("{gone}/ink");
        log.attach(&writer, Provenance::Editor, None)?;
        log.capture(&writer, [Ok((ink, b"edit".to_vec()))], || Ok(()))?;
        assert!(log.retired_originals(&main, &content)?.is_empty());
        Ok(())
    }

    #[test]
    fn standalone_inventory_observes_the_restore_asset_limit() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let page = "00000000-1111-2222-3333-444444444444";
        let dir = root.path().join("doc").join(page);
        fs::create_dir_all(&dir)?;
        let photo = File::create(dir.join(format!("{page}.png")))?;
        photo.set_len(MAX_ASSET_BYTES)?;
        let scan = || scan_pages(Files::new(), &Store::new(root.path().into()), "doc");
        assert_eq!(scan()?.len(), 1);
        photo.set_len(MAX_ASSET_BYTES + 1)?;
        assert!(scan().is_err());
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn standalone_records_despite_a_broken_neighbor() -> io::Result<()> {
        let home = tempfile::tempdir()?;
        let root = tempfile::tempdir()?;
        let profile = tempfile::NamedTempFile::new_in(home.path())?;
        let book = |id| Enrollment {
            document: format!("00000000-1111-2222-3333-44444444444{id}"),
            library: format!("{id:032x}"),
            key: "ab".repeat(32),
            from: None,
        };
        let enroll = |encrypted| {
            open(
                profile.path(),
                root.path(),
                profile.as_file(),
                Profile::Books {
                    encrypted,
                    sync: None,
                },
            )
        };
        let bad = home.path().join(format!("history-{}", book(1).library));
        fs::write(&bad, b"unavailable")?;
        assert!(enroll(vec![book(1)]).is_err());
        let enrolled = enroll(vec![book(1), book(2)])?;
        assert_eq!(enrolled.books.len(), 1);
        let log = enrolled.books[0].journal.clone();
        let doc = &book(2).document;
        fs::write(root.path().join(format!("{doc}.metadata")), b"{}")?;
        fs::write(root.path().join(format!("{doc}.content")), b"{}")?;
        spawn(
            enrolled,
            &test_state(Store::new(root.path().canonicalize()?)),
            false,
        );
        tokio::time::timeout(Duration::from_secs(3), async {
            while log.lock().unwrap().ids().len() == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await?;
        let log = log.lock().unwrap();
        let tip = log.head(&book(2).library).unwrap();
        assert_eq!(log.read(&tip, "document")?.unwrap(), doc.as_bytes());
        assert_eq!(fs::read(&bad)?, b"unavailable");
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn enrollment_materializes_only_a_proven_empty_page_before_remote_ink() -> io::Result<()>
    {
        let doc = "00000000-1111-2222-3333-444444444444";
        let page = "00000000-1111-2222-3333-444444444445";
        let key = format!("{page}/ink");
        let main = "01".repeat(16);
        let writer = "02".repeat(16);
        let root = tempfile::tempdir()?;
        let home = tempfile::tempdir()?;
        let state = test_state(Store::new(root.path().canonicalize()?));
        let mut log = Journal::open(home.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
        let blank = weft_revisions::ink::empty_page(page).unwrap();
        let metadata = br#"{"type":"DocumentType","parent":"","visibleName":"Book"}"#;
        let content = serde_json::to_vec(
            &serde_json::json!({"fileType":"notebook","formatVersion":1,"pages":[page]}),
        )?;
        fs::write(root.path().join(format!("{doc}.content")), &content)?;
        fs::write(root.path().join(format!("{doc}.metadata")), metadata)?;
        let ink = include_bytes!("../../../fixtures/ferrari-bridge-real-page.rm");
        log.capture(
            &main,
            [
                Ok(("document".into(), doc.as_bytes().to_vec())),
                Ok(("metadata".into(), metadata.to_vec())),
                Ok(("content".into(), content)),
                Ok((key.clone(), blank.clone())),
            ],
            || Ok(()),
        )?;
        let base = log.head(&main).unwrap();
        log.confirm(&log.inventory())?;
        log.capture(&main, [Ok((key.clone(), ink.to_vec()))], || Ok(()))?;
        let next = log.head(&main).unwrap();
        log.confirm(&log.inventory())?;
        let projected = assert_native_projection(&log, &next, &key, &[&blank, ink]);
        let local = Local {
            state: &state,
            writer: Some(&writer),
            stock: None,
            wake: &tokio::sync::Notify::new(),
            deliver: true,
        };
        let mut book = Notebook {
            document: doc.into(),
            library: main.clone(),
            kind: Some("notebook".into()),
            journal: Arc::new(Mutex::new(log)),
            relay: None,
            stamps: Files::new(),
            indexed: None,
        };
        let path = state.store.page_path(doc, page);
        assert!(book.join(local, &next, false).await.is_err());
        assert!(!path.exists());
        assert!(book.join(local, &base, false).await?);
        assert_eq!(fs::read(&path)?, blank);
        book.update(local).await?;
        assert!(fs::read(path)? == projected);
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stock_may_omit_unused_photos_until_a_live_scene_needs_them() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let history = tempfile::tempdir()?;
        let state = test_state(Store::new(root.path().into()).with_stock_index());
        let doc = "00000000-1111-2222-3333-444444444444";
        let page = "11111111-0000-1111-0000-111111111111";
        let ink = format!("{page}/ink");
        let photo = format!("{page}/de000000-0000-4000-a000-000000000001.png");
        let png = include_bytes!("../../../fixtures/test-photo.png");
        let orphan = format!("{page}/unused.png");
        let blank = weft_revisions::ink::empty_page(page).unwrap();
        let metadata = br#"{"type":"DocumentType","parent":"","visibleName":"Book"}"#;
        let content = format!(r#"{{"fileType":"notebook","pages":["{page}"]}}"#);
        let main = "01".repeat(16);
        let writer = "02".repeat(16);
        let mut log = Journal::open(history.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
        let folder = root.path().join(doc);
        fs::create_dir(&folder)?;
        fs::write(root.path().join(format!("{doc}.metadata")), metadata)?;
        fs::write(root.path().join(format!("{doc}.content")), &content)?;
        let path = state.store.page_path(doc, page);
        fs::write(&path, &blank)?;
        log.capture(
            &main,
            [
                ("document", doc.as_bytes()),
                ("metadata", metadata.as_slice()),
                ("content", content.as_bytes()),
                (&ink, &blank),
                (&photo, png),
                (&orphan, png),
            ]
            .map(|(k, v)| Ok((k.to_owned(), v.to_vec()))),
            || Ok(()),
        )?;
        let pin = log.head(&main).unwrap();
        log.confirm(&log.inventory())?;
        let files = inventory(&state.store, doc)?;
        assert!(unreferenced_photo(&log, &pin, &photo, &files)?);
        assert!(!unreferenced_photo(&log, &pin, &ink, &files)?);
        let local = Local {
            state: &state,
            writer: Some(&writer),
            stock: Some(&|| true),
            wake: &tokio::sync::Notify::new(),
            deliver: true,
        };
        let mut book = Notebook {
            document: doc.into(),
            library: main.clone(),
            kind: Some("notebook".into()),
            journal: Arc::new(Mutex::new(log)),
            relay: None,
            stamps: Files::new(),
            indexed: None,
        };
        assert!(book.join(local, &pin, false).await?);
        assert!(!folder.join(&photo).exists());
        let placement = stock_photo_placement();
        // A stock-side change cannot use the old photo on filename alone.
        fs::write(&path, &placement)?;
        assert!(incomplete(&book.update(local).await.unwrap_err()));
        assert_eq!(fs::read(&path)?, placement);
        assert!(!folder.join(&photo).exists());
        fs::write(&path, &blank)?;
        book.update(local).await?;
        let mut prior = pin;
        let mut scenes = vec![blank.as_slice()];
        for scene in [
            include_bytes!("../../../fixtures/ferrari-bridge-real-page.rm").as_slice(),
            &placement,
        ] {
            {
                let mut log = book.journal.lock().unwrap();
                log.capture(&main, [Ok((ink.clone(), scene.to_vec()))], || Ok(()))?;
                let next = log.head(&main).unwrap();

                let receipt = log.inventory();
                log.confirm(&receipt)?;
                assert!(!unreferenced_photo(
                    &log,
                    &next,
                    &photo,
                    &inventory(&state.store, doc)?
                )?);
                prior = next;
            }
            // The watcher can report a directory rename only after all
            // writes, at the final pre-reload gate. Keep its proof until
            // then, and relinquish it when the install returns.
            let (tx, rx) = std::sync::mpsc::channel();
            let store = state.store.clone();
            let asset = Path::new(doc).join(&photo);
            let observed = move |point: &str| {
                if point == "before-reload" {
                    tx.send([
                        store.published_event(asset.parent().unwrap()),
                        store.published_event(&asset),
                    ])
                    .unwrap();
                }
            };
            assert!(
                delivery::EDIT_DURING_INSTALL
                    .scope(Box::new(observed), book.update(local))
                    .await?
            );
            if scene == placement {
                assert_eq!(rx.try_recv().unwrap(), [true, true]);
                assert!(!state.store.published_event(&Path::new(doc).join(page)));
            }
            scenes.push(scene);
            let projected =
                assert_native_projection(&book.journal.lock().unwrap(), &prior, &ink, &scenes);
            assert!(fs::read(&path)? == projected);
            assert_eq!(folder.join(&photo).exists(), scene == placement);
            assert!(!folder.join(&orphan).exists());
        }
        {
            let log = book.journal.lock().unwrap();
            assert_eq!(fs::read(folder.join(&photo))?, png);
            assert_eq!(log.read(&prior, &orphan)?.unwrap(), png);
            let files = inventory(&state.store, doc)?;
            assert!(unreferenced_photo(&log, &prior, &orphan, &files)?);
            fs::remove_file(folder.join(&photo))?;
            let missing = inventory(&state.store, doc)?;
            assert!(!unreferenced_photo(&log, &prior, &photo, &missing)?);
            assert!(!unreferenced_photo(&log, &prior, &orphan, &missing)?);
        }
        // An incomplete later download is not accepted as another omission.
        assert!(incomplete(&book.update(local).await.unwrap_err()));
        fs::write(folder.join(&photo), png)?;
        book.update(local).await?;
        assert!(!folder.join(&orphan).exists());
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stock_restore_reconciles_absent_photos_after_restart() -> io::Result<()> {
        let doc = "00000000-1111-2222-3333-444444444444";
        let page = "11111111-0000-1111-0000-111111111111";
        let ink = format!("{page}/ink");
        let photo = format!("{page}/de000000-0000-4000-a000-000000000001.png");
        let png = include_bytes!("../../../fixtures/test-photo.png");
        let metadata = br#"{"type":"DocumentType","parent":"","visibleName":"Book"}"#;
        let content = format!(r#"{{"fileType":"notebook","pages":["{page}"]}}"#);
        let main = "01".repeat(16);
        let writer = "02".repeat(16);
        let placement = stock_photo_placement();
        // Start with this page's own migration and author table. The
        // registration and placement are its two final native records.
        let mut rest = &placement[weft_revisions::codec::HEADER.len()..];
        let mut versions = Vec::new();
        while !rest.is_empty() {
            versions.push(&placement[..placement.len() - rest.len()]);
            weft_revisions::codec::read_frame(&mut rest).unwrap();
        }
        let blank = versions.pop().unwrap().to_owned();
        let mut named = blank.clone();
        let label = named.windows(7).position(|s| s == b"Layer 1").unwrap();
        named[label + 6] = b'2';
        let (renamed, _) = weft_revisions::ink::native_restore(&blank, &named, [4; 16], 0).unwrap();
        let old = renamed.as_slice();
        let red = hex::decode("89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc0000003010100c9fe92ef0000000049454e44ae426082").unwrap();
        // History can contain different bytes under the same filename
        // even when neither the current nor restored ink uses that image.
        for (first, replacement, restart) in [
            (blank.as_slice(), false, false),
            (old, false, false),
            (old, false, true),
            (old, true, false),
            (old, true, true),
            (&placement, true, false),
            (&placement, true, true),
        ] {
            let root = tempfile::tempdir()?;
            let history = tempfile::tempdir()?;
            let state = test_state(Store::new(root.path().into()).with_stock_index());
            let open = || Journal::open(history.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
            let mut log = open()?;
            fs::create_dir(root.path().join(doc))?;
            fs::write(root.path().join(format!("{doc}.metadata")), metadata)?;
            fs::write(root.path().join(format!("{doc}.content")), &content)?;
            let path = state.store.page_path(doc, page);
            fs::write(&path, &blank)?;
            let confirm = |log: &mut Journal| -> io::Result<_> {
                let next = log.ids().last().unwrap().clone();
                log.confirm(&log.inventory())?;
                Ok(next)
            };
            log.capture(
                &main,
                [
                    ("document", doc.as_bytes()),
                    ("metadata", metadata.as_slice()),
                    ("content", content.as_bytes()),
                    (&ink, first),
                ]
                .map(|(k, v)| Ok((k.into(), v.to_vec())))
                .into_iter()
                .chain(replacement.then(|| Ok((photo.clone(), red.clone())))),
                || Ok(()),
            )?;
            let base = confirm(&mut log)?;
            log.capture(
                &main,
                [
                    Ok((ink.clone(), stock_photo_placement())),
                    Ok((photo.clone(), png.to_vec())),
                ],
                || Ok(()),
            )?;
            let placed = confirm(&mut log)?;
            // A file merely missing the placement is not an erase. Remove
            // it explicitly before stock omits the now-unreferenced image.
            let visible = log.read(&placed, &ink)?.unwrap();
            let (erased, _) = weft_revisions::ink::native_restore(&visible, &blank, [5; 16], 0)
                .expect("erase the placement");
            log.capture(&main, [Ok((ink.clone(), erased))], || Ok(()))?;
            let pin = confirm(&mut log)?;
            let captured = log.read(&pin, &ink)?.unwrap();
            assert!(weft_revisions::ink::images(&captured).unwrap().is_empty());
            fs::write(&path, captured)?;
            let local = Local {
                state: &state,
                writer: Some(&writer),
                stock: Some(&|| true),
                wake: &tokio::sync::Notify::new(),
                deliver: true,
            };
            let mut book = Notebook {
                document: doc.into(),
                library: main.clone(),
                kind: Some("notebook".into()),
                journal: Arc::new(Mutex::new(log)),
                relay: None,
                stamps: Files::new(),
                indexed: None,
            };
            assert!(book
                .join(local, &pin, false)
                .await
                .expect("join after erase"));
            let restored = {
                let mut log = book.journal.lock().unwrap();
                let restore = log
                    .log()
                    .restore(&base, page, |id| {
                        log.object(id).map_err(|_| "Missing test resource")
                    })
                    .map_err(io::Error::other)?;
                if !restore.is_empty() {
                    log.publish("restore", restore)?;
                }
                let receipt = log.inventory();
                log.confirm(&receipt)?;
                let restored = log.read(&receipt.tag, &ink)?.unwrap();
                assert_eq!(
                    weft_revisions::ink::images(&restored).unwrap(),
                    weft_revisions::ink::images(first).unwrap()
                );
                if restart {
                    let delivery = log.delivery(&writer, false)?.unwrap();
                    log.stage_delivery(&delivery)?;
                    if first != placement {
                        fs::write(&path, &restored)?;
                    }
                }
                restored
            };
            if restart {
                drop(book.journal);
                book.journal = Arc::new(Mutex::new(open()?));
                book.stamps.clear();
            }
            book.update(local).await.expect("apply restored page");
            assert!(!book.update(local).await.expect("check installed page"));
            assert!(fs::read(&path)? == restored);
            let file = root.path().join(doc).join(&photo);
            if first == placement {
                assert_eq!(fs::read(file)?, red);
            } else {
                assert!(!file.exists());
            }
            let log = book.journal.lock().unwrap();
            assert!(log.delivery(&writer, true)?.is_none());
            assert!(log.delivery(&writer, false)?.is_none());
            assert_eq!(log.read(&placed, &photo)?.unwrap(), png);
        }
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stopped_copy_resumes_its_receipt_before_capturing_stock() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let history = tempfile::tempdir()?;
        let state = test_state(Store::new(root.path().into()).with_stock_index());
        let doc = "00000000-1111-2222-3333-444444444444";
        let page = "11111111-0000-1111-0000-111111111111";
        let key = format!("{page}/ink");
        let original = include_bytes!("../../../fixtures/ferrari-bridge-real-page.rm");
        let edit = include_bytes!("../../../fixtures/ferrari-text-sizes-numbered.rm");
        let main = "01".repeat(16);
        let writer = "02".repeat(16);
        let open = || Journal::open(history.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
        let mut log = open()?;
        let confirm = |log: &mut Journal| -> io::Result<_> {
            let id = log.head(&main).unwrap();
            log.confirm(&log.inventory())?;
            Ok(id)
        };
        log.capture(
            &main,
            [
                ("document", doc.as_bytes().to_vec()),
                (
                    "metadata",
                    br#"{"type":"DocumentType","parent":"","visibleName":"test"}"#.to_vec(),
                ),
                (
                    "content",
                    format!(r#"{{"fileType":"notebook","pages":["{page}"]}}"#).into_bytes(),
                ),
                (&key, original.to_vec()),
                (&format!("page-{page}/name"), b"Session".to_vec()),
            ]
            .map(|(k, v)| Ok((k.to_owned(), v))),
            || Ok(()),
        )?;
        let pin = confirm(&mut log)?;
        log.capture(&main, [Ok(("api/text".into(), vec![0]))], || Ok(()))?;
        let mut book = Notebook {
            document: doc.into(),
            library: main.clone(),
            kind: Some("notebook".into()),
            journal: Arc::new(Mutex::new(log)),
            relay: None,
            stamps: Files::new(),
            indexed: None,
        };
        let capture = Local {
            state: &state,
            writer: Some(&writer),
            stock: Some(&|| true),
            wake: &tokio::sync::Notify::new(),
            deliver: false,
        };
        let install = Local {
            deliver: true,
            ..capture
        };
        let page = state.store.page_path(doc, page);
        let tree = root.path().join(".tree");
        fs::write(&tree, b"stock")?;
        assert!(matches!(book.join_state(install, &pin, false).await?, Join::AwaitingReceipt));
        assert!(!page.exists());
        assert!(book.journal.lock().unwrap().head(&writer).is_none());
        confirm(&mut book.journal.lock().unwrap())?;
        assert!(!book.join(capture, &pin, false).await?);
        assert!(!page.exists());
        assert!(book.join(install, &pin, false).await?);

        // An existing copy can change again before its first poll.
        let other = "03".repeat(16);
        let imported = Local {
            writer: Some(&other),
            ..capture
        };
        fs::write(&page, edit)?;
        book.stamps.clear();
        assert!(book.join(imported, &pin, false).await?);
        drop(book.journal);
        fs::write(&page, original)?;
        let mut log = open()?;
        log.confirm(&log.inventory())?;
        let first = log.head(&other).unwrap();
        assert_eq!(log.read(&first, &key)?.unwrap(), edit);
        book.journal = Arc::new(Mutex::new(log));
        book.stamps.clear();
        book.update(imported).await?;
        {
            let log = book.journal.lock().unwrap();
            assert_eq!(
                log.read(&log.head(&other).unwrap(), &key)?.unwrap(),
                original
            );
        }
        book.stamps.clear();
        {
            let mut log = book.journal.lock().unwrap();
            log.capture(
                &main,
                [
                    Ok((key.clone(), edit.to_vec())),
                    Ok(("pagedata".into(), b"Blank\n".to_vec())),
                ],
                || Ok(()),
            )?;
        }
        assert!(book.update(install).await.is_err());
        assert_eq!(fs::read(&page)?, original);
        confirm(&mut book.journal.lock().unwrap())?;
        book.update(capture).await?;
        assert_eq!(fs::read(&page)?, original);
        let pending = {
            let mut log = book.journal.lock().unwrap();
            let next = log.delivery(&writer, false)?.unwrap();
            log.stage_delivery(&next)?;
            fs::write(&page, log.read(&next.source, &key)?.unwrap())?;
            next
        };
        drop(book.journal);
        book.journal = Arc::new(Mutex::new(open()?));
        book.stamps.clear();
        let revoked = Local {
            stock: Some(&|| false),
            ..install
        };
        assert!(book.update(revoked).await.is_err());
        book.update(capture).await?;
        {
            let log = book.journal.lock().unwrap();
            let id = log.head(&writer).unwrap();
            assert!(log.observed(&writer, &id));
            assert_eq!(id, pending.source);
            assert!(log.delivery(&writer, true)?.is_none());
            assert_eq!(
                fs::read(root.path().join(format!("{doc}.pagedata")))?,
                b"Blank\n"
            );
        }
        fs::write(&page, original)?;
        fs::write(
            root.path().join(format!("{doc}.metadata")),
            br#"{"type":"DocumentType","parent":"","visibleName":"Renamed"}"#,
        )?;
        assert!(book.update(revoked).await.is_err());
        book.update(capture).await?;
        let log = book.journal.lock().unwrap();
        let id = log.head(&writer).unwrap();
        assert!(log.unpublished(&writer));
        assert_eq!(log.read(&id, &key)?.unwrap(), original);
        assert_eq!(fs::read(&tree)?, b"stock");
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn interrupted_delivery_preserves_independent_edits() -> io::Result<()> {
        let doc = "00000000-1111-2222-3333-444444444444";
        let page = "00000000-1111-2222-3333-444444444445";
        let main = "01".repeat(16);
        let writer = "02".repeat(16);
        let metadata = |title: &str| {
            format!(r#"{{"type":"DocumentType","parent":"","visibleName":"{title}"}}"#).into_bytes()
        };
        let content = |cover: i32| {
            format!(r#"{{"fileType":"pdf","pages":["{page}"],"coverPageNumber":{cover}}}"#)
                .into_bytes()
        };
        let ink = include_bytes!("../../../fixtures/ferrari-bridge-real-page.rm");
        let annotation = format!("{page}/ink");
        let second = "00000000-1111-2222-3333-444444444446";
        let spec = serde_json::json!({"name":"A","parent":"","createdTime":1,"pdfPages":2,
            "pages":[{"id":page,"fileIndex":0},{"id":second,"fileIndex":1}]});
        let native = weft_revisions::catalogue::new_catalogue(&serde_json::to_vec(&spec)?).unwrap();
        let (_, mut view): (serde_json::Value, serde_json::Value) =
            serde_json::from_slice(&native)?;
        let first = serde_json::to_vec(&view)?;
        view["cPages"]["lastOpened"] = serde_json::json!({"timestamp":"1:9","value":second});
        let turned = serde_json::to_vec(&view)?;
        for (key, successor) in [
            ("metadata", false),
            ("content", false),
            ("metadata", true),
            (&annotation, false),
        ] {
            let (prior, after) = if key == annotation {
                (first.clone(), turned.clone())
            } else {
                (content(-1), content(0))
            };
            let root = tempfile::tempdir()?;
            let home = tempfile::tempdir()?;
            let state = test_state(Store::new(root.path().canonicalize()?));
            let open = || Journal::open(home.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
            let mut log = open()?;
            let path = |k: &str| root.path().join(format!("{doc}.{k}"));
            fs::write(path("metadata"), metadata("A"))?;
            fs::write(path("content"), prior)?;
            fs::write(path("pdf"), b"%PDF-1.7\n%%EOF")?;
            let files = inventory(&state.store, doc)?;
            log.capture(
                &main,
                std::iter::once(Ok(("document".into(), doc.as_bytes().to_vec())))
                    .chain(changed_files(root.path(), &files, &Files::new())),
                || Ok(()),
            )?;
            let base = log.head(&main).unwrap();
            log.confirm(&log.inventory())?;
            log.attach(&writer, Provenance::Editor, Some(&base))?;
            let before = log.head(&writer).unwrap();
            let file = if key == annotation {
                ink.to_vec()
            } else if key == "metadata" {
                metadata("B")
            } else {
                content(0)
            };
            log.capture(&main, [Ok((key.into(), file))], || Ok(()))?;
            log.confirm(&log.inventory())?;
            let receipt = log.delivery(&writer, false)?.unwrap();
            log.stage_delivery(&receipt)?;
            drop(log);

            // Both files advanced before the companion could acknowledge one.
            let latest = metadata(if key == annotation {
                "A"
            } else if successor {
                "C"
            } else {
                "B"
            });
            fs::write(path("metadata"), &latest)?;
            fs::write(path("content"), &after)?;
            let local = Local {
                state: &state,
                writer: Some(&writer),
                stock: None,
                wake: &tokio::sync::Notify::new(),
                deliver: true,
            };
            let mut book = Notebook {
                document: doc.into(),
                library: main.clone(),
                kind: Some("pdf".into()),
                journal: Arc::new(Mutex::new(open()?)),
                relay: None,
                stamps: Files::new(),
                indexed: None,
            };
            if key == annotation {
                // A page turn cannot authorize installing missing ink, or
                // acknowledging it on a different background.
                let path_ink = state.store.page_path(doc, page);
                assert!(book.update(local).await.is_err());
                assert!(!path_ink.exists());
                fs::create_dir_all(path_ink.parent().unwrap())?;
                fs::write(&path_ink, ink)?;
                fs::write(path("pdf"), b"%PDF-1.7\nother\n%%EOF")?;
                assert!(book.update(local).await.is_err());
                assert!(book
                    .journal
                    .lock()
                    .unwrap()
                    .delivery(&writer, true)?
                    .is_some());
                fs::write(path("pdf"), b"%PDF-1.7\n%%EOF")?;
            }
            let result = book.update(local).await;
            assert_eq!(fs::read(path("metadata"))?, latest);
            assert_eq!(fs::read(path("content"))?, after);
            drop(book);
            let log = open()?;
            let tip = log.head(&writer).unwrap();
            if successor {
                assert!(result.is_err() && tip == before);
                assert!(log.delivery(&writer, true)?.is_some());
            } else {
                result?;
                assert!(log.delivery(&writer, true)?.is_none());
                assert!(log.matches_entry(&tip, "content", &after));
                if key == annotation {
                    assert!(log.matches_entry(&tip, key, ink));
                }
                assert!(log.matches_entry(&tip, "metadata", &latest));
                assert!(log.unpublished(&writer));
                let latest_save = log.latest_save("metadata").unwrap();
                assert!(log.matches_entry(&latest_save, "metadata", &latest));
            }
        }
        Ok(())
    }
}
