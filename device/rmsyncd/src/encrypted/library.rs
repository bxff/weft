//! The directory is a small encrypted journal. Each book runs the same
//! capture and exchange loop as a tablet paired to just that book.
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
        Ok(Directory {
            path,
            home,
            library: self.library,
            journal: Mutex::new(Journal::open(&dir, vault)?),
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
            // Open existing writers from the verified cache even when offline.
            let mut result = match self.entries(&pin) {
                Ok(entries) => self.follow(entries, &sync, &state, &registry).await,
                Err(_) => Ok(()),
            };
            // The first probe must include every cached book.
            tokio::spawn(relay::poll(sync.clone(), registry.clone()));
            loop {
                match result {
                    Ok(()) => signal.wake.notified().await,
                    Err(error) => {
                        eprintln!("Encrypted library pending: {error}");
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                }
                let pulled = self
                    .relay
                    .bootstrap(&self.journal, &pin)
                    .await
                    .and_then(|_| self.entries(&pin));
                signal.report(&self.journal.lock().unwrap());
                result = match pulled {
                    Ok(entries) => self.follow(entries, &sync, &state, &registry).await,
                    Err(error) => Err(error),
                };
            }
        });
    }

    fn entries(&self, pin: &str) -> io::Result<Vec<Entry>> {
        let journal = self.journal.lock().unwrap();
        let head = journal.history().directory_head(pin).ok_or_else(invalid)?;
        let bytes = journal.read(&head, "directory")?.ok_or_else(invalid)?;
        decode(&bytes, &self.library).map_err(io::Error::other)
    }

    async fn follow(
        &mut self,
        entries: Vec<Entry>,
        sync: &relay::Connection,
        state: &AppState,
        registry: &Registry,
    ) -> io::Result<()> {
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
                if let Err(e) = self.enroll(&entry, parent, sync, state, registry).await {
                    pending = Err(e);
                    continue;
                }
            }
            self.opened.insert(entry.document, entry.book);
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
            let mut files = Files::new();
            add(&mut files, "metadata".to_owned(), path.clone())?;
            let current: serde_json::Value =
                serde_json::from_slice(&read_stamped(&path, &files["metadata"].1)?)?;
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
