//! The directory is a small encrypted journal. Each book runs the same
//! capture and exchange loop as a tablet paired to just that book.
mod discover;
mod folders;
#[cfg(any(test, target_os = "linux"))]
mod mirror;
mod status;
mod templates;
mod upgrade;
mod window;
use super::*;
use crate::server::AppState;
use crate::timing::history::{Attempt, Operation, Stage};
use weft_revisions::directory::{decode, Book, Entry, Listing};
use weft_revisions::relay::{Registration, StagedBook};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Key {
    library: String,
    key: String,
    from: String,
    #[serde(default, deserialize_with = "weft_revisions::present_pins")]
    pins: Option<weft_revisions::Pins>,
}

// Waiting for a first install or delivery is visible in progress, but
// isn't a local change that should recall a Free file or pause sync.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StockState {
    Clear,
    #[cfg(any(test, target_os = "linux"))]
    Waiting,
    #[cfg(any(test, target_os = "linux"))]
    Unresolved,
}

struct OpenBook {
    task: Option<tokio::task::JoinHandle<()>>,
    key: Book,
    journal: Arc<Mutex<Journal>>,
    indexed: Arc<Mutex<Option<String>>>,
    checked: Option<(String, String)>,
    waiting: Option<String>,
    last_open: Option<(String, u64)>,
    stock_state: StockState,
    stock_reader_update: bool,
    #[cfg(any(test, target_os = "linux"))]
    stock: Files,
    #[cfg(any(test, target_os = "linux"))]
    stock_failure: Option<worker::Failure>,
}

impl OpenBook {
    fn new(key: &Book, journal: &Arc<Mutex<Journal>>) -> Self {
        Self {
            task: None,
            key: key.clone(),
            journal: journal.clone(),
            indexed: Arc::default(),
            checked: None,
            waiting: None,
            last_open: None,
            stock_state: StockState::Clear,
            stock_reader_update: false,
            #[cfg(any(test, target_os = "linux"))]
            stock: Files::new(),
            #[cfg(any(test, target_os = "linux"))]
            stock_failure: None,
        }
    }

    fn refresh(&mut self, entry: &mut Entry, folders: &BTreeSet<String>) -> io::Result<bool> {
        let log = self
            .journal
            .try_lock()
            .map_err(|_| io::ErrorKind::WouldBlock)?;
        let h = &*log;
        let Some(tip) = h.head(&self.key.library) else {
            return Ok(false);
        };
        let pin = entry.indexed.as_ref().unwrap_or(&self.key.revision);
        if h.live_range(&self.key.library, &tip, pin)
            || !h.live_range(&self.key.library, &self.key.revision, pin)
            || !h.is_confirmed(&tip)
        {
            return Ok(false);
        }
        let mut from = pin.clone();
        if let Some((indexed, checked)) = &self.checked {
            if indexed == pin && !self.waiting.as_ref().is_some_and(|p| folders.contains(p)) {
                if checked == &tip {
                    return Ok(false);
                }
                if self.waiting.is_none() && h.contains(checked) {
                    from.clone_from(checked);
                }
            }
        }
        self.checked = None;
        self.waiting = None;
        if let Some((indexed, listing)) =
            h.log().directory_update(&from).map_err(io::Error::other)?
        {
            // An individual save can lack a concurrent rename or a newer
            // open. Only the confirmed, merged head can update the directory.
            let bytes = log.read(&tip, "metadata")?.unwrap_or_default();
            let mut meta: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or_default();
            let mut prior: serde_json::Value = serde_json::from_str(&entry.metadata)?;
            let opened = window::opened(&meta);
            let shown = window::opened(&prior);
            if let (Some(parent), Some(next)) = (
                weft_revisions::catalogue::document_parent(&meta),
                Listing::read(&meta),
            ) {
                let changed = listing && Some(next) != Listing::read(&prior);
                // An offline open can be later in merge order without
                // observing the current name, parent or pin. Its clock is
                // valid, but it cannot replace that listing's revision.
                let advances = indexed != pin && h.live_range(&self.key.library, pin, indexed);
                if !folders.contains(parent) {
                    self.waiting = Some(parent.to_owned());
                } else if opened > shown || changed || listing && advances {
                    if changed {
                        if shown > opened {
                            meta["lastOpened"] = prior["lastOpened"].take();
                        }
                        entry.metadata = serde_json::to_string(&meta)?;
                    } else if opened > shown {
                        // Preserve directory-only fields and the tablet's
                        // spelling of the clock. Page turns do not count.
                        prior["lastOpened"] = meta["lastOpened"].take();
                        entry.metadata = serde_json::to_string(&prior)?;
                    }
                    if changed || advances {
                        entry.indexed = Some(indexed.to_owned());
                    }
                    return Ok(true);
                }
            }
        }
        self.checked = Some((pin.clone(), tip));
        Ok(false)
    }
}

// A slow replay must not hold up the directory, consume pen-scan
// permits or create a task and a file descriptor for every queued book.
struct Openings<T> {
    slots: Arc<tokio::sync::Semaphore>,
    completed: Arc<tokio::sync::Notify>,
    deadline: tokio::time::Instant,
    resuming: bool,
    #[cfg(any(test, target_os = "linux"))]
    stock_batch: Option<StockBatch>,
    active: Option<Activity>,
    seen: Option<std::time::Instant>,
    listing: Option<(String, BTreeSet<String>)>,
    protected: Option<String>,
    fresh: BTreeSet<String>,
    requested: BTreeSet<String>,
    waiting: std::collections::VecDeque<String>,
    jobs: BTreeMap<String, Option<Opening<T>>>,
}

// A scheduling deadline only. Neither a previous success nor a retry
// deadline grants permission to read or release the private stock copy.
#[cfg(any(test, target_os = "linux"))]
struct StockBatch {
    head: String,
    until: tokio::time::Instant,
    deferred: bool,
}

struct Activity {
    document: String,
    key: String,
    until: std::time::Instant,
}

// enroll() reopens a registered book by document ID, including after a
// lost registration response. An unpublished or competing source must
// first be opened by scan() under its own immutable library ID.
fn replay_key<'a>(doc: &'a str, listed: Option<&str>, pending: Option<&'a str>) -> Option<&'a str> {
    pending
        .filter(|id| Some(*id) != listed)
        .or(listed.map(|_| doc))
}

enum Replay<T> {
    Ready(T),
    Running(tokio::task::JoinHandle<(tokio::sync::OwnedSemaphorePermit, T)>),
}

struct Opening<T> {
    registration: Option<(Book, bool)>,
    ready: tokio::sync::oneshot::Receiver<io::Result<(tokio::sync::OwnedSemaphorePermit, T)>>,
}

