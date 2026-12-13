//! The directory is a small encrypted journal. Each book runs the same
//! capture and exchange loop as a tablet paired to just that book.
mod discover;
#[cfg(any(test, target_os = "linux"))]
mod mirror;
mod rotation;
use super::*;
use crate::server::AppState;
use weft_revisions::directory::{decode, Book, Entry};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Key {
    library: String,
    key: String,
    from: String,
}

struct OpenBook {
    key: Book,
    journal: Arc<Mutex<Journal>>,
    indexed: Arc<Mutex<Option<String>>>,
    checked: Option<(String, String)>,
    waiting: Option<String>,
    #[cfg(any(test, target_os = "linux"))]
    stock: Files,
}

impl OpenBook {
    fn new(key: &Book, journal: &Arc<Mutex<Journal>>) -> Self {
        Self {
            key: key.clone(),
            journal: journal.clone(),
            indexed: Arc::default(),
            checked: None,
            waiting: None,
            #[cfg(any(test, target_os = "linux"))]
            stock: Files::new(),
        }
    }

    fn refresh(&mut self, entry: &mut Entry, folders: &BTreeSet<String>) -> io::Result<bool> {
        let Ok(log) = self.journal.try_lock() else {
            return Ok(false);
        };
        let h = log.history();
        let Some(tip) = h.head(&self.key.library) else {
            return Ok(false);
        };
        let pin = entry.indexed.as_ref().unwrap_or(&self.key.revision);
        if tip == *pin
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
                if self.waiting.is_none() {
                    from.clone_from(checked);
                }
            }
        }
        let prior: serde_json::Value = serde_json::from_str(&entry.metadata)?;
        self.checked = None;
        self.waiting = None;
        // Two renames can cancel each other between polls. Pin the second
        // one so an offline peer can't publish the intermediate title.
        // Reading oldest first keeps the file checkpoint moving forward.
        let revisions = h
            .file_saves_since(&tip, &from, "metadata")
            .collect::<Vec<_>>();
        let read = |id: &str| -> io::Result<_> {
            // A later save can repair missing or malformed metadata.
            let bytes = log.read(id, "metadata")?.unwrap_or_default();
            let meta: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or_default();
            Ok((bytes, meta))
        };
        for &id in revisions.iter().rev() {
            let (mut bytes, mut meta) = read(id)?;
            if meta["parent"] == prior["parent"] && meta["visibleName"] == prior["visibleName"] {
                continue;
            }
            if id != revisions[0] {
                (bytes, meta) = read(&tip)?;
            }
            let Some(parent) = weft_revisions::catalogue::document_parent(&meta) else {
                break;
            };
            if !folders.contains(parent) {
                self.waiting = Some(parent.to_owned());
                break;
            }
            if !meta["visibleName"].as_str().is_some_and(|s| !s.is_empty()) {
                break;
            }
            entry.metadata = String::from_utf8(bytes).map_err(|_| invalid())?;
            entry.indexed = Some(tip);
            return Ok(true);
        }
        self.checked = Some((pin.clone(), tip));
        Ok(false)
    }
}

pub(super) struct Directory {
    path: PathBuf,
    home: File,
    library: String,
    journal: Mutex<Journal>,
    relay: relay::Relay,
    opened: BTreeMap<String, Option<OpenBook>>,
    pending: BTreeMap<String, discover::Pending>,
    renewing: BTreeMap<String, tokio::task::JoinHandle<io::Result<Option<rotation::Prepared>>>>,
    dirty: bool,
    #[cfg(any(test, target_os = "linux"))]
    trash: BTreeMap<String, Files>,
    #[cfg(target_os = "linux")]
    pub(super) paired: Option<(Arc<crate::paired::Peer>, AppState)>,
}

