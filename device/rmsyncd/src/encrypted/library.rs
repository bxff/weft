//! The directory is a small encrypted journal. Each book runs the same
//! capture and exchange loop as a tablet paired to just that book.
mod discover;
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

pub(super) struct Directory {
    path: PathBuf,
    home: File,
    library: String,
    journal: Mutex<Journal>,
    relay: relay::Relay,
    opened: BTreeMap<String, Option<Book>>,
    pending: BTreeMap<String, discover::Pending>,
    dirty: bool,
}

impl Key {
    pub(super) fn open(
        self,
        sync: &relay::Connection,
        parent: &Path,
        live: &Path,
    ) -> io::Result<Directory> {
        if sync.from.is_some() {
            return Err(invalid());
        }
        let vault = Vault::from_hex(&self.library, &self.key).map_err(io::Error::other)?;
        let relay = sync.connect(&self.library, Some(self.from))?;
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
            relay,
            opened: BTreeMap::new(),
        })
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
            let mut pull = false;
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
                let delay = if pull || self.pending.is_empty() {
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
        if let Err(e) = self.follow(&entries, sync, state, registry).await {
            eprintln!("Encrypted library pending: {e}");
        }
        let additions = tokio::task::block_in_place(|| self.scan(&entries, sync, state, registry))?;
        if offline || additions.is_empty() {
            return Ok(false);
        }
        // Give a bulk import one second to collect other completed books.
        let ready = additions.iter().filter(|e| e.book.is_some()).count();
        if batch && ready < self.pending.len() {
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
                if *prior != entry.book {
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
        entries: &[Entry],
        sync: &relay::Connection,
        state: &AppState,
        registry: &Registry,
    ) -> io::Result<()> {
        let mut visible = BTreeSet::from([String::new()]);
        let mut pending = Ok(());
        for entry in entries {
            let meta: serde_json::Value = serde_json::from_str(&entry.metadata)?;
            let parent = meta["parent"].as_str().ok_or_else(invalid)?;
            if meta["deleted"] == true || !visible.contains(parent) {
                continue;
            }
            // A local folder move or a failed editor reload must not prevent
            // existing writers from restarting offline. New restores check
            // their actual parent in the native store before publishing.
            if entry.book.is_none() {
                visible.insert(entry.document.clone());
            }
            if !self.opened.contains_key(&entry.document) {
                if let Err(e) = self.enroll(entry, parent, sync, state, registry).await {
                    pending = Err(e);
                    continue;
                }
                self.dirty |= self.pending.remove(&entry.document).is_some();
                self.opened
                    .insert(entry.document.clone(), entry.book.clone());
            }
        }
        pending
    }

    async fn enroll(
        &self,
        entry: &Entry,
        parent: &str,
        sync: &relay::Connection,
        state: &AppState,
        registry: &Registry,
    ) -> io::Result<()> {
        let doc = &entry.document;
        if let Some((id, local)) = self.pending.iter().find(|(id, pending)| {
            id.eq_ignore_ascii_case(doc)
                || entry
                    .book
                    .as_ref()
                    .is_some_and(|b| b.library == pending.library)
        }) {
            let book = entry.book.as_ref().ok_or_else(invalid)?;
            if id != doc
                || local.library != book.library
                || local.key != book.key
                || local.kind != book.kind
            {
                return Err(invalid());
            }
            if local.log.is_some() {
                return Ok(());
            }
        }
        if let Some(book) = &entry.book {
            let enrollment = Enrollment {
                document: doc.clone(),
                library: book.library.clone(),
                key: book.key.clone(),
                from: Some(book.revision.clone()),
            };
            let book = tokio::task::block_in_place(|| {
                enrollment.open(
                    &self.path,
                    Home::Library(&self.home),
                    Some(sync),
                    Some(book.kind.clone()),
                )
            })?;
            start(book, state, registry);
            return Ok(());
        }

        let store = &state.store;
        let path = store.xochitl_dir.join(format!("{doc}.metadata"));
        if restore::absent(&path)? {
            store.publish_document_metadata(
                doc,
                parent,
                entry.metadata.as_bytes(),
                0o666,
                || {
                    for suffix in ["", ".content", ".pdf", ".epub", ".pagedata"] {
                        if !restore::absent(&store.xochitl_dir.join(format!("{doc}{suffix}")))? {
                            return Err(invalid());
                        }
                    }
                    Ok(())
                },
            )?;
        } else {
            let current: serde_json::Value = serde_json::from_slice(&discover::read(&path)?)?;
            if current["type"] != "CollectionType"
                || current["parent"] != parent
                || current["deleted"] == true
                || !store.can_apply_parent(doc, parent)
            {
                return Err(invalid());
            }
        }
        if let Some(bus) = &state.dbus {
            if !crate::dbus::trigger_reload(bus, doc, &[format!("{doc}.metadata")]).await {
                return Err(io::Error::other("Editor reload pending"));
            }
        }
        Ok(())
    }
}
