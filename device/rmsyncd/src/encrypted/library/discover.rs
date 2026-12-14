//! New tablet books use the ordinary writer from the first capture. Keep
//! their keys locally until the directory has caught up with that capture.
use super::*;
use crate::store::Store;

#[derive(serde::Serialize, Deserialize)]
pub(super) struct Pending {
    pub library: String,
    pub key: String,
    pub kind: String,
    #[serde(default)]
    pub stock: bool,
    #[serde(skip)]
    stock_files: Files,
    #[serde(skip)]
    pub incomplete: Option<String>,
    #[serde(skip)]
    pub log: Option<Arc<Mutex<Journal>>>,
    #[serde(skip)]
    task: Option<tokio::task::JoinHandle<()>>,
    // Keep the key to the original captures after switching to another scope.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<Book>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub joined: Option<String>,
    // The old journal can still be active after an interrupted exchange.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prior_join: Option<String>,
    #[serde(skip)]
    pub download: Option<tokio::task::JoinHandle<()>>,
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

fn book_kind(root: &Path, doc: &str) -> io::Result<String> {
    let files = inventory(root, doc)?;
    let content: serde_json::Value = serde_json::from_slice(&read(&files["content"].0)?)?;
    weft_revisions::catalogue::complete(&content, None, |key| files.contains_key(key))
        .map_err(io::Error::other)?;
    Ok(content["fileType"].as_str().ok_or_else(invalid)?.into())
}

fn documents(root: &Path) -> io::Result<impl Iterator<Item = io::Result<String>>> {
    Ok(fs::read_dir(root)?.filter_map(|file| {
        file.map(|f| {
            f.file_name()
                .to_str()?
                .strip_suffix(".metadata")
                .filter(|id| uuid(id))
                .map(str::to_owned)
        })
        .transpose()
    }))
}

pub(super) fn check_import(root: PathBuf, entries: &[Entry]) -> io::Result<()> {
    let store = Store::new(root);
    let excluded = weft_revisions::directory::exclusions(entries).map_err(io::Error::other)?;
    // With no public entries, compare the whole frozen inventory. This
    // temporary store only verifies the match and never starts a writer.
    if excluded.len() != entries.len() {
        store.selection(excluded);
    }
    let root = &store.xochitl_dir;
    let generation = || FileStamp::from_metadata(&root.metadata()?).ok_or_else(invalid);
    let before = generation()?;
    let mut visible = BTreeSet::from([""]);
    let mut expected = BTreeMap::new();
    for entry in entries {
        let meta: serde_json::Value = serde_json::from_str(&entry.metadata)?;
        if !store.excluded(&entry.document)
            && meta["deleted"] != true
            && visible.contains(meta["parent"].as_str().ok_or_else(invalid)?)
        {
            let item = Listing::read(&meta).ok_or_else(invalid)?;
            if entry.book.is_none() {
                visible.insert(&entry.document);
            }
            expected.insert(
                &entry.document,
                (item, entry.book.as_ref().map(|b| b.kind.as_str())),
            );
        }
    }
    if expected.is_empty() {
        return Err(invalid());
    }
    for doc in documents(root)? {
        let doc = doc?;
        let meta: serde_json::Value =
            serde_json::from_slice(&read(&root.join(format!("{doc}.metadata")))?)?;
        if meta["deleted"] == true
            || store
                .parent_trashed(&doc, meta["parent"].as_str().ok_or_else(invalid)?)
                .ok_or_else(invalid)?
        {
            continue;
        }
        let (listing, kind) = expected.remove(&doc).ok_or_else(invalid)?;
        let actual = match meta["type"].as_str() {
            Some("CollectionType") => None,
            Some("DocumentType") => Some(book_kind(root, &doc)?),
            _ => return Err(invalid()),
        };
        if Listing::read(&meta).as_ref() != Some(&listing) || kind != actual.as_deref() {
            return Err(invalid());
        }
    }
    if !expected.is_empty() || generation()? != before {
        return Err(invalid());
    }
    Ok(())
}

pub(super) fn check_pages(log: &mut Journal, tip: &str) -> io::Result<()> {
    let content = serde_json::from_slice(&log.read(tip, "content")?.ok_or_else(invalid)?)?;
    let pages = weft_revisions::catalogue::document_order(&content).ok_or_else(invalid)?;
    let keys = log.keys(tip);
    weft_revisions::catalogue::complete(&content, None, |key| keys.contains(key))
        .map_err(io::Error::other)?;
    log.with_shared_reads(|log| {
        for page in pages {
            let ink = log.read(tip, &format!("{page}/ink"))?;
            let shapes = log.read(tip, &format!("{page}/overlay"))?;
            log.history()
                .check_page(tip, tip, &page, ink, shapes)
                .map_err(io::Error::other)?;
        }
        Ok(())
    })
}

impl Pending {
    fn new(store: &Store, doc: &str) -> io::Result<Self> {
        let kind = book_kind(&store.xochitl_dir, doc)?;
        let random = || Vault::generate_key().map_err(io::Error::other);
        Ok(Self {
            library: hex::encode(&random()?[..16]),
            key: hex::encode(random()?),
            kind,
            stock: store.stock_owns_index,
            stock_files: Files::new(),
            incomplete: None,
            log: None,
            task: None,
            target: None,
            joined: None,
            prior_join: None,
            download: None,
        })
    }

