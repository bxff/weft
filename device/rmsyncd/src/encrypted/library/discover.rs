//! New tablet books use the ordinary writer from the first capture. Keep
//! their keys locally until the directory has caught up with that capture.
use super::*;
use crate::store::Store;

#[derive(serde::Serialize, Deserialize)]
pub(super) struct Pending {
    pub library: String,
    pub key: String,
    pub kind: String,
    #[serde(skip)]
    pub log: Option<Arc<Mutex<Journal>>>,
}

pub(super) fn read(path: &Path) -> io::Result<Vec<u8>> {
    let stat = path.symlink_metadata()?;
    if !stat.is_file() {
        return Err(invalid());
    }
    read_stamped(path, &FileStamp::from_metadata(&stat).ok_or_else(invalid)?)
}

fn parent(meta: &serde_json::Value) -> Option<&str> {
    if meta.get("deleted").is_some_and(|v| v != false) || meta["visibleName"].as_str()?.is_empty() {
        return None;
    }
    meta["parent"].as_str().filter(|p| *p != "trash")
}

impl Pending {
    fn new(root: &Path, doc: &str) -> io::Result<Self> {
        let files = inventory(root, doc)?;
        let content: serde_json::Value = serde_json::from_slice(&read(&files["content"].0)?)?;
        weft_revisions::catalogue::complete(&content, None, |key| files.contains_key(key))
            .map_err(io::Error::other)?;
        let kind = content["fileType"].as_str().ok_or_else(invalid)?;
        let random = || Vault::generate_key().map_err(io::Error::other);
        Ok(Self {
            library: hex::encode(&random()?[..16]),
            key: hex::encode(random()?),
            kind: kind.into(),
            log: None,
        })
    }

    fn confirmed(&self, doc: &str) -> io::Result<Option<Entry>> {
        let Some(log) = self.log.as_ref().and_then(|log| log.try_lock().ok()) else {
            return Ok(None);
        };
        // The original writer forks immediately after the first complete
        // capture. Do not wait for a quiet pen or use a multipart fragment.
        let Some((_, first)) = log
            .ids()
            .filter_map(|id| log.route(id))
            .find(|(branch, _)| *branch != self.library)
        else {
            return Ok(None);
        };
        let h = log.history();
        if !h.is_confirmed(first) || !h.live_contains(&self.library, first) {
            return Ok(None);
        }
        verify_member(&log, first, doc, Some(&self.kind))?;
        let tip = h.head(&self.library).ok_or_else(invalid)?;
        if !h.is_confirmed(&tip) {
            return Ok(None);
        }
        let bytes = log.read(&tip, "metadata")?.ok_or_else(invalid)?;
        Ok(Some(Entry {
            document: doc.to_owned(),
            metadata: String::from_utf8(bytes).map_err(|_| invalid())?,
            indexed: (tip != first).then_some(tip),
            book: Some(Book {
                library: self.library.clone(),
                key: self.key.clone(),
                kind: self.kind.clone(),
                revision: first.into(),
            }),
        }))
    }
}

impl Directory {
    fn discover(&mut self, doc: String, store: &Store) -> io::Result<Option<Entry>> {
        let path = store.xochitl_dir.join(format!("{doc}.metadata"));
        let bytes = read(&path)?;
        let meta: serde_json::Value = serde_json::from_slice(&bytes)?;
        let Some(parent) = parent(&meta) else {
            return Ok(None);
        };
        if !store.can_apply_parent(&doc, parent) {
            return Ok(None);
        }
        match meta["type"].as_str() {
            Some("CollectionType") => Ok(Some(Entry {
                document: doc,
                metadata: String::from_utf8(bytes).map_err(|_| invalid())?,
                book: None,
                indexed: None,
            })),
            Some("DocumentType") => {
                let pending = Pending::new(&store.xochitl_dir, &doc)?;
                self.pending.insert(doc, pending);
                self.dirty = true;
                Ok(None)
            }
            _ => Ok(None),
        }
    }