impl<T: Send + 'static> Openings<T> {
    fn new() -> Self {
        Self {
            slots: Arc::new(tokio::sync::Semaphore::new(2)),
            completed: Arc::default(),
            deadline: tokio::time::Instant::now(),
            resuming: false,
            #[cfg(any(test, target_os = "linux"))]
            stock_batch: None,
            active: None,
            seen: None,
            listing: None,
            protected: None,
            fresh: BTreeSet::new(),
            requested: BTreeSet::new(),
            waiting: Default::default(),
            jobs: BTreeMap::new(),
        }
    }

    // A browser-created book has no local pen event. Give one new
    // registration a turn ahead of a cold backlog, then let the oldest
    // waiter start before another arrival can pass it. The initial listing,
    // renames, key updates and retries never earn this promotion.
    fn listed(&mut self, head: &str, entries: &[Entry]) {
        if self.listing.as_ref().is_some_and(|(old, _)| old == head) {
            return;
        }
        let ids: BTreeSet<_> = entries
            .iter()
            .filter(|e| e.book.is_some())
            .map(|e| e.document.clone())
            .collect();
        // The journal queue can drain before a transfer starts. Track
        // every arrival across intervening heads, including when an
        // earlier sibling is hidden. Only enroll() can consume its turn.
        self.fresh.retain(|doc| ids.contains(doc));
        let Some((_, previous)) = self.listing.replace((head.to_owned(), ids)) else {
            return;
        };
        let mut promote = None;
        for entry in entries {
            if entry.book.is_some()
                && !previous.contains(&entry.document)
                && !self.jobs.contains_key(&entry.document)
            {
                self.fresh.insert(entry.document.clone());
                promote.get_or_insert(entry);
            }
        }
        let Some(entry) = promote else { return };
        let Some(first) = self.waiting.front() else {
            return;
        };
        if self
            .protected
            .as_ref()
            .is_some_and(|doc| self.waiting.contains(doc))
        {
            return;
        }
        // Reserve a queue position only. follow still checks eligibility,
        // begin promotes the active editor first, and finish drops unclaimed slots.
        self.protected = Some(first.clone());
        self.waiting.push_front(entry.document.clone());
        self.jobs.insert(entry.document.clone(), None);
    }

    fn priority(&mut self, doc: &str) -> relay::Priority {
        if self.fresh.remove(doc) {
            return relay::Priority::Live;
        }
        if self.active.as_ref().is_some_and(|a| a.document == doc) {
            return relay::Priority::Live;
        }
        relay::Priority::Backfill
    }

    fn begin(&mut self, active: Option<Activity>) {
        // A slow replay may outlast the quiet window. Promote the next
        // request once even then, without giving stale retries priority.
        self.active = active.filter(|hint| {
            self.seen.replace(hint.until) != Some(hint.until)
                || hint.until > std::time::Instant::now()
        });
        if let Some(hint) = &self.active {
            if let Some(i) = self.waiting.iter().position(|key| key == &hint.key) {
                self.waiting.remove(i);
                self.waiting.push_front(hint.key.clone());
            }
        }
        self.requested.clear();
        self.deadline = tokio::time::Instant::now() + Duration::from_millis(20);
    }

    // During an editor write burst let one unrelated replay progress.
    // The other permit stays available to the active book. Already
    // running work always finishes and keeps its permit until consumed.
    fn reserved_until(&self) -> Option<std::time::Instant> {
        let hint = self.active.as_ref()?;
        (self.slots.available_permits() == 1
            && self.waiting.front()? != &hint.key
            && !self.jobs.get(&hint.key).is_some_and(Option::is_some))
        .then_some(hint.until)
    }

    #[cfg(any(test, target_os = "linux"))]
    fn defer_stock(&mut self, head: &str, changed: bool, now: tokio::time::Instant) -> bool {
        let Some(batch) = &mut self.stock_batch else {
            return false;
        };
        batch.deferred = self.resuming
            && !self.jobs.is_empty()
            && !changed
            && head == batch.head
            && now < batch.until;
        batch.deferred
    }

    #[cfg(any(test, target_os = "linux"))]
    fn stock_attempted(&mut self, head: &str, now: tokio::time::Instant) {
        self.stock_batch = Some(StockBatch {
            head: head.to_owned(),
            until: now + Duration::from_secs(2),
            deferred: false,
        });
    }

    async fn ready(&mut self, latest: impl Fn() -> Option<(String, std::time::Instant)>) {
        // A slow last journal must not strand an earlier deferred pass,
        // including while an unrelated relay pull is outstanding.
        #[cfg(any(test, target_os = "linux"))]
        if let Some(until) = self
            .stock_batch
            .as_ref()
            .filter(|b| b.deferred)
            .map(|b| b.until)
        {
            if tokio::time::timeout_at(until, self.reader_ready(latest))
                .await
                .is_err()
            {
                // Consume the wake even if the next pass fails before it
                // reaches stock. A failed pull must retain its own backoff.
                self.stock_batch.as_mut().unwrap().deferred = false;
            }
            return;
        }
        self.reader_ready(latest).await
    }

    async fn reader_ready(&mut self, latest: impl Fn() -> Option<(String, std::time::Instant)>) {
        while let Some(until) = self.reserved_until() {
            // Avoid a fresh directory pass while the same editor is
            // still writing. Any reader completion wakes us immediately.
            if tokio::time::timeout_at(until.into(), self.completed.notified())
                .await
                .is_ok()
            {
                return;
            }
            let Some(mut hint) = self.active.take() else {
                return;
            };
            let Some((doc, end)) = latest() else { return };
            if doc != hint.document || end <= std::time::Instant::now() {
                return;
            }
            hint.until = end;
            self.active = Some(hint);
        }
        self.completed.notified().await;
    }

    fn finish(&mut self) {
        // Discard hidden or ineligible results. Already running jobs keep
        // their permits until the read ends, even when nobody is listening.
        self.jobs.retain(|doc, _| self.requested.contains(doc));
        self.waiting.retain(|doc| self.requested.contains(doc));
        if !self.waiting.is_empty()
            && self.slots.available_permits() != 0
            && self.reserved_until().is_none()
        {
            self.completed.notify_one();
        }
    }

    fn requested_now(&self, doc: &str) -> bool {
        !self.resuming || self.jobs.contains_key(doc)
    }

    fn request(
        &mut self,
        doc: &str,
        registration: Option<(&Book, bool)>,
        read: impl FnOnce() -> T + Send + 'static,
    ) -> io::Result<Replay<T>> {
        // An internal completion drains only this pass's queue. A replay
        // that succeeds but cannot yet pass admission (e.g. held pins)
        // must not keep re-enqueuing itself on other books' completions.
        if !self.requested_now(doc) {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        self.requested.insert(doc.to_owned());
        if let Some(Some(job)) = self.jobs.get_mut(doc) {
            if job.registration.as_ref().map(|(book, from)| (book, *from)) == registration {
                use tokio::sync::oneshot::error::TryRecvError;
                let ready = job.ready.try_recv();
                if matches!(ready, Err(TryRecvError::Empty)) {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
                self.jobs.remove(doc);
                return ready
                    .map_err(io::Error::other)?
                    .map(|(_, value)| Replay::Ready(value));
            }
            self.jobs.remove(doc);
        }
        // Retrying a held or failed book must not jump ahead of a later
        // book still waiting for its first chance to read.
        if !self.jobs.contains_key(doc) {
            if self.active.as_ref().is_some_and(|hint| hint.key == doc) {
                self.waiting.push_front(doc.to_owned());
            } else {
                self.waiting.push_back(doc.to_owned());
            }
            self.jobs.insert(doc.to_owned(), None);
        }
        if self.waiting.front().map(String::as_str) != Some(doc)
            || self
                .reserved_until()
                .is_some_and(|until| until > std::time::Instant::now())
        {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let slot = self
            .slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| io::ErrorKind::WouldBlock)?;
        self.waiting.pop_front();
        Ok(Replay::Running(tokio::task::spawn_blocking(move || {
            (slot, read())
        })))
    }

    async fn read(
        &mut self,
        doc: &str,
        book: &Book,
        registered: bool,
        read: impl FnOnce() -> T + Send + 'static,
    ) -> io::Result<T> {
        let registration = Some((book, registered));
        let mut work = match self.request(doc, registration, read)? {
            Replay::Ready(value) => return Ok(value),
            Replay::Running(work) => work,
        };
        // One allowance for the whole directory pass, never per book.
        if tokio::time::Instant::now() < self.deadline {
            if let Ok(result) = tokio::time::timeout_at(self.deadline, &mut work).await {
                self.jobs.remove(doc);
                return result.map(|(_, value)| value).map_err(io::Error::other);
            }
        }
        self.track(doc, registration, work)
    }

    // Pending enrollments have immutable scope IDs (32 hex digits),
    // distinct from the document UUIDs used for registered books.
    fn pending(&mut self, scope: &str, read: impl FnOnce() -> T + Send + 'static) -> io::Result<T> {
        match self.request(scope, None, read)? {
            Replay::Ready(value) => Ok(value),
            Replay::Running(work) => self.track(scope, None, work),
        }
    }

    fn track(
        &mut self,
        doc: &str,
        registration: Option<(&Book, bool)>,
        work: tokio::task::JoinHandle<(tokio::sync::OwnedSemaphorePermit, T)>,
    ) -> io::Result<T> {
        let (send, ready) = tokio::sync::oneshot::channel();
        self.jobs.insert(
            doc.to_owned(),
            Some(Opening {
                registration: registration.map(|(book, from)| (book.clone(), from)),
                ready,
            }),
        );
        let completed = self.completed.clone();
        tokio::spawn(async move {
            let _ = send.send(work.await.map_err(io::Error::other));
            completed.notify_one();
        });
        Err(io::ErrorKind::WouldBlock.into())
    }
}

type JournalStamp = (FileStamp, Option<FileStamp>, Option<FileStamp>);
type OpenRetry = (io::ErrorKind, &'static str, Duration);

struct Parsed {
    enrollment: Enrollment,
    result: io::Result<(Journal, Option<relay::Relay>)>,
    failed: Option<FailedOpen>,
    prior: Option<OpenRetry>,
}

impl Parsed {
    fn replay(
        enrollment: Enrollment,
        root: &Path,
        home: &File,
        sync: Option<&relay::Connection>,
        book: Option<&Book>,
        prior: Option<OpenRetry>,
    ) -> Self {
        let result = enrollment.journal(root, Home::Library(home), sync);
        let failed = result
            .as_ref()
            .err()
            .and_then(|error| FailedOpen::new(book, &root.join(&enrollment.library), error, prior));
        Self {
            enrollment,
            result,
            failed,
            prior,
        }
    }
}

// A failure before a worker exists cannot use worker::Failure. In
// particular, replay of a rejected legacy journal can take seconds.
// Independent books, including their uploads, must still make progress.
struct FailedOpen {
    book: Option<Book>,
    stamp: JournalStamp,
    retry: std::time::Instant,
    kind: io::ErrorKind,
    reason: &'static str,
    delay: Duration,
}

impl FailedOpen {
    // Atomic replacements change the directory stamp. The state or log
    // can also be repaired in place. Never walk loose objects or pages.
    fn stamp(path: &Path) -> Option<JournalStamp> {
        let meta = path.symlink_metadata().ok()?;
        if !meta.is_dir() {
            return None;
        }
        let file = |name: &str| match path.join(name).symlink_metadata() {
            Ok(m) if m.is_file() => Some(Some(FileStamp::from_metadata(&m)?)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Some(None),
            _ => None,
        };
        Some((
            FileStamp::from_metadata(&meta)?,
            file("journal.v3")?,
            file("saves.v3")?,
        ))
    }

    fn new(
        book: Option<&Book>,
        path: &Path,
        error: &io::Error,
        prior: Option<OpenRetry>,
    ) -> Option<Self> {
        let kind = error.kind();
        if !matches!(
            kind,
            io::ErrorKind::Other | io::ErrorKind::InvalidData | io::ErrorKind::FileTooLarge
        ) {
            return None;
        }
        let reason = pending_reason(error);
        // A deterministic decode failure can consume minutes of CPU even
        // when the relay and the editor are idle. Match the capture worker.
        let delay = if kind == io::ErrorKind::Other && reason.is_empty() {
            Duration::from_secs(30)
        } else {
            prior
                .filter(|&(k, r, _)| (k, r) == (kind, reason))
                .map_or(Duration::from_secs(120), |(_, _, d)| {
                    (d * 2).min(Duration::from_secs(600))
                })
        };
        Some(Self {
            book: book.cloned(),
            // A failed v2 conversion can replace its own v3 state. Record
            // the resulting stamp after it releases the journal.
            stamp: Self::stamp(path)?,
            retry: std::time::Instant::now() + delay,
            kind,
            reason,
            delay,
        })
    }

    fn prior(
        failure: Option<&Self>,
        book: Option<&Book>,
        path: &Path,
    ) -> io::Result<Option<OpenRetry>> {
        let Some(f) = failure
            .filter(|f| f.book.as_ref() == book && Self::stamp(path).as_ref() == Some(&f.stamp))
        else {
            return Ok(None);
        };
        if f.retry > std::time::Instant::now() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        Ok(Some((f.kind, f.reason, f.delay)))
    }
}

type Renewal = relay::Download<(io::Result<Option<Book>>, Option<FailedRenewal>)>;

// Failure during a fetch is transient even when the response was invalid.
// Wait without retaining the journal or a download/replay slot.
struct FailedRenewal {
    book: Book,
    indexed: Option<String>,
    archived: bool,
    stamp: JournalStamp,
    retry: std::time::Instant,
}

impl FailedRenewal {
    fn watch(
        entry: &Entry,
        root: &Path,
        archived: bool,
        transfer: impl std::future::Future<Output = io::Result<Option<Book>>> + Send + 'static,
    ) -> Renewal {
        let book = entry.book.clone();
        let indexed = entry.indexed.clone();
        let root = root.to_owned();
        let mut timing = Attempt::new(Operation::Download, Stage::Queue);
        relay::Download::start(move |slot| async move {
            timing.enter(Stage::Exchange);
            let result = transfer.await;
            drop(slot);
            timing.finish(&result);
            let failed = match (&result, book) {
                (Err(_), Some(book)) => {
                    FailedOpen::stamp(&root.join(&book.library)).map(|stamp| Self {
                        book,
                        indexed,
                        archived,
                        stamp,
                        retry: std::time::Instant::now() + Duration::from_secs(5),
                    })
                }
                _ => None,
            };
            (result, failed)
        })
    }

    fn unchanged(&self, entry: &Entry, root: &Path, archived: bool) -> bool {
        self.retry > std::time::Instant::now() && self.same_input(entry, root, archived)
    }

    fn same_input(&self, entry: &Entry, root: &Path, archived: bool) -> bool {
        entry.book.as_ref() == Some(&self.book)
            && entry.indexed == self.indexed
            && archived == self.archived
            && FailedOpen::stamp(&root.join(&self.book.library)).as_ref() == Some(&self.stamp)
    }
}

// Keep one decoded directory per library. A burst of book completions
// should not parse and derive every book's vault key on each pass.
#[derive(Default)]
struct DecodedEntries(Option<(Vec<u8>, Vec<Entry>)>);

impl DecodedEntries {
    // Larger directories still decode normally without retaining an
    // extra copy of their metadata in the tablet process.
    const MAX_BYTES: usize = 2 * 1024 * 1024;

    fn load(
        &mut self,
        bytes: Vec<u8>,
        decode: impl FnOnce(&[u8]) -> io::Result<Vec<Entry>>,
    ) -> io::Result<Vec<Entry>> {
        if let Some((_, entries)) = self.0.as_ref().filter(|(old, _)| old == &bytes) {
            return Ok(entries.clone());
        }
        self.0 = None;
        let entries = decode(&bytes)?;
        if bytes.capacity() <= Self::MAX_BYTES {
            self.0 = Some((bytes, entries.clone()));
        }
        Ok(entries)
    }
}

pub(super) struct Directory {
    pub(super) offline: OfflineHistory,
    status: status::Reports,
    path: PathBuf,
    home: Arc<File>,
    library: String,
    journal: Arc<Mutex<Journal>>,
    decoded: Mutex<DecodedEntries>,
    pins: Option<weft_revisions::Pins>,
    relay: relay::Relay,
    opened: BTreeMap<String, Option<OpenBook>>,
    reopening: BTreeMap<String, Book>,
    opening: Openings<Parsed>,
    failed_open: BTreeMap<String, FailedOpen>,
    local: folders::Enrollment,
    moves: folders::Moves,
    window: window::Window,
    retry_listing: bool,
    staging: Staging,
    templates_due: std::time::Instant,
    renewing: BTreeMap<String, Renewal>,
    failed_renewal: BTreeMap<String, FailedRenewal>,
    dirty: bool,
    trash: [BTreeMap<String, Files>; 2],
    incomplete: [BTreeMap<String, Files>; 2],
    hidden: BTreeSet<String>,
    // A peer's Trash stops new installs, never a live local writer.
    no_install: BTreeSet<String>,
    #[cfg(target_os = "linux")]
    pub(super) paired: Option<(Arc<crate::paired::Peer>, AppState)>,
}

impl Key {
    fn history_path(&self, parent: &Path, writer: &str) -> PathBuf {
        parent.join(format!("history-{}-{writer}", self.library))
    }

    pub(super) fn connect(&self, sync: &relay::Connection) -> io::Result<(Vault, relay::Relay)> {
        if sync.from.is_some() || self.pins.as_ref().is_some_and(|p| !p.valid(&self.library)) {
            return Err(invalid());
        }
        let vault = Vault::from_hex(&self.library, &self.key).map_err(io::Error::other)?;
        Ok((vault, sync.connect(&self.library, Some(self.from.clone()))?))
    }

    pub(super) fn open(
        self,
        sync: &relay::Connection,
        parent: &Path,
        live: &Path,
    ) -> io::Result<Directory> {
        let (vault, relay) = self.connect(sync)?;
        let path = self.history_path(parent, &relay.writer);
        let home = Home::Standalone(live).prepare(&path)?;
        let dir = path.join("directory");
        Home::Library(&home).prepare(&dir)?;
        let status = status::Reports::new(vault.clone());
        let journal = Journal::open(&dir, vault)?;
        let local = match journal.enrollment(&relay.writer)? {
            Some(bytes) => serde_json::from_slice(&bytes)?,
            None => folders::Enrollment::default(),
        };
        Ok(Directory {
            offline: OfflineHistory::default(),
            status,
            path,
            home: Arc::new(home),
            library: self.library,
            decoded: Mutex::default(),
            pins: self.pins,
            journal: Arc::new(Mutex::new(journal)),
            local,
            moves: folders::Moves::default(),
            window: window::Window::default(),
            retry_listing: false,
            staging: Staging::default(),
            templates_due: std::time::Instant::now(),
            dirty: false,
            trash: Default::default(),
            incomplete: Default::default(),
            hidden: BTreeSet::new(),
            no_install: BTreeSet::new(),
            #[cfg(target_os = "linux")]
            paired: None,
            relay,
            opened: BTreeMap::new(),
            reopening: BTreeMap::new(),
            opening: Openings::new(),
            failed_open: BTreeMap::new(),
            renewing: BTreeMap::new(),
            failed_renewal: BTreeMap::new(),
        })
    }
}

#[cfg(any(test, target_os = "linux"))]
fn pairing_binding(opt_in: &[u8], root: &fs::Metadata, log: &fs::Metadata) -> String {
    use std::os::unix::fs::MetadataExt;
    let profile = crate::store::sha256_hex(opt_in);
    format!(
        "{profile}:{}:{}:{}:{}",
        root.dev(),
        root.ino(),
        log.dev(),
        log.ino()
    )
}

#[cfg(any(test, target_os = "linux"))]
impl Profile {
    // Check the pinned local installation without Home::prepare, Journal::open
    // or relay bootstrap. None of these files may be created or repaired here.
    pub(crate) fn check_installed_pairing(
        &self,
        parent: &Path,
        live: &Path,
        opt_in: &[u8],
    ) -> io::Result<()> {
        let Self::Directory { directory, sync } = self else {
            return Err(invalid());
        };
        let (_, relay) = directory.connect(sync)?;
        let path = directory.history_path(parent, &relay.writer);
        if path.canonicalize()? != path {
            return Err(invalid());
        }
        let home = open_separate_capture_directory(&path, live)?;
        require_private(&home, "Private history directory required")?;
        let log = crate::native_capture::private_child(&home, &path.join("directory"))?;
        log.try_lock()?;
        let expected = pairing_binding(opt_in, &home.metadata()?, &log.metadata()?);
        let receipt = regular_file(&home, "paired-v2".as_ref(), 256)?;
        require_private(&receipt, "Private pairing receipt required")?;
        if crate::store::read_stable(&receipt, 256, None)? != expected.as_bytes() {
            return Err(invalid());
        }
        for name in ["journal.v3", "saves.v3"] {
            let file = regular_file(&log, name.as_ref(), u64::MAX)?;
            require_private(&file, "Private journal required")?;
            if file.metadata()?.len() == 0 {
                return Err(invalid());
            }
        }
        Ok(())
    }
}

#[test]
fn installed_pairing_checks_only_existing_local_receipts() -> io::Result<()> {
    use std::os::unix::fs::{symlink, MetadataExt, OpenOptionsExt};
    let tmp = tempfile::tempdir()?;
    let parent = tmp.path().canonicalize()?;
    let editor = tempfile::tempdir()?;
    let live = editor.path().canonicalize()?;
    let config = || -> io::Result<Profile> {
        Ok(serde_json::from_value(serde_json::json!({
            "directory":{"library":"a".repeat(32), "key":"b".repeat(64), "from":"c".repeat(64)},
            "sync":{
                "relay":"http://127.0.0.1:1", "token":format!("che_{}", "1".repeat(64)),
                "replica":"2".repeat(32)
            }
        }))?)
    };
    let profile = config()?;
    let opt_in = b"installed profile";
    let check = || profile.check_installed_pairing(&parent, &live, opt_in);
    let home = parent.join(format!("history-{}-{}", "a".repeat(32), "2".repeat(32)));
    let dir = home.join("directory");
    let receipt = home.join("paired-v2");
    assert!(check().is_err() && !home.exists());
    let Profile::Directory { directory, sync } = config()? else {
        unreachable!()
    };
    let opened = directory.open(&sync, &parent, &live)?;
    let mut save = weft_revisions::log::Batch::default();
    save.put("api/file".to_owned(), None, Some(vec![1]))
        .unwrap();
    opened.journal.lock().unwrap().publish("edit", save)?;
    // The legacy receipt records the identity of both directories.
    let root = home.metadata()?;
    let log = dir.metadata()?;
    let binding = format!(
        "{}:{}:{}:{}:{}",
        crate::store::sha256_hex(opt_in),
        root.dev(),
        root.ino(),
        log.dev(),
        log.ino()
    );
    fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&receipt)?;
    fs::write(&receipt, &binding)?;
    assert!(
        check().is_err(),
        "an active journal writer must be excluded"
    );
    drop(opened);
    let saves = dir.join("saves.v3");
    let state = dir.join("journal.v3");
    let committed = fs::read(&state)?;
    // A normal writable open can truncate an uncommitted tail. Preflight cannot.
    std::io::Write::write_all(
        &mut fs::OpenOptions::new().append(true).open(&saves)?,
        b"tail",
    )?;
    let pending = fs::read(&saves)?;
    check()?;
    assert!(profile
        .check_installed_pairing(&parent, &live, b"different")
        .is_err());
    assert_eq!(fs::read(&state)?, committed);
    assert_eq!(fs::read(&saves)?, pending);
    for path in [&receipt, &state, &saves] {
        let moved = home.join("prior");
        fs::rename(path, &moved)?;
        assert!(check().is_err() && !path.exists());
        symlink(&moved, path)?;
        assert!(check().is_err());
        fs::remove_file(path)?;
        fs::rename(&moved, path)?;
    }
    check()?;
    fs::rename(&dir, home.join("original"))?;
    fs::DirBuilder::new().mode(0o700).create(&dir)?;
    fs::rename(home.join("original/saves.v3"), &saves)?;
    fs::rename(home.join("original/journal.v3"), &state)?;
    assert!(
        check().is_err(),
        "a copied directory cannot inherit a receipt"
    );
    assert_eq!(fs::read(&receipt)?, binding.as_bytes());
    Ok(())
}

#[cfg(target_os = "linux")]
impl EnrollmentSet {
    // Bind admission to this directory and its journal. A copy of the
    // profile alone cannot create a second writer with an empty history.
    pub(crate) fn pairing_receipt(&self, opt_in: &[u8]) -> io::Result<(PathBuf, String)> {
        let dir = self.directory.as_ref().ok_or_else(invalid)?;
        let root = dir.home.metadata()?;
        let log = dir.path.join("directory").symlink_metadata()?;
        let binding = pairing_binding(opt_in, &root, &log);
        Ok((dir.path.join("paired-v2"), binding))
    }

    // Warm the installed journal before activation. An offline reboot can
    // then find local writers without waiting for either service.
    pub(crate) async fn verify_directory(&mut self) -> io::Result<()> {
        let dir = self.directory.as_deref_mut().ok_or_else(invalid)?;
        let pin = dir.relay.from.clone().ok_or_else(invalid)?;
        dir.relay.bootstrap(&dir.journal, &pin).await?;
        dir.entries(&pin).map(drop)
    }
}

impl Directory {
    pub(super) fn spawn(
        mut self,
        sync: Arc<relay::Connection>,
        state: AppState,
        registry: Registry,
    ) {
        #[cfg(target_os = "linux")]
        if self.paired.is_some() {
            // Wait for the first successful stopped-stock inventory too.
            self.offline.0.lock().unwrap().stock_pending = true;
        }
        self.status.start(&self.library, sync.clone());
        let signal = relay::Signal::watch(&self.journal.lock().unwrap(), registry.recheck.clone());
        registry
            .lock()
            .unwrap()
            .insert(String::new(), (self.library.clone(), signal.clone()));
        tokio::spawn(async move {
            let pin = self.relay.from.clone().unwrap();
            // Resume local writers before the first relay check. A book can
            // keep recording edits even while its first upload is pending.
            let mut poll = true;
            let mut upgrading =
                tokio::task::block_in_place(|| self.start_upgrade(&pin, &sync, &state, &registry));
            let mut pull = upgrading.is_some() || self.journal.lock().unwrap().awaiting_key();
            let mut last_write = std::time::Instant::now();
            let mut retry_at = tokio::time::Instant::now();
            loop {
                if pull && tokio::time::Instant::now() >= retry_at {
                    let transfer = signal.mark_transfer().await;
                    let result = if upgrading.is_some()
                        || self.opening.jobs.is_empty()
                        || self.journal.lock().unwrap().awaiting_key()
                    {
                        self.relay.bootstrap(&self.journal, &pin).await
                    } else {
                        self.pull_serving_local(&pin, &sync, &state, &registry)
                            .await
                    };
                    self.opening.resuming = false;
                    match result {
                        Ok(()) => {
                            // Release every provisional handle before opening
                            // the same journal under the confirmed directory.
                            if let Some(writers) = upgrading.take() {
                                for task in writers.values() {
                                    task.abort();
                                }
                                for (doc, task) in writers {
                                    let _ = task.await;
                                    registry.lock().unwrap().remove(&doc);
                                }
                            }
                            pull = false;
                            self.window.connected(self.relay.window_enabled());
                        }
                        Err(e) => {
                            retry_at = tokio::time::Instant::now() + Duration::from_secs(5);
                            eprintln!("Encrypted library pull pending: {}", e.kind());
                        }
                    }
                    signal.report(&self.journal.lock().unwrap());
                    signal.finish_transfer(transfer, !pull);
                }
                if upgrading.is_some() {
                    self.status.checking();
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    continue;
                }
                let batch = last_write.elapsed() < Duration::from_secs(1);
                // Start offline writers before checking for an interrupted
                // publication. A lost reply must be settled before retrying.
                pull |= poll && (self.local.waiting() || !self.window.known());
                let transfer = signal.mark_transfer().await;
                let result = self
                    .refresh(&pin, &sync, &state, &registry, batch, pull)
                    .await;
                self.opening.resuming = false;
                if !pull {
                    self.offline.0.lock().unwrap().refused = result
                        .as_ref()
                        .err()
                        .and_then(relay::StorageLimit::from_error)
                        .or_else(|| self.staging.failed.values().find_map(|(_, limit)| *limit));
                }
                if pull || result.is_err() {
                    self.offline.0.lock().unwrap().paired_pending = None;
                    self.status.checking();
                }
                let published = matches!(result, Ok(true));
                match result {
                    Ok(true) => {
                        last_write = std::time::Instant::now();
                        signal.report(&self.journal.lock().unwrap());
                        signal.received.notify_one();
                    }
                    Ok(false) => (),
                    Err(e) => {
                        // A lost answer or competing addition needs a new pull.
                        if !pull {
                            retry_at = tokio::time::Instant::now() + Duration::from_secs(5);
                        }
                        pull = true;
                        if !poll || self.journal.lock().unwrap().ids().len() != 0 {
                            eprintln!("Encrypted directory pending: {}", e.kind());
                        }
                    }
                }
                if !published && !pull {
                    signal.finish_local_scan(transfer);
                } else {
                    signal.finish_transfer(transfer, published);
                }
                if poll {
                    tokio::spawn(relay::poll(sync.clone(), registry.clone()));
                    poll = false;
                    if pull {
                        signal.wake.notify_one();
                    }
                }
                let delay = if pull {
                    retry_at.saturating_duration_since(tokio::time::Instant::now())
                } else {
                    self.scan_interval(self.relay.window_enabled())
                };
                tokio::select! {
                    _ = signal.wake.notified() => {
                        pull = true;
                        retry_at = tokio::time::Instant::now();
                    },
                    _ = signal.received.notified(), if !pull => {},
                    // Decode the new head and refresh eligibility before
                    // issuing another write against the directory.
                    refresh = self.staging.drive(), if !pull && !published && !self.staging.queue.is_empty() => {
                        if refresh {
                            pull = true;
                            retry_at = tokio::time::Instant::now();
                        }
                    },
                    _ = self.opening.ready(|| state.store.recent_document()), if !self.opening.jobs.is_empty() => self.opening.resuming = true,
                    _ = tokio::time::sleep(delay) => {},
                }
            }
        });
    }

    fn scan_interval(&self, window: bool) -> Duration {
        if self.retry_listing || self.enrollment_due() || !self.renewing.is_empty() {
            Duration::from_secs(1)
        } else if window {
            Duration::from_secs(10)
        } else {
            Duration::from_secs(30)
        }
    }

    // Poll the pull in this task, never concurrently with a local pass.
    // A request can stall for a minute. Resume writers only against the
    // authenticated directory receipt, without publishing during the pull.
    async fn pull_serving_local(
        &mut self,
        pin: &str,
        sync: &Arc<relay::Connection>,
        state: &AppState,
        registry: &Registry,
    ) -> io::Result<()> {
        let journal = self.journal.clone();
        let mut remote = sync.connect(&self.library, Some(pin.to_owned()))?;
        {
            let pull = remote.bootstrap(&journal, pin);
            tokio::pin!(pull);
            loop {
                tokio::select! {
                    biased;
                    result = &mut pull => {
                        result?;
                        break;
                    }
                    _ = self.opening.ready(|| state.store.recent_document()), if !self.opening.jobs.is_empty() => {
                        self.opening.resuming = true;
                        if let Err(e) = self.refresh(pin, sync, state, registry, true, true).await {
                            eprintln!("Encrypted local directory pending: {}", e.kind());
                        }
                    }
                }
            }
        }
        self.relay = remote;
        Ok(())
    }

    async fn refresh(
        &mut self,
        pin: &str,
        sync: &Arc<relay::Connection>,
        state: &AppState,
        registry: &Registry,
        batch: bool,
        offline: bool,
    ) -> io::Result<bool> {
        let (head, mut entries) = self.entries(pin)?;
        // A competing registration may need to reopen this very journal.
        // Drop its owned transfer before attempting any writer handoff.
        self.staging.queue.retain(|job| job.started);
        for entry in &entries {
            self.staging.queue.retain(|job| job.doc != entry.document);
            self.staging.failed.remove(&entry.document);
            self.staging.ready.remove(&entry.document);
        }
        let view = weft_revisions::directory::visibility(&entries).map_err(io::Error::other)?;
        self.opening.listed(&head, &entries);
        // A book registered in another directory can rotate independently.
        // Stop its old writer before exposing the new head. Enrollment will
        // verify the rotation and resume offline saves from the same journal.
        for entry in &entries {
            let doc = &entry.document;
            let Some(book) = &entry.book else { continue };
            if self
                .opened
                .get(doc)
                .and_then(Option::as_ref)
                .is_some_and(|p| p.key != *book)
            {
                let prior = self.opened.remove(doc).flatten().ok_or_else(invalid)?;
                if let Some(task) = prior.task {
                    task.abort();
                    let _ = task.await;
                }
                registry.lock().unwrap().remove(doc);
                registry.recheck.notify_waiters();
                self.reopening.insert(doc.clone(), book.clone());
            } else if let Some(pin) = self.reopening.get_mut(doc) {
                if pin.key != book.key {
                    pin.key.clone_from(&book.key);
                }
            }
        }
        self.no_install = view.trash;
        let excluded = view.excluded;
        #[cfg(target_os = "linux")]
        if let Some((_, stock)) = &self.paired {
            stock.store.selection(excluded.clone());
        }
        state.store.selection(excluded);
        // The head becomes usable only after decoding the verified directory.
        {
            let clients = registry.lock().unwrap();
            if let Some((_, root)) = clients.get("") {
                let mut listed = root.directory.lock().unwrap();
                let next = format!("{}/{head}", self.library);
                if *listed != next {
                    // An unlisted stock child can inherit an exclusion from its
                    // native parent. Wait for a stopped scan under the new head.
                    for (doc, p) in self.local.books.iter().filter(|(_, p)| p.stock) {
                        if let Some((scope, signal)) = clients.get(doc) {
                            if *scope == p.library {
                                signal.hide(true);
                            }
                        }
                    }
                    *listed = next;
                    root.received.notify_waiters();
                }
            }
        }
        if !offline && self.local.waiting() {
            self.local.settle(&self.journal.lock().unwrap());
            self.dirty = true;
        }
        #[cfg(target_os = "linux")]
        let prior_hidden =
            (self.paired.is_some() && self.opening.resuming).then(|| self.hidden.clone());
        let changed = self
            .follow(&mut entries, sync, state, registry, !offline)
            .await?;
        let mut additions = Vec::new();
        let scanned = tokio::task::block_in_place(|| {
            self.scan(&entries, sync, state, registry, None, &mut additions)
        });
        // Drop completed readers if the book is no longer eligible.
        self.opening.finish();
        scanned?;
        #[cfg(target_os = "linux")]
        if let Some((peer, stock)) = self.paired.clone() {
            // An internal replay completion can open just one more book.
            // Coalesce the expensive stopped inventory only while other
            // readers remain. Ordinary requests and the final drain run now.
            let changed_inputs = changed
                || self.dirty
                || !additions.is_empty()
                || prior_hidden.as_ref().is_some_and(|old| old != &self.hidden);
            if !self
                .opening
                .defer_stock(&head, changed_inputs, tokio::time::Instant::now())
            {
                let attempt = self
                    .project(&entries, registry, &peer, &stock, sync, &mut additions)
                    .await;
                self.opening
                    .stock_attempted(&head, tokio::time::Instant::now());
                if let Err(e) = attempt {
                    if e.kind() != io::ErrorKind::WouldBlock {
                        eprintln!(
                            "Encrypted paired sync pending: {}{}",
                            e.kind(),
                            pending_reason(&e)
                        );
                    }
                }
            }
        }
        if self.dirty {
            self.persist_enrollment()?;
        }
        let changed = self.moves.apply(&mut entries) || changed;
        if !offline {
            // The proof must describe the directory the relay already has.
            self.sync_window(
                &head,
                &entries,
                (state, registry),
                sync,
                &mut additions,
                !changed,
            )
            .await?;
        }
        if offline {
            return Ok(false);
        }
        self.report_status(&entries, changed || !additions.is_empty());
        let (additions, registration) =
            self.stage_candidates(additions, registry, state.store.recent_document())?;
        if !changed && additions.is_empty() {
            return if batch || !self.renewing.is_empty() || !self.staging.queue.is_empty() {
                Ok(false)
            } else {
                self.share_templates(&head).await
            };
        }
        // Give a bulk import one second to collect other completed books.
        let ready = additions.iter().filter(|e| e.book.is_some()).count();
        if batch && !changed && ready < self.enrolling() {
            return Ok(false);
        }
        entries.extend(additions);
        entries.sort_by(|a, b| a.document.cmp(&b.document));
        let sealed = self
            .relay
            .prepare_directory(&self.journal, &head, &entries)?;
        if self.moves.stage(&mut self.local, sealed.id()) {
            self.dirty = true;
            self.persist_enrollment()?;
        }
        self.relay
            .publish_registration(&self.journal, head, sealed, registration)
            .await?;
        Ok(true)
    }

    fn entries(&self, pin: &str) -> io::Result<(String, Vec<Entry>)> {
        let journal = self.journal.lock().unwrap();
        let head = journal.directory_head(pin).ok_or_else(invalid)?;
        let entries = self.decode_entries(&journal, &head)?;
        // A rename may change metadata. It may never substitute the keys of
        // an enrolled writer or reuse a book's scope for another document.
        let mut remaining = self.opened.len() + self.reopening.len();
        for entry in &entries {
            let prior = self
                .opened
                .get(&entry.document)
                .map(|p| p.as_ref().map(|p| &p.key))
                .or_else(|| self.reopening.get(&entry.document).map(Some));
            let Some(prior) = prior else { continue };
            match (prior, entry.book.as_ref()) {
                (None, None) => (),
                (Some(a), Some(b))
                    if a.library == b.library
                        && a.kind == b.kind
                        && a.revision == b.revision
                        && (a.key == b.key || extends_key(&b.key, &a.key)) => {}
                _ => return Err(invalid()),
            }
            remaining -= 1;
        }
        if remaining != 0 {
            return Err(invalid());
        }
        Ok((head, entries))
    }

    fn decode_entries(&self, journal: &Journal, head: &str) -> io::Result<Vec<Entry>> {
        let bytes = journal.read(head, "directory")?.ok_or_else(invalid)?;
        // Read and authenticate the current selection on every pass.
        // Reuse only the pure decoding step. Pins and local admission are live.
        let entries = self.decoded.lock().unwrap().load(bytes, |bytes| {
            decode(bytes, &self.library).map_err(io::Error::other)
        })?;
        if let Some(pins) = &self.pins {
            pins.check(&entries, false).map_err(io::Error::other)?;
        }
        Ok(entries)
    }

    // The two native stores must never write each other's private archives.
    fn archive(
        &mut self,
        doc: &str,
        store: &crate::store::Store,
        incomplete: bool,
        files: Files,
        verify: impl Fn(&Files) -> io::Result<()>,
    ) -> io::Result<bool> {
        let stock = store.stock_owns_index;
        let kind = match (stock, incomplete) {
            (true, true) => "stock-partial",
            (false, true) => "editor-partial",
            (true, false) => "trash",
            (false, false) => "editor-trash",
        };
        let saved = if incomplete {
            &self.incomplete
        } else {
            &self.trash
        };
        let changed = saved[stock as usize].get(doc) != Some(&files);
        let editor = relay::Relay::book_writer(&self.relay.writer, &self.library, false);
        let writer = if stock { &self.relay.writer } else { &editor };
        let Some(history) = self.local_history(kind, writer, doc, changed)? else {
            return Ok(false);
        };
        archive_files(history, &store.xochitl_dir, &files, || verify(&files))?;
        let saved = if incomplete {
            &mut self.incomplete
        } else {
            &mut self.trash
        };
        saved[stock as usize].insert(doc.to_owned(), files);
        Ok(true)
    }

    // An editor item can enter Trash without touching the files of any of
    // its children. Keep those saves private, even across an offline restart.
    fn keep_editor(
        &mut self,
        doc: &str,
        entry: Option<&mut Entry>,
        store: &crate::store::Store,
        changed: &mut bool,
    ) -> io::Result<bool> {
        let root = &store.xochitl_dir;
        let path = root.join(format!("{doc}.metadata"));
        if restore::absent(&path)? {
            return Ok(self.no_install.contains(doc)
                || store.excluded(doc)
                || !restore::absent(&self.path.join(format!("editor-trash-{doc}")))?);
        }
        let folder = entry.as_ref().is_some_and(|e| e.book.is_none());
        let kind = if folder {
            "CollectionType"
        } else {
            "DocumentType"
        };
        if !store.hidden(doc)? {
            if let Some(entry) = entry.filter(|e| e.trashed_by.contains(&self.relay.writer)) {
                let bytes = discover::read(&path)?;
                let meta = serde_json::from_slice(&bytes)?;
                let live = Listing::read(&meta).ok_or_else(invalid)?;
                if meta["type"] != kind {
                    return Err(invalid());
                }
                if let Some(book) = &entry.book {
                    if discover::book_kind(store, doc)? != book.kind {
                        return Err(invalid());
                    }
                } else {
                    Self::validate_folder(root, doc)?;
                }
                if discover::read(&path)? != bytes || !store.can_apply_parent(doc, &live.parent) {
                    return Err(invalid());
                }
                *changed |= entry.trashed_by.remove(&self.relay.writer);
            }
            return Ok(false);
        }
        let scan = || {
            if !folder {
                return inventory(store, doc);
            }
            Self::validate_folder(root, doc)?;
            let mut files = Files::new();
            add(&mut files, "metadata".into(), path.clone())?;
            Ok(files)
        };
        self.archive(doc, store, false, scan()?, |files| {
            if scan()? != *files || !store.hidden(doc)? {
                return Err(invalid());
            }
            Ok(())
        })?;
        // Held also covers exclusions and hidden ancestors. Report only a
        // direct move from the captured primary, never its contents.
        if let Some(entry) =
            entry.filter(|e| !store.excluded(doc) && !e.trashed_by.contains(&self.relay.writer))
        {
            let (path, stamp) = self.trash[0]
                .get(doc)
                .and_then(|files| files.get("metadata"))
                .ok_or_else(invalid)?;
            let meta: serde_json::Value = serde_json::from_slice(&read_stamped(path, stamp)?)?;
            let parent = meta["parent"].as_str().ok_or_else(invalid)?;
            if meta["type"] == kind
                && (parent == "trash"
                    || meta["deleted"] == true && store.can_apply_parent(doc, parent))
            {
                *changed |= entry.trashed_by.insert(self.relay.writer.clone());
            }
        }
        Ok(true)
    }

    fn keep_private(
        &mut self,
        entries: &mut [Entry],
        store: &crate::store::Store,
        registry: &Registry,
    ) -> (Writers, bool) {
        let mut changed = false;
        let mut failed = Writers::new();
        let mut docs = entries
            .iter_mut()
            .map(|e| (e.document.clone(), Some(e)))
            .collect::<BTreeMap<_, _>>();
        for (doc, pending) in &self.local.books {
            if !pending.stock {
                docs.entry(doc.clone()).or_default();
            }
        }
        self.hidden.clear();
        for (doc, entry) in docs {
            let held = self
                .keep_editor(&doc, entry, store, &mut changed)
                .unwrap_or_else(|e| {
                    eprintln!("Encrypted private capture pending: {}", e.kind());
                    failed.insert(doc.clone(), std::sync::Weak::new());
                    true
                });
            if let Some((_, signal)) = registry.lock().unwrap().get(&doc) {
                signal.hide(held);
            }
            if held {
                self.hidden.insert(doc);
            }
        }
        self.trash[0].retain(|doc, _| self.hidden.contains(doc));
        (failed, changed)
    }

    async fn follow(
        &mut self,
        entries: &mut [Entry],
        sync: &Arc<relay::Connection>,
        state: &AppState,
        registry: &Registry,
        update: bool,
    ) -> io::Result<bool> {
        self.moves.begin(entries)?;
        let now = std::time::Instant::now();
        self.failed_renewal.retain(|_, failed| failed.retry > now);
        // Preserve the last failure through its next natural retry.
        self.failed_open.retain(|_, failed| {
            now.saturating_duration_since(failed.retry) < Duration::from_secs(600)
        });
        let mut visible = BTreeSet::from([String::new()]);
        let mut books = vec![];
        let (mut writers, mut changed) =
            tokio::task::block_in_place(|| self.keep_private(entries, &state.store, registry));
        let active = state.store.recent_document().and_then(|(doc, until)| {
            if self.hidden.contains(&doc) {
                return None;
            }
            let listed = entries
                .iter()
                .find(|e| e.document == doc)
                .and_then(|e| e.book.as_ref());
            let pending = self
                .local
                .books
                .get(&doc)
                .filter(|p| !p.stock && p.joined.is_none() && p.log.is_none());
            let key = replay_key(
                &doc,
                listed.map(|b| b.library.as_str()),
                pending.map(|p| p.library.as_str()),
            )?;
            Some(Activity {
                key: key.to_owned(),
                document: doc,
                until,
            })
        });
        self.opening.begin(active);
        let mut unseen = self.renewing.keys().cloned().collect::<BTreeSet<_>>();
        for entry in entries {
            let meta: serde_json::Value = serde_json::from_str(&entry.metadata)?;
            let parent = meta["parent"].as_str().ok_or_else(invalid)?;
            if self.recalling(entry, &state.store) {
                unseen.remove(&entry.document);
            }
            if meta["deleted"] == true || !visible.contains(parent) {
                continue;
            }
            // A child may already have moved out of a locally hidden folder.
            // Restores still check their actual parent before publishing.
            if entry.book.is_none() {
                visible.insert(entry.document.clone());
            }
            if self.hidden.contains(&entry.document) {
                continue;
            }
            unseen.remove(&entry.document);
            let writer = entry
                .book
                .as_ref()
                .map(|_| writers.entry(entry.document.clone()).or_default());
            if self
                .local
                .books
                .get(&entry.document)
                .and_then(|p| p.download.as_ref())
                .is_some_and(|t| !t.task.is_finished())
            {
                continue;
            }
            if entry.book.is_none() || !self.opened.contains_key(&entry.document) {
                match self.enroll(entry, sync, state, registry).await {
                    Ok(open) => {
                        if let Some(pending) = self
                            .local
                            .books
                            .get(&entry.document)
                            .filter(|p| p.joined.is_none())
                        {
                            // Use the confirmed listing, including after a lost
                            // publication reply. Staging a child is not enough.
                            if open
                                .as_ref()
                                .is_some_and(|book| book.key.library == pending.library)
                            {
                                self.window.registered(&pending.library);
                            }
                            self.local.books.remove(&entry.document);
                            self.dirty = true;
                        }
                        self.reopening.remove(&entry.document);
                        self.opened.insert(entry.document.clone(), open);
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        // A subsequent pull must not substitute a new scope
                        // or revision while we wait for the first replay.
                        if let Some(book) = entry
                            .book
                            .as_ref()
                            .filter(|_| self.opening.jobs.contains_key(&entry.document))
                        {
                            self.reopening
                                .entry(entry.document.clone())
                                .or_insert_with(|| book.clone());
                        }
                    }
                    Err(e) => eprintln!(
                        "Encrypted library pending: {}{}",
                        e.kind(),
                        pending_reason(&e)
                    ),
                }
            }
            if let Some(Some(book)) = self.opened.get(&entry.document) {
                let changed = {
                    let mut indexed = book.indexed.lock().unwrap();
                    let changed = *indexed != entry.indexed;
                    indexed.clone_from(&entry.indexed);
                    changed
                };
                if let Some((scope, signal)) = registry.lock().unwrap().get(&entry.document) {
                    if scope == &book.key.library {
                        if changed {
                            signal.received.notify_one();
                        }
                        *writer.ok_or_else(invalid)? = Arc::downgrade(signal);
                    }
                }
            }
            if update && entry.book.is_some() {
                books.push(entry);
            }
        }
        self.offline.0.lock().unwrap().writers = writers;
        for doc in unseen {
            if let Some(job) = self.renewing.remove(&doc) {
                job.task.abort();
            }
        }
        self.retry_listing = false;
        tokio::task::block_in_place(|| {
            for entry in books {
                if let Some(Some(book)) = self.opened.get_mut(&entry.document) {
                    match book.refresh(entry, &visible) {
                        Ok(updated) => changed |= updated,
                        // The receipt notification can race with a local
                        // capture. Retry without blocking the other books
                        // or waiting for the 30-second idle sweep.
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                            self.retry_listing = true
                        }
                        Err(e) => eprintln!("Encrypted listing pending: {}", e.kind()),
                    }
                }
            }
        });
        Ok(changed)
    }

    async fn renewed(&mut self, entry: &Entry) -> io::Result<bool> {
        let doc = &entry.document;
        if self
            .renewing
            .get(doc)
            .is_some_and(|job| !job.task.is_finished())
        {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let archived = self.no_install.contains(doc);
        let Some(job) = self.renewing.remove(doc) else {
            if self
                .failed_renewal
                .get(doc)
                .is_some_and(|f| f.unchanged(entry, &self.path, archived))
            {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            self.failed_renewal.remove(doc);
            return Ok(false);
        };
        let (result, failed) = job.task.await?;
        if let Some(failed) = failed {
            // Even a late failure must end this pass for the same request.
            // A changed request can proceed immediately.
            if !failed.same_input(entry, &self.path, archived) {
                return Ok(false);
            }
            self.failed_renewal.insert(doc.clone(), failed);
        }
        if let Some(registration) = result? {
            if entry.book.as_ref() != Some(&registration) {
                return Err(invalid());
            }
        }
        Ok(true)
    }

    // A new key generation can re-seal a pending save in the same journal.
    // Its immutable commitment and both local observations stay put.
    fn renew_key(
        &mut self,
        entry: &Entry,
        registration: Book,
        mut journal: Journal,
        relay: relay::Relay,
    ) {
        let document = entry.document.clone();
        let archived = self.no_install.contains(&document);
        self.renewing.insert(
            document.clone(),
            FailedRenewal::watch(entry, &self.path, archived, async move {
                relay.refresh_key(&mut journal).await?;
                journal.check_root()?;
                let head = journal
                    .live_head(&registration.library)
                    .ok_or_else(invalid)?;
                let pin = &registration.revision;
                if !journal.is_confirmed(pin)
                    || !journal.live_range(&registration.library, pin, &head)
                    || journal
                        .attached(&relay.writer)
                        .is_some_and(|id| !journal.live_range(&registration.library, pin, id))
                {
                    return Err(invalid());
                }
                for version in [pin, &head] {
                    verify_member(&journal, version, &document, Some(&registration.kind))?;
                }
                Ok(Some(registration))
            }),
        );
    }

    fn bootstrap_book(
        &mut self,
        entry: &Entry,
        journal: Journal,
        mut remote: relay::Relay,
        pin: &str,
    ) -> io::Error {
        let pin = pin.to_owned();
        let archived = self.no_install.contains(&entry.document);
        self.renewing.insert(
            entry.document.clone(),
            FailedRenewal::watch(entry, &self.path, archived, async move {
                let disk = Mutex::new(journal);
                if archived {
                    remote.pull_pinned(&disk, &pin).await?;
                } else {
                    remote.bootstrap(&disk, &pin).await?;
                }
                Ok(None)
            }),
        );
        io::ErrorKind::WouldBlock.into()
    }

    async fn enroll(
        &mut self,
        entry: &Entry,
        sync: &Arc<relay::Connection>,
        state: &AppState,
        registry: &Registry,
    ) -> io::Result<Option<OpenBook>> {
        let doc = &entry.document;
        // A finished key or bootstrap download still needs its ordinary
        // pass. Do not consume its result or drop the one-second retry
        // because an unrelated journal finished reading.
        if entry.book.is_some() && !self.opening.requested_now(doc) {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        if self.renewed(entry).await? {
            self.failed_open.remove(doc);
        }
        let mut transfer = false;
        if let Some((id, local)) = self.local.books.iter_mut().find(|(id, pending)| {
            id.eq_ignore_ascii_case(doc)
                || entry.book.as_ref().is_some_and(|b| {
                    b.library == pending.library
                        || pending
                            .target
                            .as_ref()
                            .is_some_and(|t| t.library == b.library)
                })
        }) {
            let book = entry.book.as_ref().ok_or_else(invalid)?;
            if id != doc || local.kind != book.kind {
                return Err(invalid());
            }
            transfer = local.library != book.library;
            if transfer {
                if local.key == book.key {
                    return Err(invalid());
                }
                if local.target.is_none() {
                    local.target = Some(book.clone());
                    self.dirty = true;
                }
                let target = local.target.as_mut().ok_or_else(invalid)?;
                if target.library == book.library
                    && target.kind == book.kind
                    && target.revision == book.revision
                    && extends_key(&book.key, &target.key)
                {
                    target.key.clone_from(&book.key);
                    self.dirty = true;
                }
                if target != book {
                    return Err(invalid());
                }
                let missing_source = local.joined.is_none() && local.log.is_none();
                if self.dirty {
                    self.persist_enrollment()?;
                }
                // Discovery opens the original writer. A competing target
                // cannot complete the handoff until that journal is ready.
                if missing_source {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
            } else {
                let rotated = local.key != book.key;
                if rotated && !extends_key(&book.key, &local.key) || local.target.is_some() {
                    return Err(invalid());
                }
                if local.stock || rotated {
                    // Reopen once for the registered key. A lost directory
                    // reply can coincide with another client's key change.
                    local.stop().await;
                } else if let Some(log) = &local.log {
                    // Promotion reuses the worker. A later Free hold must
                    // not inherit a failed first-publication wake.
                    if let Some((_, signal)) = registry
                        .lock()
                        .unwrap()
                        .get(doc)
                        .filter(|(scope, _)| *scope == book.library)
                    {
                        signal.wait_for_capture(None);
                    }
                    let mut open = OpenBook::new(book, log);
                    open.task = local.task.take();
                    return Ok(Some(open));
                }
            }
        }
        if let Some(book) = &entry.book {
            let deferred = self.local.deferred.contains_key(&book.library);
            let enrollment = Enrollment {
                document: doc.clone(),
                library: book.library.clone(),
                key: book.key.clone(),
                // A key extension must prove the original registration,
                // even if the last survey still marked its upload deferred.
                from: (!deferred || book.key.contains('.')).then(|| book.revision.clone()),
            };
            let path = self.path.join(&book.library);
            let delayed = self.opening.jobs.get(doc).is_some_and(Option::is_some);
            let prior = if delayed {
                None
            } else {
                FailedOpen::prior(self.failed_open.get(doc), Some(book), &path)?
            };

            // Never install or start a writer in the background. Each
            // pass still checks current visibility and registration first.
            let root = self.path.clone();
            let home = self.home.clone();
            let sync = sync.clone();
            let key = book.clone();
            let prepared = self
                .opening
                .read(doc, book, enrollment.from.is_some(), move || {
                    Parsed::replay(enrollment, &root, &home, Some(&sync), Some(&key), prior)
                })
                .await?;
            self.failed_open.remove(doc);
            if let Some(failed) = prepared.failed {
                self.failed_open.insert(doc.clone(), failed);
            }
            let enrollment = prepared.enrollment;
            let (journal, relay) = prepared.result?;
            if delayed {
                crate::native_capture::private_child(&self.home, &self.path.join(&book.library))?;
                journal.check_root()?;
            }
            // A successful replay can still fail on the same immutable
            // registration at admission. Never cache held or network waits.
            let mut rejected = |error: &io::Error| {
                let path = self.path.join(&book.library);
                if let Some(failed) = FailedOpen::new(Some(book), &path, error, prepared.prior) {
                    self.failed_open.insert(doc.clone(), failed);
                }
            };
            if deferred && !journal.live_contains(&book.library, &book.revision) {
                let error = io::Error::other("Missing original tablet journal");
                rejected(&error);
                return Err(error);
            }
            // The last authenticated key remains usable for an already
            // installed v2 editor. Its normal exchange verifies the archive
            // before any upload. A separate refresh would take the journal
            // away from the writer for the duration of an outage.
            let resumed = !transfer
                && journal.archive_pending()
                && relay
                    .as_ref()
                    .is_some_and(|r| journal.attached(&r.writer).is_some());
            if journal.awaiting_key()
                && !resumed
                && journal.live_contains(&book.library, &book.revision)
            {
                if self.window.held(&book.library) {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
                self.renew_key(entry, book.clone(), journal, relay.ok_or_else(invalid)?);
                return Err(io::ErrorKind::WouldBlock.into());
            }
            // Fetch missing checkpoints without blocking other notebooks. Reopen
            // and verify the durable journal before any native restore or fork.
            if self
                .pins
                .as_ref()
                .is_some_and(|pins| !journal.has_pin_packets(pins))
            {
                // A replacement may lack the packets of an archived book.
                // Wait for the return grant instead of polling a locked scope.
                if self.window.held(&book.library) {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
                return Err(self.bootstrap_book(
                    entry,
                    journal,
                    relay.ok_or_else(invalid)?,
                    &book.revision,
                ));
            }
            let mut child = tokio::task::block_in_place(|| {
                // A process can stop just after exchanging journals. Make
                // the name durable before admitting the next offline save.
                if book.key.contains('.') {
                    self.home.sync_all()?;
                }
                enrollment.finish(journal, relay, Some(book.kind.clone()), None)
            })
            .inspect_err(rejected)?;
            if transfer {
                if self.window.held(&book.library) {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
                let pending = self.local.books.get_mut(doc).ok_or_else(invalid)?;
                let fresh = pending.joined.is_none();
                pending
                    .handoff(
                        &mut child,
                        book,
                        &self.relay.writer,
                        entry.indexed.as_deref(),
                    )
                    .await?;
                if fresh || pending.prior_join.take().is_some() {
                    // A failed sync can follow a successful rename. Keep both
                    // writers stopped until the same decision is durable.
                    self.dirty = true;
                    self.persist_enrollment()?;
                }
            }
            let mut open = OpenBook::new(book, &child.journal);
            open.indexed.lock().unwrap().clone_from(&entry.indexed);
            child.indexed = Some(open.indexed.clone());
            open.task = Some(start(
                child,
                state,
                registry,
                deferred || self.window.may_defer(),
                self.opening.priority(doc),
            ));
            return Ok(Some(open));
        }

        let installed = self.folder(entry, state, &|| true, true, None, None)?;
        if installed {
            self.opened.remove(doc);
        }
        if let Some(bus) = state
            .dbus
            .as_ref()
            .filter(|_| !self.opened.contains_key(doc))
        {
            let mut timing = Attempt::new(Operation::Folder, Stage::Check);
            let result = async {
                state.store.check_local_lock(doc)?;
                timing.enter(Stage::Notify);
                if !crate::dbus::trigger_reload(bus, doc, &[format!("{doc}.metadata")]).await {
                    return Err(io::Error::other("Editor reload pending"));
                }
                Ok(())
            }
            .await;
            timing.finish(&result);
            result?;
        }
        Ok(None)
    }
}

// Two startup uploads share the backfill budget with cold downloads. A
// local pen save can also start one registration on the live budget.
// The directory owns the actual HTTP futures, not detached writer tasks.
// A scan can interleave with a slow request but cannot race a journal write.
struct InitialUpload {
    doc: String,
    live: Option<std::time::Instant>,
    started: bool,
    signal: Arc<relay::Signal>,
    transfer: futures_util::future::BoxFuture<'static, io::Result<StagedBook>>,
}

#[derive(Default)]
struct Staging {
    queue: std::collections::VecDeque<InitialUpload>,
    ready: BTreeMap<String, StagedBook>,
    failed: BTreeMap<String, (tokio::time::Instant, Option<relay::StorageLimit>)>,
    cursor: String,
    promoted: Option<std::time::Instant>,
}

impl Staging {
    fn failed(&mut self, doc: String, e: io::Error) {
        eprintln!("Encrypted registration pending: {}", e.kind());
        self.failed.insert(
            doc,
            (
                tokio::time::Instant::now() + Duration::from_secs(5),
                relay::StorageLimit::from_error(&e),
            ),
        );
    }

    // The mark belongs to this exact writer, from just before the first
    // request until its future returns. Only an unadmitted waiter may move.
    fn promote(&self, doc: &str, until: std::time::Instant) -> bool {
        self.promoted != Some(until)
            && !self.queue.front().is_some_and(|job| {
                job.live.is_some() && (job.doc == doc || job.signal.transferring())
            })
    }

    fn can_enqueue(&self, doc: &str, live: bool, remaining: usize) -> bool {
        let room = self.queue.len() + self.ready.len() + remaining < Registration::LIMIT;
        if !live && !room {
            return false;
        }
        if let Some(job) = self.queue.iter().find(|job| job.doc == doc) {
            return live && !job.signal.transferring();
        }
        // A promotion can replace another waiter even at the batch limit.
        room || live
            && self
                .queue
                .front()
                .is_some_and(|job| job.live.is_some() && !job.signal.transferring())
    }

    fn enqueue(&mut self, job: InitialUpload) {
        if job.live.is_some() {
            // A newer eligible pen save supersedes a waiting promotion.
            // The regular scan will still queue the old book as backfill.
            self.queue
                .retain(|old| old.live.is_none() && old.doc != job.doc);
            self.queue.push_front(job);
        } else {
            self.queue.push_back(job);
        }
    }

    // Do not rescan the entire tablet for each completed notebook. Drain
    // small batches together. The ordinary one-second enrollment scan
    // publishes any partial progress even if a request is still pending.
    async fn drive(&mut self) -> bool {
        use std::task::Poll;
        while !self.queue.is_empty() {
            let (i, result) = std::future::poll_fn(|cx| {
                let live = self.queue.front().is_some_and(|job| job.live.is_some());
                for (i, job) in self
                    .queue
                    .iter_mut()
                    .take(2 + usize::from(live))
                    .enumerate()
                {
                    if !job.started {
                        if let Some(until) = job.live {
                            self.promoted = Some(until);
                        } else {
                            self.cursor.clone_from(&job.doc);
                        }
                        job.started = true;
                    }
                    if let Poll::Ready(result) = job.transfer.as_mut().poll(cx) {
                        return Poll::Ready((i, result));
                    }
                }
                Poll::Pending
            })
            .await;
            let doc = self.queue.remove(i).unwrap().doc;
            match result {
                Ok(staged) => {
                    self.failed.remove(&doc);
                    self.ready.insert(doc, staged);
                }
                Err(e) => {
                    let refresh = e.kind() == io::ErrorKind::AlreadyExists;
                    self.failed(doc, e);
                    if refresh {
                        // The directory proof may be stale. Pull before retrying.
                        return true;
                    }
                }
            }
        }
        false
    }
}

fn registration_order(additions: &mut [Entry], after: &str) {
    // Editor and stock scans each produce their own sorted run. Rotate
    // across both, including when arrivals keep sorting ahead of a retry.
    additions.sort_unstable_by(|a, b| {
        (a.document.as_str() <= after, &a.document)
            .cmp(&(b.document.as_str() <= after, &b.document))
    });
}

impl Directory {
    fn stage_candidates(
        &mut self,
        mut additions: Vec<Entry>,
        registry: &Registry,
        recent: Option<(String, std::time::Instant)>,
    ) -> io::Result<(Vec<Entry>, Registration)> {
        let staging = &mut self.staging;
        {
            let clients = registry.lock().unwrap();
            let allowed = |doc: &str| {
                self.local.books.get(doc).is_some_and(|p| {
                    p.target.is_none()
                        && p.joined.is_none()
                        && !self.hidden.contains(doc)
                        && !self.local.deferred.contains_key(&p.library)
                        && clients
                            .get(doc)
                            .is_some_and(|(scope, s)| scope == &p.library && !s.hidden())
                })
            };
            staging.queue.retain(|job| allowed(&job.doc));
            staging.ready.retain(|doc, _| allowed(doc));
            staging.failed.retain(|doc, _| allowed(doc));
        }
        let now = tokio::time::Instant::now();
        let mut ready = std::mem::take(&mut staging.ready);
        let mut registration = Registration::default();
        let mut accepted = Vec::new();
        registration_order(&mut additions, &staging.cursor);
        // An expired quiet window is still a one-shot scheduling hint. It
        // grants no eligibility, receipt or permission to retry a failed save.
        let active = recent.filter(|(doc, until)| {
            self.local.books.get(doc).is_some_and(|p| !p.stock) && staging.promote(doc, *until)
        });
        if let Some((doc, _)) = &active {
            if let Some(i) = additions.iter().position(|e| &e.document == doc) {
                // Consider the active book before the registration batch fills.
                additions[..=i].rotate_right(1);
            }
        }
        for entry in additions {
            let Some(book) = &entry.book else {
                accepted.push(entry);
                continue;
            };
            if self.local.deferred.contains_key(&book.library) {
                accepted.push(entry);
                continue;
            }
            let doc = &entry.document;
            let pending = self.local.books.get_mut(doc).ok_or_else(invalid)?;
            if pending.target.is_some() || pending.joined.is_some() {
                continue;
            }
            let log = pending.log.as_ref().ok_or_else(invalid)?;
            let first = pending.upload.take().ok_or_else(invalid)?;
            if let Some(receipt) = ready.remove(doc) {
                match registration.include(&receipt, log, &entry) {
                    Ok(true) => {
                        staging.ready.insert(doc.clone(), receipt);
                        accepted.push(entry);
                        continue;
                    }
                    Ok(false) => (), // A later metadata save needs its own receipt.
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        staging.ready.insert(doc.clone(), receipt);
                        continue;
                    }
                    Err(e) => {
                        staging.failed(doc.clone(), e);
                        continue;
                    }
                }
            }
            let live = active
                .as_ref()
                .filter(|(id, _)| id == doc)
                .map(|(_, until)| *until);
            if !staging.can_enqueue(doc, live.is_some(), ready.len())
                || staging
                    .failed
                    .get(doc)
                    .is_some_and(|(until, _)| *until > now)
            {
                continue;
            }
            let (root, signal) = {
                let clients = registry.lock().unwrap();
                let (_, root) = clients.get("").ok_or_else(invalid)?;
                let Some((_, signal)) = clients
                    .get(doc)
                    .filter(|(scope, signal)| *scope == book.library && !signal.hidden())
                else {
                    continue;
                };
                (root.clone(), signal.clone())
            };
            let visible = signal.clone();
            let upload = self.relay.stage_book(
                move || {
                    if visible.hidden() {
                        return Err(io::ErrorKind::WouldBlock.into());
                    }
                    Ok(root.directory.lock().unwrap().clone())
                },
                log.clone(),
                &entry,
                first,
            )?;
            staging.enqueue(InitialUpload {
                doc: doc.clone(),
                live,
                started: false,
                signal: signal.clone(),
                transfer: Box::pin(async move {
                    let priority = if live.is_some() {
                        relay::Priority::Live
                    } else {
                        relay::Priority::Backfill
                    };
                    let _slot = priority.acquire().await;
                    let mark = signal.mark_transfer().await;
                    let result = upload.await;
                    signal.finish_transfer(mark, result.is_ok());
                    result
                }),
            });
        }
        Ok((accepted, registration))
    }
}

#[test]
fn directory_tracks_confirmed_opens_without_replaying_page_turns() -> io::Result<()> {
    use serde_json::{json, Value};
    let path = tempfile::tempdir()?;
    let scope = "01".repeat(16);
    let log = Arc::new(Mutex::new(Journal::open(
        path.path(),
        Vault::new(&[1; 16], &[2; 32]).unwrap(),
    )?));
    let save = |meta: &Value, confirm: bool| -> io::Result<String> {
        let mut h = log.lock().unwrap();
        h.capture(
            &scope,
            [Ok(("metadata".into(), serde_json::to_vec(meta)?))],
            || Ok(()),
        )?;
        if confirm {
            let inventory = h.inventory();
            h.confirm(&inventory)?;
        }
        Ok(h.latest_save("metadata").unwrap())
    };
    let mut meta = json!({
        "type":"DocumentType","parent":"","visibleName":"First","lastOpened":"10","lastOpenedPage":0
    });
    let key = Book {
        library: scope.clone(),
        key: "02".repeat(32),
        revision: save(&meta, true)?,
        kind: "notebook".into(),
    };
    let mut entry = Entry {
        document: "00000000-1111-2222-3333-444444444444".into(),
        metadata: meta.to_string(),
        excluded: false,
        trashed_by: BTreeSet::new(),
        book: Some(key.clone()),
        indexed: None,
    };
    let mut book = OpenBook::new(&key, &log);
    let mut folders = BTreeSet::from([String::new()]);
    assert!(!book.refresh(&mut entry, &folders)?);
    meta["lastOpened"] = "100".into();
    let open = save(&meta, false)?;
    assert!(!book.refresh(&mut entry, &folders)?);
    {
        let mut h = log.lock().unwrap();
        let inventory = h.inventory();
        h.confirm(&inventory)?;
    }
    let mut future = Entry {
        indexed: Some("ff".repeat(32)),
        ..entry.clone()
    };
    {
        let _busy = log.lock().unwrap();
        assert_eq!(
            book.refresh(&mut entry, &folders).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
    }
    assert!(!book.refresh(&mut future, &folders)?);
    assert!(book.refresh(&mut entry, &folders)?);
    assert_eq!(entry.indexed, Some(open.clone()));
    assert_eq!(serde_json::from_str::<Value>(&entry.metadata)?, meta);
    assert!(!book.refresh(&mut entry, &folders)?);
    // A cold poll sees page positions and a late copy with a stale clock.
    for page in 1..16 {
        meta["lastOpenedPage"] = page.into();
        save(&meta, true)?;
    }
    meta["lastOpened"] = "20".into();
    save(&meta, true)?;
    let mut book = OpenBook::new(&key, &log);
    assert!(!book.refresh(&mut entry, &folders)?);
    assert!(!book.refresh(&mut entry, &folders)?);
    assert_eq!(entry.indexed, Some(open));
    // A newer directory-only visit survives a delayed tablet rename and move.
    let mut shown: Value = serde_json::from_str(&entry.metadata)?;
    shown["lastOpened"] = "200".into();
    entry.metadata = shown.to_string();
    let folder = "00000000-1111-2222-3333-444444444445";
    meta["parent"] = folder.into();
    meta["visibleName"] = "Second".into();
    meta["pinned"] = true.into();
    save(&meta, true)?;
    assert!(!book.refresh(&mut entry, &folders)?);
    folders.insert(folder.into());
    assert!(book.refresh(&mut entry, &folders)?);
    let mut shown: Value = serde_json::from_str(&entry.metadata)?;
    assert_eq!(shown["lastOpened"], "200");
    assert_eq!(shown["parent"], folder);
    assert_eq!(shown["visibleName"], "Second");
    assert_eq!(shown["pinned"], true);
    // Two renames cancel. A stale peer must still see an advanced pin.
    meta["visibleName"] = "Intermediate".into();
    save(&meta, true)?;
    meta["visibleName"] = "Second".into();
    let renamed = save(&meta, true)?;
    assert!(book.refresh(&mut entry, &folders)?);
    assert_eq!(entry.indexed, Some(renamed));
    assert!(!book.refresh(&mut entry, &folders)?);
    meta["lastOpened"] = "300".into();
    meta["lastOpenedPage"] = 1.into();
    save(&meta, true)?;
    assert!(book.refresh(&mut entry, &folders)?);
    shown["lastOpened"] = "300".into();
    assert_eq!(serde_json::from_str::<Value>(&entry.metadata)?, shown);
    assert!(!book.refresh(&mut entry, &folders)?);
    Ok(())
}

#[tokio::test]
async fn initial_transfers_are_bounded_and_cancel_with_their_writer() {
    use futures_util::FutureExt;
    let mut staging = Staging::default();
    let dir = tempfile::tempdir().unwrap();
    let journal = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap()).unwrap();
    let (tx, mut starts) = tokio::sync::mpsc::unbounded_channel();
    let mut gates = BTreeMap::new();
    for name in ["a", "b", "c", "d"] {
        let tx = tx.clone();
        let (release, wait) = tokio::sync::oneshot::channel::<()>();
        gates.insert(name, release);
        staging.queue.push_back(InitialUpload {
            doc: name.into(),
            live: None,
            started: false,
            signal: relay::Signal::new(&journal),
            transfer: Box::pin(async move {
                tx.send(name).unwrap();
                wait.await.unwrap();
                Err(io::ErrorKind::WouldBlock.into())
            }),
        });
    }
    assert!(staging.drive().now_or_never().is_none());
    assert_eq!(starts.try_recv().unwrap(), "a");
    assert_eq!(starts.try_recv().unwrap(), "b");
    assert!(starts.try_recv().is_err());
    // The first upload stays alive across polls. Its peer's failure
    // yields a transfer slot immediately, with only that peer backed off.
    gates.remove("b").unwrap().send(()).unwrap();
    assert!(staging.drive().now_or_never().is_none());
    assert_eq!(starts.try_recv().unwrap(), "c");
    assert!(starts.try_recv().is_err());
    assert_eq!(staging.cursor, "c");
    assert_eq!(staging.failed.len(), 1);
    assert!(staging.failed["b"].0 > tokio::time::Instant::now());
    staging.queue.retain(|job| job.doc != "a");
    assert!(gates.remove("a").unwrap().send(()).is_err());
    drop(staging);
    assert!(gates.into_values().all(|gate| gate.send(()).is_err()));
}

#[tokio::test]
async fn newest_registration_passes_only_unadmitted_waiters() -> io::Result<()> {
    use futures_util::FutureExt;
    let dir = tempfile::tempdir()?;
    let journal = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let slots = Arc::new(tokio::sync::Semaphore::new(1));
    let enqueue = |staging: &mut Staging, doc: &str, live| {
        let signal = relay::Signal::new(&journal);
        let slots = slots.clone();
        let (finish, wait) = tokio::sync::oneshot::channel::<()>();
        staging.enqueue(InitialUpload {
            doc: doc.into(),
            live,
            started: false,
            signal: signal.clone(),
            transfer: Box::pin(async move {
                let _slot = slots.acquire().await.unwrap();
                let mark = signal.mark_transfer().await;
                wait.await.unwrap();
                signal.finish_transfer(mark, false);
                Err(io::ErrorKind::WouldBlock.into())
            }),
        });
        finish
    };
    let mut staging = Staging::default();
    let a = enqueue(&mut staging, "a", None);
    let waiting_b = enqueue(&mut staging, "b", None);
    let c = enqueue(&mut staging, "c", None);
    assert!(staging.drive().now_or_never().is_none());
    assert!(staging.queue[0].signal.transferring());
    assert!(staging.queue[1].started && !staging.queue[1].signal.transferring());
    assert!(!staging.queue[2].started);

    // A newer save of X must keep its place. Editing B supersedes X
    // and the original wait for B, with no effect on admitted A.
    let first = std::time::Instant::now();
    let second = first + Duration::from_secs(1);
    let third = second + Duration::from_secs(1);
    let full = Registration::LIMIT - staging.queue.len();
    assert!(!staging.can_enqueue("a", true, full));
    assert!(!staging.can_enqueue("b", false, full));
    assert!(staging.can_enqueue("b", true, full));
    assert!(!staging.can_enqueue("x", true, full));
    assert!(staging.can_enqueue("x", true, full - 1));
    let x = enqueue(&mut staging, "x", Some(first));
    assert!(staging.drive().now_or_never().is_none());
    assert_eq!(staging.cursor, "b");
    assert!(!staging.promote("x", second));
    assert!(staging.can_enqueue("new", true, full - 1));
    assert!(!staging.can_enqueue("new", false, full - 1));
    assert!(staging.promote("b", second));
    let b = enqueue(&mut staging, "b", Some(second));
    assert!(x.is_closed() && waiting_b.is_closed());
    slots.add_permits(1);
    assert!(staging.drive().now_or_never().is_none());
    assert_eq!(staging.queue[0].doc, "b");
    assert!(staging.queue[0].signal.transferring());
    assert!(!staging.promote("x", third));

    // An ordinary completion must still advance C while B is in flight.
    a.send(()).unwrap();
    assert!(staging.drive().now_or_never().is_none());
    assert_eq!(staging.cursor, "c");
    assert!(staging.queue[1].signal.transferring());
    b.send(()).unwrap();
    assert!(staging.drive().now_or_never().is_none());
    assert!(!staging.promote("b", second));
    assert!(staging.promote("x", third));
    assert!(!c.is_closed());

    Ok(())
}

#[test]
fn registration_retries_rotate_across_editor_and_stock() {
    let entry = |id: &str| Entry {
        document: id.into(),
        metadata: String::new(),
        excluded: false,
        trashed_by: BTreeSet::new(),
        book: Some(Book {
            library: String::new(),
            key: String::new(),
            revision: String::new(),
            kind: "notebook".into(),
        }),
        indexed: None,
    };
    // Two editor uploads were denied. A stock book sorts before both.
    let candidates = ["b", "c", "a"].map(entry);
    let mut after = String::from("c");
    for expected in ["a", "b", "c", "a"] {
        let mut next = candidates.to_vec();
        registration_order(&mut next, &after);
        assert_eq!(next.len(), 3);
        assert_eq!(next[0].document, expected);
        after = next.remove(0).document;
    }
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn extended_child_key_keeps_local_edits_and_allows_folder_refresh() -> io::Result<()> {
    use std::sync::atomic::{AtomicBool, Ordering};
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let sync = Arc::new(serde_json::from_value::<relay::Connection>(
        serde_json::json!({
            "relay":format!("http://{}", listener.local_addr()?), "token":format!("che_{}", "1".repeat(64)), "replica":"2".repeat(32)
        }),
    )?);
    let mut dir = Key {
        library: "a".repeat(32),
        key: "b".repeat(64),
        from: "c".repeat(64),
        pins: None,
    }
    .open(
        &sync,
        &tmp.path().canonicalize()?,
        &live.path().canonicalize()?,
    )?;
    let state = AppState {
        store: crate::store::Store::new(live.path().canonicalize()?),
        dbus: None,
        events: tokio::sync::broadcast::channel(1).0,
        firmware: String::new(),
        model: String::new(),
    };
    let doc = "00000000-1111-2222-3333-444444444444";
    let folder = "00000000-1111-2222-3333-444444444445";
    let scope = "01".repeat(16);
    let path = dir.path.join(&scope);
    Home::Library(&dir.home).prepare(&path)?;
    let key = "02".repeat(32);
    let mut log = Journal::open(&path, Vault::from_hex(&scope, &key).unwrap())?;
    let metadata = r#"{"type":"DocumentType","parent":"","visibleName":"Book"}"#;
    log.capture(
        &scope,
        [
            Ok(("document".into(), doc.as_bytes().to_vec())),
            Ok((
                "content".into(),
                format!(r#"{{"fileType":"notebook","pages":["{doc}"]}}"#).into_bytes(),
            )),
            Ok(("metadata".into(), metadata.as_bytes().to_vec())),
        ],
        || Ok(()),
    )?;
    let revision = log.initial().unwrap().to_owned();
    let mut inventory = log.inventory();
    log.confirm(&inventory)?;
    let next = format!("{key}.{}{}", inventory.tag, "03".repeat(32));
    inventory.generation = 1;
    let writer = relay::Relay::book_writer(&dir.relay.writer, &scope, false);
    log.attach(&writer, Provenance::Editor, None)?;
    log.capture(
        &writer,
        [Ok((
            "metadata".into(),
            metadata.replace("Book", "Local").into_bytes(),
        ))],
        || Ok(()),
    )?;
    let pending = log.head(&writer).unwrap();
    let edit = log.latest_save("metadata").unwrap();
    let prior = Book {
        library: scope.clone(),
        key: key.clone(),
        revision,
        kind: "notebook".into(),
    };
    let log = Arc::new(Mutex::new(log));
    let mut open = OpenBook::new(&prior, &log);
    open.task = Some(tokio::spawn(async move {
        std::future::pending::<()>().await;
        drop(log);
    }));
    dir.opened.insert(doc.into(), Some(open));
    // The upload completed before sleep but the next survey has not
    // cleared the reservation for this original tablet book yet.
    dir.local.deferred.insert(scope.clone(), 10);

    let entries = serde_json::to_vec(&serde_json::json!([
        {"document": doc, "metadata": metadata, "book": Book {key: next.clone(), ..prior}},
        {"document": folder, "metadata": r#"{"visibleName":"Work","type":"CollectionType","parent":""}"#}
    ]))?;
    let root = Arc::get_mut(&mut dir.journal).unwrap().get_mut().unwrap();
    root.capture(&dir.library, [Ok(("directory".into(), entries))], || Ok(()))?;
    let pin = root.head(&dir.library).unwrap();
    root.confirm(&root.inventory())?;
    dir.refresh(&pin, &sync, &state, &Registry::default(), false, true)
        .await?;
    assert!(live.path().join(format!("{folder}.metadata")).exists());
    while dir.opening.jobs.contains_key(doc) {
        tokio::time::timeout(Duration::from_secs(2), dir.opening.completed.notified()).await?;
        dir.refresh(&pin, &sync, &state, &Registry::default(), false, true)
            .await?;
    }
    assert_eq!(dir.reopening[doc].key, next);
    // Even while waiting for proof, never accept a different registration.
    let original = dir.reopening[doc].revision.clone();
    dir.reopening.get_mut(doc).unwrap().revision = "f".repeat(64);
    assert!(dir.entries(&pin).is_err());
    dir.reopening.get_mut(doc).unwrap().revision = original;
    let saved = Journal::open(&path, Vault::from_hex(&scope, &next).unwrap())?;
    assert!(saved.awaiting_key());
    assert!(saved.observed(&writer, &pending));
    let (original, objects) = saved.package(&dir.reopening[doc].revision)?;
    let rotated = saved
        .log()
        .reseal(&[9; 32], 1, &original, &objects)
        .map_err(io::Error::other)?;
    assert!(rotated.objects.is_empty());
    drop(saved);
    // The old journal is still readable until the verified exchange.
    let saved = Journal::open(&path, Vault::from_hex(&scope, &key).unwrap())?;
    assert_eq!(
        saved.read(&pending, "metadata")?.unwrap(),
        metadata.replace("Book", "Local").as_bytes()
    );
    drop(saved);

    // Retry a failed rotation proof without losing the local suffix.
    let first = Arc::new(AtomicBool::new(true));
    let route = axum::routing::get(move || {
        let fail = first.swap(false, Ordering::Relaxed);
        let body = inventory.clone();
        async move {
            if fail {
                return Err(axum::http::StatusCode::BAD_GATEWAY);
            }
            Ok(axum::Json(body))
        }
    });
    let app = axum::Router::new()
        .route(&format!("/api/encrypted/v3/{scope}/inventory"), route)
        .route(
            &format!("/api/encrypted/v3/{scope}/read"),
            axum::routing::post(move || {
                let save = rotated.save.clone();
                async move { axum::Json(serde_json::json!({"saves":[save], "more":false})) }
            }),
        )
        .route(
            "/api/encrypted/v3/import",
            axum::routing::get(|| async {
                axum::Json(serde_json::json!({"rows":[], "next":null}))
            }),
        );
    let server = tokio::spawn(async move { axum::serve(listener, app).await });
    dir.window.connected(false);
    let registry = Registry::default();
    tokio::time::timeout(Duration::from_secs(10), async {
        while !dir.opened.contains_key(doc) {
            dir.refresh(&pin, &sync, &state, &registry, false, true)
                .await?;
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        Ok::<_, io::Error>(())
    })
    .await??;
    server.abort();
    assert!(!dir.reopening.contains_key(doc));
    let open = dir.opened.remove(doc).unwrap().unwrap();
    assert_eq!(open.key.key, next);
    open.task.unwrap().abort();
    let saved = open.journal.lock().unwrap();
    assert!(!saved.awaiting_key());
    assert!(saved.contains(&edit));
    assert!(saved.unpublished(&writer));
    let resumed = saved.head(&writer).unwrap();
    assert_eq!(
        saved.read(&resumed, "metadata")?.unwrap(),
        metadata.replace("Book", "Local").as_bytes()
    );
    Ok(())
}

#[test]
fn directory_cache_requires_exact_bytes_and_a_successful_decode() -> io::Result<()> {
    let mut cache = DecodedEntries::default();
    let accept = |_: &[u8]| Ok(Vec::new());
    let reject = |_: &[u8]| Err(invalid());
    let hit = |_: &[u8]| panic!("repeated decoding");
    cache.load(vec![1], accept)?;
    cache.load(vec![1], hit)?;
    assert!(cache.load(vec![2], reject).is_err());
    assert!(cache.load(vec![2], reject).is_err());
    cache.load(vec![2], accept)?;
    cache.load(vec![2], hit)?;
    assert!(cache.load(vec![1], reject).is_err());
    assert!(cache.0.is_none());
    let mut large = Vec::with_capacity(DecodedEntries::MAX_BYTES + 1);
    large.push(3);
    cache.load(large, accept)?;
    assert!(cache.load(vec![3], reject).is_err());
    Ok(())
}

#[tokio::test]
async fn failed_renewal_is_transient_and_bound_to_its_request() -> io::Result<()> {
    let root = tempfile::tempdir()?;
    let path = root.path().join("scope");
    std::fs::create_dir(&path)?;
    let mut entry = Entry {
        document: "doc".into(),
        metadata: String::new(),
        excluded: false,
        trashed_by: BTreeSet::new(),
        book: Some(Book {
            library: "scope".into(),
            key: "old".into(),
            revision: "anchor".into(),
            kind: "notebook".into(),
        }),
        indexed: None,
    };
    let mut failed = FailedRenewal::watch(&entry, root.path(), false, async { Err(invalid()) });
    entry.book.as_mut().unwrap().key = "next".into();
    let (error, retry) = (&mut failed.task).await?;
    assert!(error.is_err());
    assert!(!failed.transferring());
    let mut retry = retry.unwrap();
    assert!(!retry.unchanged(&entry, root.path(), false));
    entry.book.as_mut().unwrap().key = "old".into();
    assert!(retry.unchanged(&entry, root.path(), false));
    assert!(!retry.unchanged(&entry, root.path(), true));
    entry.indexed = Some("next".into());
    assert!(!retry.unchanged(&entry, root.path(), false));
    entry.indexed = None;
    let saved = retry.retry;
    retry.retry = std::time::Instant::now();
    assert!(retry.same_input(&entry, root.path(), false));
    assert!(!retry.unchanged(&entry, root.path(), false));
    retry.retry = saved;
    std::fs::rename(&path, root.path().join("previous"))?;
    std::fs::create_dir(&path)?;
    assert!(!retry.unchanged(&entry, root.path(), false));
    let ready = FailedRenewal::watch(&entry, root.path(), false, async { Ok(None) });
    let (result, retry) = ready.task.await?;
    assert!(result.is_ok() && retry.is_none());
    Ok(())
}

#[test]
fn failed_open_retries_new_input_and_rechecks_unchanged_journals() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("journal");
    std::fs::create_dir(&root)?;
    let book = Book {
        library: "a".repeat(32),
        key: "b".repeat(64),
        revision: "c".repeat(64),
        kind: "notebook".into(),
    };
    let failure = || FailedOpen::new(Some(&book), &root, &invalid(), None).unwrap();
    // A pending registration has its own independent retry. A changed
    // state or log clears it even if the directory itself is unchanged.
    let mut pending = FailedOpen::new(None, &root, &invalid(), None).unwrap();
    assert!(FailedOpen::prior(Some(&pending), None, &root).is_err());
    assert!(FailedOpen::prior(Some(&pending), Some(&book), &root)?.is_none());
    let probe = FileStamp::from_metadata(&tmp.path().metadata()?).unwrap();
    pending.stamp.1 = Some(probe.clone());
    assert!(FailedOpen::prior(Some(&pending), None, &root)?.is_none());
    pending.stamp.1 = None;
    pending.stamp.2 = Some(probe);
    assert!(FailedOpen::prior(Some(&pending), None, &root)?.is_none());
    let mut failed = failure();
    assert!(FailedOpen::prior(Some(&failed), Some(&book), &root).is_err());
    let mut next = book.clone();
    next.key = "d".repeat(64);
    assert!(FailedOpen::prior(Some(&failed), Some(&next), &root)?.is_none());
    std::fs::rename(&root, tmp.path().join("previous"))?;
    std::fs::create_dir(&root)?;
    assert!(FailedOpen::prior(Some(&failed), Some(&book), &root)?.is_none());
    failed = failure();
    assert_eq!(failed.delay, Duration::from_secs(120));
    for expected in [240, 480, 600, 600] {
        failed.retry = std::time::Instant::now();
        let prior = FailedOpen::prior(Some(&failed), Some(&book), &root)?;
        failed = FailedOpen::new(Some(&book), &root, &invalid(), prior).unwrap();
        assert_eq!(failed.delay, Duration::from_secs(expected));
    }
    failed.retry = std::time::Instant::now();
    let prior = FailedOpen::prior(Some(&failed), Some(&book), &root)?;
    for (e, seconds) in [
        (io::Error::other("Invalid encrypted object"), 120),
        (io::Error::other("Invalid installed membership"), 120),
        (io::Error::other("Missing original tablet journal"), 120),
        (io::Error::other("Unknown reason"), 30),
    ] {
        let next = FailedOpen::new(Some(&book), &root, &e, prior).unwrap();
        assert_eq!(next.delay, Duration::from_secs(seconds));
    }
    for kind in [io::ErrorKind::WouldBlock, io::ErrorKind::NotFound] {
        assert!(FailedOpen::new(Some(&book), &root, &kind.into(), prior).is_none());
    }
    Ok(())
}

#[tokio::test]
async fn internal_openings_batch_stock_until_a_deadline_or_the_final_reader() {
    use tokio::time::Instant;
    let mut openings = Openings::<()>::new();
    let now = Instant::now();
    openings.jobs.insert("last".into(), None);
    openings.resuming = true;
    assert!(!openings.defer_stock("a", false, now));
    openings.stock_attempted("a", now);
    for ms in [0, 100, 800, 1999] {
        assert!(openings.defer_stock("a", false, now + Duration::from_millis(ms)));
    }
    assert!(!openings.defer_stock("a", false, now + Duration::from_secs(2)));
    assert!(!openings.defer_stock("b", false, now));
    assert!(!openings.defer_stock("a", true, now));
    openings.resuming = false;
    assert!(!openings.defer_stock("a", false, now));
    openings.resuming = true;
    assert!(openings.defer_stock("a", false, now));
    openings.stock_batch.as_mut().unwrap().until = now;
    tokio::time::timeout(Duration::from_secs(1), openings.ready(|| None))
        .await
        .unwrap();
    assert!(!openings.stock_batch.as_ref().unwrap().deferred);
    openings.stock_attempted("a", now);
    openings.finish();
    assert!(openings.jobs.is_empty());
    assert!(!openings.defer_stock("a", false, now));
}

#[tokio::test]
async fn cold_open_does_not_block_other_books_or_admit_stale_results() -> io::Result<()> {
    let book = Book {
        library: "a".repeat(32),
        key: "b".repeat(64),
        revision: "c".repeat(64),
        kind: "notebook".into(),
    };
    let mut reads = Openings::new();
    reads.begin(None);
    let (finish, pending) = std::sync::mpsc::channel();
    let cold = reads
        .read("cold", &book, true, move || {
            pending.recv_timeout(Duration::from_secs(5)).unwrap()
        })
        .await;
    assert_eq!(cold.unwrap_err().kind(), io::ErrorKind::WouldBlock);
    // A second pass must neither enqueue a duplicate nor wait for it.
    let duplicate = reads
        .read("cold", &book, true, || panic!("duplicate open"))
        .await;
    assert_eq!(duplicate.unwrap_err().kind(), io::ErrorKind::WouldBlock);
    assert_eq!(reads.slots.available_permits(), 1);

    // The first blocked read consumed the whole pass allowance.
    reads.deadline = tokio::time::Instant::now();
    let other = reads.read("other", &book, true, || 42).await;
    assert_eq!(other.unwrap_err().kind(), io::ErrorKind::WouldBlock);
    tokio::time::timeout(Duration::from_secs(2), reads.completed.notified()).await?;
    assert_eq!(reads.slots.available_permits(), 0);
    let value = reads
        .read("other", &book, true, || panic!("duplicate open"))
        .await?;
    assert_eq!(value, 42);
    finish.send(1).unwrap();
    tokio::time::timeout(Duration::from_secs(2), reads.completed.notified()).await?;
    let mut rotated = book.clone();
    rotated.key = "d".repeat(64);
    let current = reads.read("cold", &rotated, true, || 2).await;
    assert_eq!(current.unwrap_err().kind(), io::ErrorKind::WouldBlock);
    tokio::time::timeout(Duration::from_secs(2), reads.completed.notified()).await?;
    let value = reads
        .read("cold", &rotated, true, || panic!("duplicate open"))
        .await?;
    assert_eq!(value, 2);
    assert!(reads.jobs.is_empty());
    Ok(())
}

#[test]
fn fresh_transfer_does_not_depend_on_waiters_in_the_local_replay_queue() {
    use relay::Priority::{Backfill, Live};
    let mut reads = Openings::<u8>::new();
    let mut entry = Entry {
        document: "original".into(),
        metadata: String::new(),
        excluded: false,
        trashed_by: BTreeSet::new(),
        indexed: None,
        book: Some(Book {
            library: "a".repeat(32),
            key: "b".repeat(64),
            revision: "c".repeat(64),
            kind: "notebook".into(),
        }),
    };
    reads.listed("startup", &[entry.clone()]);
    assert_eq!(reads.priority("original"), Backfill);
    let original = entry.clone();
    entry.document = "fresh".into();
    reads.listed("added", &[original.clone(), entry.clone()]);
    assert_eq!(reads.priority("original"), Backfill);
    let mut hidden = entry.clone();
    hidden.document = "hidden".into();
    hidden.excluded = true;
    let mut sibling = entry.clone();
    sibling.document = "sibling".into();
    reads.listed("more", &[hidden, sibling, entry.clone(), original.clone()]);
    assert_eq!(reads.priority("sibling"), Live);
    assert_eq!(reads.priority("sibling"), Backfill);
    reads.listed("renamed", &[entry.clone(), original.clone()]);
    assert_eq!(reads.priority("hidden"), Backfill);
    assert_eq!(reads.priority("fresh"), Live);
    assert_eq!(reads.priority("fresh"), Backfill);
    reads.listed("again", &[entry, original]);
    assert_eq!(reads.priority("fresh"), Backfill);
    reads.begin(Some(Activity {
        document: "original".into(),
        key: "original".into(),
        until: std::time::Instant::now() + Duration::from_secs(2),
    }));
    assert_eq!(reads.priority("original"), Live);
}

#[tokio::test]
async fn newly_listed_book_gets_the_next_cold_read_without_starving_the_queue() -> io::Result<()> {
    let entry = |id: &str| Entry {
        document: id.into(),
        metadata: String::new(),
        excluded: false,
        trashed_by: BTreeSet::new(),
        indexed: None,
        book: Some(Book {
            library: id.into(),
            key: "b".repeat(64),
            revision: "c".repeat(64),
            kind: "notebook".into(),
        }),
    };
    let mut reads = Openings::<u8>::new();
    let busy = reads.slots.clone().try_acquire_owned().unwrap();
    let other = reads.slots.clone().try_acquire_owned().unwrap();
    let mut entries = vec![entry("a"), entry("b"), entry("c")];
    reads.listed("startup", &entries);
    for e in &entries {
        assert!(reads
            .request(&e.document, Some((e.book.as_ref().unwrap(), true)), || 0)
            .is_err());
    }
    assert_eq!(reads.waiting, ["a", "b", "c"]);
    entries.push(entry("new"));
    reads.listed("added", &entries);
    reads.begin(None);
    let new = entries.last().unwrap().book.clone().unwrap();
    assert!(reads.request("new", Some((&new, true)), || 1).is_err());
    drop(other);
    let Replay::Running(task) = reads.request("new", Some((&new, true)), || 2)? else {
        panic!("expected a new read")
    };
    assert_eq!(task.await?.1, 2);
    // A second directory update and a retry cannot jump the same older book.
    reads.jobs.remove("new");
    entries.push(entry("another"));
    reads.listed("again", &entries);
    assert!(reads
        .request(
            "another",
            Some((entries.last().unwrap().book.as_ref().unwrap(), true)),
            || 3
        )
        .is_err());
    assert!(reads.request("new", Some((&new, true)), || 4).is_err());
    assert_eq!(reads.waiting, ["a", "b", "c", "another", "new"]);
    drop(busy);
    Ok(())
}

#[tokio::test]
async fn cold_open_prioritizes_waiting_books_over_retries() -> io::Result<()> {
    let book = Book {
        library: "a".repeat(32),
        key: "b".repeat(64),
        revision: "c".repeat(64),
        kind: "notebook".into(),
    };
    let mut reads = Openings::new();
    let (finish, pending) = std::sync::mpsc::channel();
    let pending = Arc::new(Mutex::new(pending));
    // The deadline has expired. Even completed reads must keep their
    // permit until the directory can check the result.
    for doc in ["a", "b", "c", "d"] {
        let first = if doc == "b" {
            let gate = pending.clone();
            reads
                .read(doc, &book, true, move || {
                    gate.lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(5))
                        .unwrap()
                })
                .await
        } else {
            reads.read(doc, &book, true, move || doc).await
        };
        assert_eq!(first.unwrap_err().kind(), io::ErrorKind::WouldBlock);
    }
    reads.finish();
    tokio::time::timeout(Duration::from_secs(2), reads.completed.notified()).await?;
    assert_eq!(reads.waiting, ["c", "d"]);
    assert_eq!(reads.read("a", &book, true, || panic!()).await?, "a");
    for doc in ["c", "d"] {
        let result = reads.read(doc, &book, true, move || doc).await;
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::WouldBlock);
    }
    // A just-completed, still-held book must not pass D.
    let again = reads.read("a", &book, true, || panic!()).await;
    assert_eq!(again.unwrap_err().kind(), io::ErrorKind::WouldBlock);
    assert_eq!(reads.waiting, ["d", "a"]);
    finish.send("b").unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while reads.read("b", &book, true, || panic!()).await.is_err() {
            reads.completed.notified().await;
        }
    })
    .await?;
    let next = reads.read("d", &book, true, || "d").await;
    assert_eq!(next.unwrap_err().kind(), io::ErrorKind::WouldBlock);
    assert!(reads.jobs["d"].is_some());
    assert_eq!(reads.waiting, ["a"]);
    reads.resuming = true;
    assert!(!reads.requested_now("b"));
    assert!(reads.requested_now("d"));
    let held = reads.read("b", &book, true, || panic!()).await;
    assert_eq!(held.unwrap_err().kind(), io::ErrorKind::WouldBlock);
    assert!(!reads.jobs.contains_key("b"));
    assert_eq!(reads.waiting, ["a"]);
    reads.resuming = false;
    assert!(reads.requested_now("b"));
    reads.begin(None);
    reads.finish();
    assert!(reads.jobs.is_empty());
    assert!(reads.waiting.is_empty());
    Ok(())
}

#[tokio::test]
async fn pending_replay_shares_the_queue_and_drops_ineligible_results() -> io::Result<()> {
    let mut reads = Openings::new();
    let (release, gate) = std::sync::mpsc::channel();
    let pending = reads.pending("old", move || {
        gate.recv_timeout(Duration::from_secs(5)).unwrap()
    });
    assert_eq!(pending.unwrap_err().kind(), io::ErrorKind::WouldBlock);
    assert_eq!(reads.slots.available_permits(), 1);
    let book = Book {
        library: "a".repeat(32),
        key: "b".repeat(64),
        revision: "c".repeat(64),
        kind: "notebook".into(),
    };
    let other = reads.read("listed", &book, true, || 42).await;
    assert_eq!(other.unwrap_err().kind(), io::ErrorKind::WouldBlock);
    tokio::time::timeout(Duration::from_secs(2), reads.completed.notified()).await?;
    assert_eq!(reads.slots.available_permits(), 0);
    assert_eq!(reads.read("listed", &book, true, || panic!()).await?, 42);
    reads.begin(None);
    reads.resuming = true;
    let duplicate = reads.pending("old", || panic!("duplicate replay"));
    assert_eq!(duplicate.unwrap_err().kind(), io::ErrorKind::WouldBlock);
    release.send(7).unwrap();
    tokio::time::timeout(Duration::from_secs(2), reads.completed.notified()).await?;
    assert_eq!(reads.pending("old", || panic!())?, 7);
    assert_eq!(reads.slots.available_permits(), 2);
    reads.resuming = false;
    assert!(reads.pending("hidden", || 9).is_err());
    tokio::time::timeout(Duration::from_secs(2), reads.completed.notified()).await?;
    // Discovery did not request this book again.
    reads.begin(None);
    reads.finish();
    assert!(!reads.jobs.contains_key("hidden"));
    assert_eq!(reads.slots.available_permits(), 2);
    Ok(())
}

#[test]
fn active_replay_key_tracks_the_current_registration() {
    assert_eq!(replay_key("doc", None, None), None);
    assert_eq!(replay_key("doc", Some("remote"), None), Some("doc"));
    assert_eq!(replay_key("doc", None, Some("draft")), Some("draft"));
    assert_eq!(replay_key("doc", Some("draft"), Some("draft")), Some("doc"));
    assert_eq!(
        replay_key("doc", Some("remote"), Some("draft")),
        Some("draft")
    );
}

#[tokio::test]
async fn active_request_takes_the_spare_permit_without_spinning_or_losing_fifo() -> io::Result<()> {
    use futures_util::FutureExt;

    let mut reads = Openings::<u8>::new();
    let slow = reads.slots.clone().try_acquire_owned().unwrap();
    let second = reads.slots.clone().try_acquire_owned().unwrap();
    for id in ["a", "b", "active", "c"] {
        assert!(reads.pending(id, || panic!()).is_err());
    }
    reads.finish();
    drop(second);

    let hint = |until| {
        Some(Activity {
            document: "native".to_owned(),
            key: "active".to_owned(),
            until,
        })
    };
    let later = || std::time::Instant::now() + Duration::from_secs(10);
    let earlier = std::time::Instant::now() - Duration::from_secs(1);
    reads.begin(hint(earlier));
    assert_eq!(reads.waiting, ["active", "a", "b", "c"]);
    reads.begin(hint(earlier));
    assert!(reads.active.is_none());
    reads.begin(hint(later()));
    for id in ["a", "b", "active", "c"] {
        assert!(reads.pending(id, || 7).is_err());
    }
    reads.finish();
    assert_eq!(reads.waiting, ["a", "b", "c"]);
    tokio::time::timeout(Duration::from_secs(2), reads.ready(|| None)).await?;
    reads.begin(hint(later()));
    assert_eq!(reads.pending("active", || panic!())?, 7);
    for id in ["a", "b", "c"] {
        assert!(reads.pending(id, || panic!()).is_err());
    }
    reads.finish();
    assert_eq!(reads.slots.available_permits(), 1);
    assert_eq!(reads.waiting, ["a", "b", "c"]);
    assert!(reads.ready(|| None).now_or_never().is_none());

    // Expiry alone must resume the queue, even with no completion from slow.
    reads.active.as_mut().unwrap().until = std::time::Instant::now();
    assert!(tokio::time::timeout(
        Duration::from_millis(20),
        reads.ready(|| Some(("native".into(), later())))
    )
    .await
    .is_err());
    assert!(reads.active.as_ref().unwrap().until > std::time::Instant::now());
    reads.active.as_mut().unwrap().until = std::time::Instant::now();
    tokio::time::timeout(Duration::from_secs(2), reads.ready(|| None)).await?;
    assert!(reads.active.is_none());
    assert!(reads.ready(|| None).now_or_never().is_none());
    reads.begin(None);
    assert!(reads.pending("a", || 8).is_err());
    assert_eq!(reads.waiting, ["b", "c"]);
    tokio::time::timeout(Duration::from_secs(2), reads.ready(|| None)).await?;
    assert_eq!(reads.pending("a", || panic!())?, 8);
    drop(slow);
    Ok(())
}