    pub(super) async fn stop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
            let _ = task.await;
        }
        self.log = None;
        self.stock_files.clear();
    }

    pub(super) async fn handoff(
        &mut self,
        child: &mut Notebook,
        key: &Book,
        replica: &str,
        indexed: Option<&str>,
    ) -> io::Result<()> {
        let writer = relay::Relay::book_writer(replica, &key.library, self.stock);
        if let Some(tip) = &self.joined {
            if !child
                .journal
                .lock()
                .unwrap()
                .history()
                .on_branch(&writer, tip)
            {
                return Err(io::Error::other("Incomplete transferred notebook"));
            }
            return Ok(());
        }
        let source = self.log.as_ref().ok_or_else(invalid)?;
        let listed = indexed.unwrap_or(&key.revision);
        if !child.journal.lock().unwrap().history().is_confirmed(listed) {
            // A slow or unavailable notebook must not block library discovery.
            let mut remote = child.relay.take().ok_or_else(invalid)?;
            let log = child.journal.clone();
            let pin = listed.to_owned();
            self.download = Some(tokio::spawn(async move {
                let slot = relay::TRANSFERS.acquire().await.unwrap();
                let result = remote.bootstrap(&log, &pin).await;
                drop(slot);
                if let Err(e) = result {
                    eprintln!("Encrypted registration pending: {e}");
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            }));
            return Err(io::Error::other("Fetching registered notebook"));
        }
        let old = relay::Relay::book_writer(replica, &self.library, self.stock);
        let (count, tip) = tokio::task::block_in_place(|| {
            let prior = source.lock().unwrap();
            let mut target = child.journal.lock().unwrap();
            if !target
                .history()
                .live_range(&key.library, &key.revision, listed)
            {
                return Err(invalid());
            }
            verify_member(&target, &key.revision, &child.document, Some(&key.kind))?;
            target.enroll_from(&writer, &key.revision, &prior, &old)?;
            let task = self.task.as_ref().ok_or_else(invalid)?;
            task.abort();
            let count = prior.ids().len();
            Ok::<_, io::Error>((count, target.history().head(&writer).ok_or_else(invalid)?))
        })?;
        // A capture already executing on the blocking pool can finish after
        // cancellation. Let the next pass include that save before switching.
        let log = source.clone();
        self.stop().await;
        if log.lock().unwrap().ids().len() != count {
            return Err(io::Error::other("Notebook changed during registration"));
        }
        self.joined = Some(tip);
        Ok(())
    }

    fn capture_stock(
        &mut self,
        doc: &str,
        writer: &str,
        state: &AppState,
        registry: &Registry,
        current: &(dyn Fn() -> bool + Sync),
    ) -> io::Result<()> {
        let (_, signal) = registry
            .lock()
            .unwrap()
            .get(doc)
            .filter(|(scope, _)| *scope == self.library)
            .cloned()
            .ok_or_else(invalid)?;
        let mut book = Notebook {
            document: doc.into(),
            library: self.library.clone(),
            kind: Some(self.kind.clone()),
            journal: self.log.clone().ok_or_else(invalid)?,
            relay: None,
            stamps: std::mem::take(&mut self.stock_files),
            indexed: None,
        };
        let copy = Local {
            state,
            writer: Some(writer),
            stock: Some(current),
            wake: &signal.wake,
            deliver: false,
        };
        if book.capture(copy, None)? {
            signal.wake.notify_one();
        }
        self.stock_files = book.stamps;
        Ok(())
    }

    fn candidate(&mut self, doc: &str) -> io::Result<Option<Entry>> {
        let Some(mut log) = self.log.as_ref().and_then(|log| log.try_lock().ok()) else {
            return Ok(None);
        };
        // The original writer forks immediately after the first complete
        // capture. Do not wait for a quiet pen or use a multipart fragment.
        let Some((writer, first)) = log
            .ids()
            .filter_map(|id| log.route(id))
            .find(|(branch, _)| *branch != self.library)
        else {
            return Ok(None);
        };
        let h = log.history();
        if !h.live_contains(&self.library, first) {
            return Err(invalid());
        }
        verify_member(&log, first, doc, Some(&self.kind))?;
        let first = first.to_owned();
        let mut tip = h.head(&self.library).ok_or_else(invalid)?;
        let source = h.head(writer).ok_or_else(invalid)?;
        if self.incomplete.as_ref() == Some(&source) {
            return Ok(None);
        }
        // Normally the first save is enough. A replacement from stock, a
        // rename or a late photo must be included before we list this book.
        let listing = |id| -> io::Result<_> {
            let metadata = log.read(id, "metadata")?.ok_or_else(invalid)?;
            Listing::read(&serde_json::from_slice(&metadata)?).ok_or_else(invalid)
        };
        if self.stock || self.incomplete.is_some() || listing(&source)? != listing(&tip)? {
            if let Some((_, bytes)) = log.prepare_merge(&source)? {
                tip = Vault::id(&bytes);
                log.append(&tip, &bytes)?;
            }
        }
        check_pages(&mut log, &tip).inspect_err(|_| self.incomplete = Some(source))?;
        let bytes = log.read(&tip, "metadata")?.ok_or_else(invalid)?;
        Ok(Some(Entry {
            document: doc.to_owned(),
            excluded: false,
            metadata: String::from_utf8(bytes).map_err(|_| invalid())?,
            indexed: (tip != first).then_some(tip),
            book: Some(Book {
                library: self.library.clone(),
                key: self.key.clone(),
                kind: self.kind.clone(),
                revision: first,
            }),
        }))
    }
}