    pub(super) fn scan(
        &mut self,
        entries: &[Entry],
        sync: &relay::Connection,
        state: &AppState,
        registry: &Registry,
    ) -> io::Result<Vec<Entry>> {
        let registered = entries
            .iter()
            .map(|e| e.document.to_ascii_lowercase())
            .collect::<BTreeSet<_>>();
        // Losing the local key file is not a fresh setup. An unknown
        // journal might be the only copy of a book created offline.
        let mut known: BTreeSet<_> = entries
            .iter()
            .filter_map(|entry| entry.book.as_ref().map(|book| &book.library))
            .collect();
        known.extend(self.pending.values().map(|book| &book.library));
        for file in fs::read_dir(&self.path)? {
            let file = file?;
            let scope = file.file_name().into_string().map_err(|_| invalid())?;
            if scope.len() == 32
                && scope.bytes().all(|b| b.is_ascii_hexdigit())
                && !known.contains(&scope)
                && file.file_type()?.is_dir()
            {
                return Err(io::Error::other("Missing local enrollment keys"));
            }
        }
        let mut seen = registered.clone();
        seen.extend(self.pending.keys().map(|doc| doc.to_ascii_lowercase()));
        let mut additions = Vec::new();
        for file in fs::read_dir(&state.store.xochitl_dir)? {
            let name = file?.file_name();
            let Some(doc) = name
                .to_str()
                .and_then(|n| n.strip_suffix(".metadata"))
                .filter(|id| uuid(id))
            else {
                continue;
            };
            if !seen.insert(doc.to_ascii_lowercase()) {
                continue;
            }
            // Xochitl can publish metadata before a book's backing files.
            // A partial entry is retried on the next pass.
            match self.discover(doc.into(), &state.store) {
                Ok(Some(folder)) => additions.push(folder),
                Err(e) => eprintln!("Encrypted discovery pending: {e}"),
                _ => (),
            }
        }
        if self.dirty {
            self.journal
                .lock()
                .unwrap()
                .save_enrollment(&self.relay.writer, &serde_json::to_vec(&self.pending)?)?;
            self.dirty = false;
        }
        for (doc, pending) in &mut self.pending {
            if pending.log.is_none() {
                let enrollment = Enrollment {
                    document: doc.clone(),
                    library: pending.library.clone(),
                    key: pending.key.clone(),
                    from: None,
                };
                match enrollment.open(
                    &self.path,
                    Home::Library(&self.home),
                    Some(sync),
                    Some(pending.kind.clone()),
                ) {
                    Ok(book) => {
                        pending.log = Some(book.journal.clone());
                        start(book, state, registry);
                    }
                    Err(e) => eprintln!("Encrypted capture pending: {e}"),
                }
            }
            // A competing registration must not take over a local writer.
            // Continue capturing it even when its scope cannot be published.
            if registered.contains(&doc.to_ascii_lowercase()) {
                continue;
            }
            match pending.confirmed(doc) {
                Ok(Some(entry)) => additions.push(entry),
                Err(e) => eprintln!("Encrypted registration pending: {e}"),
                _ => (),
            }
        }
        if additions.is_empty() {
            return Ok(additions);
        }
        additions.retain(|entry| {
            let Ok(meta) = serde_json::from_str(&entry.metadata) else {
                return false;
            };
            let Some(id) = parent(&meta) else {
                return false;
            };
            let file = state
                .store
                .xochitl_dir
                .join(format!("{}.metadata", entry.document));
            let Ok(now) = read(&file)
                .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).map_err(Into::into))
            else {
                return false;
            };
            let kind = if entry.book.is_some() {
                "DocumentType"
            } else {
                "CollectionType"
            };
            now["type"] == kind
                && meta["type"] == kind
                && parent(&now) == Some(id)
                && meta["visibleName"] == now["visibleName"]
                && state.store.can_apply_parent(&entry.document, id)
        });
        // Publish only reachable entries. A missing or partially written
        // folder must not delay an unrelated registration.
        let mut folders = BTreeMap::new();
        for e in entries
            .iter()
            .chain(&additions)
            .filter(|e| e.book.is_none())
        {
            let meta = serde_json::from_str(&e.metadata)?;
            if let Some(id) = parent(&meta) {
                folders.insert(e.document.clone(), id.to_owned());
            }
        }
        additions.retain(|entry| {
            let Ok(meta) = serde_json::from_str(&entry.metadata) else {
                return false;
            };
            let Some(mut id) = parent(&meta) else {
                return false;
            };
            for _ in 0..=folders.len() {
                if id.is_empty() {
                    return true;
                }
                let Some(next) = folders.get(id) else {
                    return false;
                };
                id = next;
            }
            false
        });
        Ok(additions)
    }
}