impl Key {
    pub(super) fn connect(&self, sync: &relay::Connection) -> io::Result<(Vault, relay::Relay)> {
        if sync.from.is_some() {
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
        let path = parent.join(format!("history-{}-{}", self.library, relay.writer));
        let home = Home::Standalone(live).prepare(&path)?;
        let dir = path.join("directory");
        Home::Library(&home).prepare(&dir)?;
        let journal = Journal::open(&dir, vault)?;
        let pending = match journal.enrollment(&relay.writer)? {
            Some(bytes) => serde_json::from_slice(&bytes)?,
            None => BTreeMap::new(),
        };
        Ok(Directory {
            path,
            home,
            library: self.library,
            journal: Mutex::new(journal),
            pending,
            dirty: false,
            #[cfg(any(test, target_os = "linux"))]
            trash: BTreeMap::new(),
            #[cfg(target_os = "linux")]
            paired: None,
            relay,
            opened: BTreeMap::new(),
            renewing: BTreeMap::new(),
        })
    }
}

#[cfg(target_os = "linux")]
impl EnrollmentSet {
    // Bind admission to this directory and its journal. A copy of the
    // profile alone cannot create a second writer with an empty history.
    pub(crate) fn pairing_receipt(&self, opt_in: &[u8]) -> io::Result<(PathBuf, String)> {
        use std::os::unix::fs::MetadataExt;
        let dir = self.directory.as_ref().ok_or_else(invalid)?;
        let root = dir.home.metadata()?;
        let log = dir.path.join("directory").symlink_metadata()?;
        let profile = crate::store::sha256_hex(opt_in);
        let binding = format!("{profile}:{}:{}:{}:{}", root.dev(), root.ino(), log.dev(), log.ino());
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
        let signal = relay::Signal::new(&self.journal.lock().unwrap());
        registry
            .lock()
            .unwrap()
            .insert(String::new(), (self.library.clone(), signal.clone()));
        tokio::spawn(async move {
            let pin = self.relay.from.clone().unwrap();
            // Resume local writers before the first relay check. A book can
            // keep recording edits even while its first upload is pending.
            let mut poll = true;
            let mut pull = self.journal.lock().unwrap().awaiting_key();
            let mut last_write = std::time::Instant::now();
            loop {
                if pull {
                    match self.relay.bootstrap(&self.journal, &pin).await {
                        Ok(()) => pull = false,
                        Err(e) => eprintln!("Encrypted library pull pending: {e}"),
                    }
                    signal.report(&self.journal.lock().unwrap());
                }
                let batch = last_write.elapsed() < Duration::from_secs(1);
                let result = self
                    .refresh(&pin, &sync, &state, &registry, batch, pull)
                    .await;
                match result {
                    Ok(true) => {
                        last_write = std::time::Instant::now();
                        signal.report(&self.journal.lock().unwrap());
                        signal.received.notify_one();
                    }
                    Ok(false) => (),
                    Err(e) => {
                        // A lost answer or competing addition needs a new pull.
                        pull = true;
                        if !poll || self.journal.lock().unwrap().ids().len() != 0 {
                            eprintln!("Encrypted directory pending: {e}");
                        }
                    }
                }
                if poll {
                    tokio::spawn(relay::poll(sync.clone(), registry.clone()));
                    poll = false;
                }
                let delay = if pull || self.enrolling() == 0 && self.renewing.is_empty() {
                    5
                } else {
                    1
                };
                tokio::select! {
                    _ = signal.wake.notified() => pull = true,
                    _ = signal.received.notified(), if !pull => {},
                    _ = tokio::time::sleep(Duration::from_secs(delay)) => {},
                }
            }
        });
    }