impl Directory {
    pub(super) fn enrolling(&self) -> usize {
        self.local
            .books
            .iter()
            .filter(|(doc, p)| !self.hidden.contains(*doc) && p.joined.is_none())
            .count()
    }

    pub(super) fn persist_enrollment(&mut self) -> io::Result<()> {
        self.journal
            .lock()
            .unwrap()
            .save_enrollment(&self.relay.writer, &serde_json::to_vec(&self.local)?)?;
        self.dirty = false;
        Ok(())
    }

    // A native download can stop after the catalogue arrives. Preserve
    // exactly what exists before the stock worker runs again. Never list a
    // partial book, create empty pages or use this copy as a merge base.
    fn keep_partial(&mut self, doc: &str, store: &Store) -> io::Result<()> {
        let root = &store.xochitl_dir;
        let files = inventory(root, doc)?;
        let json = |key: &str| -> io::Result<serde_json::Value> {
            let (path, stamp) = &files[key];
            Ok(serde_json::from_slice(&read_stamped(path, stamp)?)?)
        };
        let meta = json("metadata")?;
        let content = json("content")?;
        if meta["type"] != "DocumentType"
            || !parent(&meta).is_some_and(|p| store.can_apply_parent(doc, p))
            || content["fileType"] != "notebook"
            || files.contains_key("pdf")
            || files.contains_key("epub")
            || !weft_revisions::catalogue::document_order(&content).is_some_and(|pages| {
                pages
                    .iter()
                    .any(|id| !files.contains_key(&format!("{id}/ink")))
            })
        {
            return Err(invalid());
        }
        self.archive(doc, store, true, files, |saved| {
            if &inventory(root, doc)? != saved {
                return Err(invalid());
            }
            Ok(())
        })?;
        Ok(())
    }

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
            Some("CollectionType") => {
                if store.stock_owns_index {
                    Self::validate_folder(&store.xochitl_dir, &doc)?;
                }
                weft_revisions::directory::Listing::read(&meta).ok_or_else(invalid)?;
                Ok(Some(Entry {
                    document: doc,
                    excluded: false,
                    metadata: String::from_utf8(bytes).map_err(|_| invalid())?,
                    book: None,
                    indexed: None,
                }))
            }
            Some("DocumentType") => {
                let pending = Pending::new(store, &doc)?;
                // A stock-only import has no verified copy in the editor yet.
                if !pending.stock && self.window.may_defer() {
                    if let Some(opened) = window::old(&meta) {
                        self.local.deferred.insert(pending.library.clone(), opened);
                    }
                }
                self.local.books.insert(doc, pending);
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
        stock: Option<&(dyn Fn(&str) -> bool + Sync)>,
        ready: &mut Vec<Entry>,
    ) -> io::Result<Vec<String>> {
        let mut captured = Vec::new();
        let mut skipped = BTreeMap::new();
        if state.store.stock_owns_index != stock.is_some() {
            return Err(invalid());
        }
        let mut additions = Vec::new();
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
        for p in self.local.books.values() {
            known.insert(&p.library);
            if let Some(target) = &p.target {
                known.insert(&target.library);
            }
        }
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
        seen.extend(self.local.books.keys().map(|doc| doc.to_ascii_lowercase()));
        seen.extend(
            ready
                .iter()
                .map(|entry| entry.document.to_ascii_lowercase()),
        );
        let side = usize::from(stock.is_some());
        let mut partial = BTreeSet::new();
        for doc in documents(&state.store.xochitl_dir)? {
            let doc = doc?;
            if !seen.insert(doc.to_ascii_lowercase()) || stock.is_some_and(|f| !f(&doc)) {
                continue;
            }
            // Xochitl can publish metadata before a book's backing files.
            // A partial entry is retried on the next pass.
            match self.discover(doc.clone(), &state.store) {
                Ok(Some(folder)) => additions.push(folder),
                Err(e) => {
                    skipped.insert(doc.clone(), e.kind() == io::ErrorKind::FileTooLarge);
                    if self.keep_partial(&doc, &state.store).is_ok() {
                        partial.insert(doc.clone());
                        if stock.is_some_and(|active| active(&doc)) {
                            captured.push(doc);
                        }
                    } else {
                        eprintln!("Encrypted discovery pending: {e}");
                    }
                }
                _ => (),
            }
        }
        self.incomplete[side].retain(|doc, _| partial.contains(doc));
        if self.dirty {
            self.persist_enrollment()?;
        }
        for (doc, pending) in &mut self.local.books {
            // A registered book may still be changing keys. Never start
            // a second writer with the credentials from its first upload.
            if self.hidden.contains(doc)
                || pending.stock != stock.is_some()
                || pending.joined.is_some()
                || stock.is_some_and(|f| !f(doc))
                || entries.iter().any(|e| {
                    e.document == *doc
                        && e.book.as_ref().is_some_and(|b| {
                            b.library == pending.library
                                && b.kind == pending.kind
                                && (b.key == pending.key || extends_key(&b.key, &pending.key))
                        })
                })
            {
                continue;
            }
            let writer = stock
                .map(|_| relay::Relay::book_writer(&self.relay.writer, &pending.library, true));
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
                    writer.as_deref(),
                ) {
                    Ok(book) => {
                        pending.log = Some(book.journal.clone());
                        // Capture locally until the directory and first save commit together.
                        pending.task = Some(start(book, state, registry, true));
                    }
                    Err(e) => eprintln!("Encrypted capture pending: {e}"),
                }
            }
            if let (Some(writer), Some(active)) = (writer, stock) {
                if let Err(e) =
                    pending.capture_stock(doc, &writer, state, registry, &|| active(doc))
                {
                    skipped.insert(doc.clone(), e.kind() == io::ErrorKind::FileTooLarge);
                    eprintln!("Encrypted paired registration pending: {e}");
                    continue;
                }
            }
            // Follow a competing registration only after a verified handoff.
            if registered.contains(&doc.to_ascii_lowercase()) {
                continue;
            }
            // A persisted writer can predate the source check. Count only
            // uncaptured local state, not a completed save awaiting the relay.
            if !pending.stock {
                use std::sync::atomic::Ordering::Acquire;
                let clients = registry.lock().unwrap();
                let signal = clients
                    .get(doc)
                    .filter(|(scope, _)| *scope == pending.library);
                if signal.is_none_or(|(_, s)| !s.recording.load(Acquire)) {
                    skipped.insert(
                        doc.clone(),
                        signal.is_some_and(|(_, s)| s.oversized.load(Acquire)),
                    );
                }
            }
            // Waiting for a directory write or a photo doesn't make the
            // already recorded generation unsafe for the next stock pass.
            if pending.stock && pending.target.is_none() {
                captured.push(doc.clone());
            }
            match pending.candidate(doc) {
                Ok(Some(entry)) => additions.push(entry),
                Err(e) => {
                    eprintln!("Encrypted registration pending: {e}");
                }
                _ => (),
            }
        }
        {
            let mut progress = self.offline.0.lock().unwrap();
            progress.scanned = true;
            progress.skipped[side] = skipped;
        }
        if additions.is_empty() {
            return Ok(captured);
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
            .chain(&*ready)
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
        for entry in additions
            .into_iter()
            .filter(|e| stock.is_none_or(|f| f(&e.document)))
        {
            if entry.book.is_none() {
                let base = stock.map(|_| self.stock_folder_base(&entry)).transpose()?;
                self.moves.register(&entry, base)?;
            }
            ready.push(entry);
        }
        Ok(captured)
    }
}

#[test]
fn an_entirely_excluded_import_still_needs_a_matching_tablet() -> io::Result<()> {
    let live = tempfile::tempdir()?;
    let check = |entries: &[Entry]| check_import(live.path().to_owned(), entries);
    let mut entries = vec![];
    assert!(check(&entries).is_err());
    for n in 1..=2 {
        let document = format!("00000000-1111-2222-3333-{n:012}");
        let parent = entries.first().map_or("", |e| e.document.as_str());
        let metadata = serde_json::json!({
            "type":"CollectionType", "visibleName":"Folder", "parent":parent
        })
        .to_string();
        let file = live.path().join(format!("{document}.metadata"));
        entries.push(Entry {
            document,
            metadata: metadata.clone(),
            excluded: n == 1,
            book: None,
            indexed: None,
        });
        assert!(check(&entries).is_err());
        fs::write(&file, metadata.replace("Folder", "Another"))?;
        assert!(check(&entries).is_err());
        fs::write(file, metadata)?;
        check(&entries)?;
    }
    assert!(check(&entries[..1]).is_err());
    Ok(())
}