    async fn refresh(
        &mut self,
        pin: &str,
        sync: &relay::Connection,
        state: &AppState,
        registry: &Registry,
        batch: bool,
        offline: bool,
    ) -> io::Result<bool> {
        let (head, mut entries) = self.entries(pin)?;
        let changed = self
            .follow(&mut entries, sync, state, registry, !offline)
            .await?;
        let mut additions = Vec::new();
        tokio::task::block_in_place(|| {
            self.scan(&entries, sync, state, registry, None, &mut additions)
        })?;
        #[cfg(target_os = "linux")]
        if let Some((peer, stock)) = self.paired.clone() {
            if let Err(e) = self
                .project(&entries, registry, &peer, &stock, sync, &mut additions)
                .await
            {
                if e.kind() != io::ErrorKind::WouldBlock {
                    eprintln!("Encrypted paired sync pending: {e}");
                }
            }
        }
        if offline || (!changed && additions.is_empty()) {
            return Ok(false);
        }
        // Give a bulk import one second to collect other completed books.
        let ready = additions.iter().filter(|e| e.book.is_some()).count();
        if batch && !changed && ready < self.enrolling() {
            return Ok(false);
        }
        entries.extend(additions);
        entries.sort_by(|a, b| a.document.cmp(&b.document));
        self.relay
            .publish_directory(&self.journal, head, &entries)
            .await?;
        Ok(true)
    }

    fn entries(&self, pin: &str) -> io::Result<(String, Vec<Entry>)> {
        let journal = self.journal.lock().unwrap();
        let head = journal.history().directory_head(pin).ok_or_else(invalid)?;
        let bytes = journal.read(&head, "directory")?.ok_or_else(invalid)?;
        let entries = decode(&bytes, &self.library).map_err(io::Error::other)?;
        // A rename may change metadata. It may never substitute the keys of
        // an enrolled writer or reuse a book's scope for another document.
        let mut remaining = self.opened.len();
        for entry in &entries {
            if let Some(prior) = self.opened.get(&entry.document) {
                if prior.as_ref().map(|p| &p.key) != entry.book.as_ref() {
                    return Err(invalid());
                }
                remaining -= 1;
            }
        }
        if remaining != 0 {
            return Err(invalid());
        }
        Ok((head, entries))
    }

    async fn follow(
        &mut self,
        entries: &mut [Entry],
        sync: &relay::Connection,
        state: &AppState,
        registry: &Registry,
        update: bool,
    ) -> io::Result<bool> {
        let mut visible = BTreeSet::from([String::new()]);
        let mut changed = false;
        let mut books = vec![];
        let mut unseen = self.renewing.keys().cloned().collect::<BTreeSet<_>>();
        for entry in entries {
            let meta: serde_json::Value = serde_json::from_str(&entry.metadata)?;
            let parent = meta["parent"].as_str().ok_or_else(invalid)?;
            if meta["deleted"] == true || !visible.contains(parent) {
                continue;
            }
            unseen.remove(&entry.document);
            // A local folder move or a failed editor reload must not prevent
            // existing writers from restarting offline. New restores check
            // their actual parent in the native store before publishing.
            if entry.book.is_none() {
                visible.insert(entry.document.clone());
            }
            if self
                .pending
                .get(&entry.document)
                .and_then(|p| p.download.as_ref())
                .is_some_and(|t| !t.is_finished())
            {
                continue;
            }
            if !self.opened.contains_key(&entry.document) {
                match self.enroll(entry, parent, sync, state, registry).await {
                    Ok(open) => {
                        if self
                            .pending
                            .get(&entry.document)
                            .is_some_and(|p| p.joined.is_none())
                        {
                            self.pending.remove(&entry.document);
                            self.dirty = true;
                        }
                        self.opened.insert(entry.document.clone(), open);
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => (),
                    Err(e) => eprintln!("Encrypted library pending: {e}"),
                }
            }
            if let Some(Some(book)) = self.opened.get(&entry.document) {
                book.indexed.lock().unwrap().clone_from(&entry.indexed);
            }
            if update && entry.book.is_some() {
                books.push(entry);
            }
        }
        for doc in unseen {
            if let Some(job) = self.renewing.remove(&doc) {
                job.abort();
            }
        }
        tokio::task::block_in_place(|| {
            for entry in books {
                if let Some(Some(book)) = self.opened.get_mut(&entry.document) {
                    match book.refresh(entry, &visible) {
                        Ok(updated) => changed |= updated,
                        Err(e) => eprintln!("Encrypted listing pending: {e}"),
                    }
                }
            }
        });
        Ok(changed)
    }

    async fn enroll(
        &mut self,
        entry: &Entry,
        parent: &str,
        sync: &relay::Connection,
        state: &AppState,
        registry: &Registry,
    ) -> io::Result<Option<OpenBook>> {
        let doc = &entry.document;
        if self.renewing.get(doc).is_some_and(|job| !job.is_finished()) {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        if let Some(job) = self.renewing.remove(doc) {
            if let Some(change) = job.await?? {
                tokio::task::block_in_place(|| self.install_key(entry, change))?;
            }
        }
        let mut transfer = false;
        if let Some((id, local)) = self.pending.iter_mut().find(|(id, pending)| {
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
                if self.dirty {
                    self.persist_enrollment()?;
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
                    return Ok(Some(OpenBook::new(book, log)));
                }
            }
        }
        if let Some(book) = &entry.book {
            let enrollment = Enrollment {
                document: doc.clone(),
                library: book.library.clone(),
                key: book.key.clone(),
                from: Some(book.revision.clone()),
            };
            let (journal, relay) = tokio::task::block_in_place(|| {
                enrollment.journal(&self.path, Home::Library(&self.home), Some(sync))
            })?;
            if journal.awaiting_key() && journal.history().on_branch(&book.library, &book.revision)
            {
                self.renew_key(doc, book.clone(), journal, relay.ok_or_else(invalid)?);
                return Err(io::ErrorKind::WouldBlock.into());
            }
            let mut child = tokio::task::block_in_place(|| {
                // A process can stop just after exchanging journals. Make
                // the name durable before admitting the next offline save.
                if book.key.contains('.') {
                    self.home.sync_all()?;
                }
                enrollment.finish(journal, relay, Some(book.kind.clone()), None)
            })?;
            if transfer {
                let pending = self.pending.get_mut(doc).ok_or_else(invalid)?;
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
            let open = OpenBook::new(book, &child.journal);
            open.indexed.lock().unwrap().clone_from(&entry.indexed);
            child.indexed = Some(open.indexed.clone());
            start(child, state, registry);
            return Ok(Some(open));
        }

        Self::folder(entry, parent, state, &|| true)?;
        if let Some(bus) = &state.dbus {
            if !crate::dbus::trigger_reload(bus, doc, &[format!("{doc}.metadata")]).await {
                return Err(io::Error::other("Editor reload pending"));
            }
        }
        Ok(None)
    }

    fn validate_folder(root: &Path, doc: &str) -> io::Result<()> {
        for suffix in ["", ".content", ".pdf", ".epub", ".pagedata"] {
            if !restore::absent(&root.join(format!("{doc}{suffix}")))? {
                return Err(invalid());
            }
        }
        Ok(())
    }

    fn folder(
        entry: &Entry,
        parent: &str,
        state: &AppState,
        current: &(dyn Fn() -> bool + Sync),
    ) -> io::Result<bool> {
        let doc = &entry.document;
        let store = &state.store;
        let path = store.xochitl_dir.join(format!("{doc}.metadata"));
        let validate = || {
            if !current() {
                return Err(invalid());
            }
            Self::validate_folder(&store.xochitl_dir, doc)
        };
        if restore::absent(&path)? {
            store.publish_document_metadata(
                doc,
                parent,
                entry.metadata.as_bytes(),
                0o666,
                validate,
            )?;
            return Ok(true);
        }
        if store.stock_owns_index {
            validate()?;
        }
        let current: serde_json::Value = serde_json::from_slice(&discover::read(&path)?)?;
        if current["type"] != "CollectionType"
            || current["parent"] != parent
            || current["deleted"] == true
            || !store.can_apply_parent(doc, parent)
        {
            return Err(invalid());
        }
        Ok(false)
    }
}
