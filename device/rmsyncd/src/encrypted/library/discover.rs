//! New tablet books use the ordinary writer from the first capture. Keep
//! their keys locally until the directory has caught up with that capture.
use super::*;
use crate::store::Store;

// The confirmed selection is immutable. Avoid opening every page of an
// unpublished notebook on each directory pass while its upload is offline.
struct Checked {
    tip: String,
    retry: Option<std::time::Instant>,
}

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
    stock_failure: Option<worker::Failure>,
    // Pending owns a fixed key and has no registered revision yet.
    #[serde(skip)]
    failed_open: Option<FailedOpen>,
    #[serde(skip)]
    checked: Option<Checked>,
    #[serde(skip)]
    pub upload: Option<weft_revisions::relay::FirstSave>,
    #[serde(skip)]
    pub log: Option<Arc<Mutex<Journal>>>,
    #[serde(skip)]
    pub(super) task: Option<tokio::task::JoinHandle<()>>,
    // Keep the key to the original captures after switching to another scope.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<Book>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub joined: Option<String>,
    // The old journal can still be active after an interrupted exchange.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prior_join: Option<String>,
    #[serde(skip)]
    pub download: Option<relay::Download<()>>,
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

fn catalogue_files(store: &Store, doc: &str) -> io::Result<(serde_json::Value, Files)> {
    let files = inventory(store, doc)?;
    let content: serde_json::Value = serde_json::from_slice(&read(&files["content"].0)?)?;
    Ok((content, files))
}

pub(super) fn book_kind(store: &Store, doc: &str) -> io::Result<String> {
    let (content, files) = catalogue_files(store, doc)?;
    let staged = opaque::combined(&store.xochitl_dir, doc, &files, &content)?;
    weft_revisions::catalogue::complete(&content, None, |key| {
        files.contains_key(key) || staged.contains_key(key)
    })
    .map_err(io::Error::other)?;
    Ok(weft_revisions::catalogue::document_kind(&content)
        .ok_or_else(invalid)?
        .into())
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

pub(super) fn check_pages(log: &mut Journal, tip: &str) -> io::Result<()> {
    let content = serde_json::from_slice(&log.read(tip, "content")?.ok_or_else(invalid)?)?;
    let pages = weft_revisions::catalogue::document_order(&content).ok_or_else(invalid)?;
    let keys = log.keys(tip);
    weft_revisions::catalogue::complete(&content, None, |key| keys.contains(key))
        .map_err(io::Error::other)?;
    // An unreadable native version can be preserved verbatim. A readable
    // page referencing a photo, however, must wait for the actual bytes
    // before first publication. Journal::pending_keys includes both cases.
    let opaque = log.log().pending().into_iter().collect::<BTreeSet<_>>();
    native_keys(log, tip, keys)?;
    log.with_shared_reads(|log| {
        for page in pages {
            if !opaque.contains(&format!("{page}/ink")) {
                log.check_page(tip, &page)?;
            }
        }
        Ok(())
    })
}

#[test]
fn delayed_photo_invalidates_a_pending_notebook_without_another_pen_edit() -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path().canonicalize()?);
    let doc = "11111111-2222-3333-4444-555555555551";
    let page = "11111111-2222-3333-4444-555555555552";
    let root = &store.xochitl_dir;
    let content = format!(r#"{{"fileType":"notebook","pages":["{page}"]}}"#);
    let metadata = br#"{"type":"DocumentType","visibleName":"Book","parent":""}"#;
    fs::write(root.join(format!("{doc}.content")), &content)?;
    fs::write(root.join(format!("{doc}.metadata")), metadata)?;
    fs::create_dir(root.join(doc))?;
    let scene = stock_photo_placement();
    let photo = weft_revisions::ink::images(&scene).unwrap().pop().unwrap();
    fs::write(store.page_path(doc, page), &scene)?;
    let mut pending = Pending::new(&store, doc)?;
    let history = tempfile::tempdir()?;
    let mut log = Journal::open(
        history.path(),
        Vault::from_hex(&pending.library, &pending.key).unwrap(),
    )?;
    log.capture(
        &pending.library,
        [
            Ok(("document".into(), doc.as_bytes().to_vec())),
            Ok(("content".into(), content.into_bytes())),
            Ok(("metadata".into(), metadata.to_vec())),
            Ok((format!("{page}/ink"), scene)),
        ],
        || Ok(()),
    )?;
    pending.log = Some(Arc::new(Mutex::new(log)));
    assert!(pending.candidate(doc, None).is_err());
    let blocked = pending.checked.as_ref().unwrap().retry;
    let deadline = blocked.unwrap();
    for tick in 1..120 {
        assert!(pending.validation_deferred(deadline - Duration::from_secs(tick)));
        assert!(pending.candidate(doc, None)?.is_none());
    }
    assert!(!pending.validation_deferred(deadline));
    assert_eq!(pending.checked.as_ref().unwrap().retry, blocked);
    assert!(pending.upload.is_none());
    // The bounded retry still revalidates a persistently broken tip.
    pending.checked.as_mut().unwrap().retry = Some(std::time::Instant::now());
    assert!(pending.validation_pending());
    assert!(pending.candidate(doc, None).is_err());
    assert!(pending.checked.as_ref().unwrap().retry.unwrap() > deadline);
    // The scheduling cache is not a receipt and does not survive restart.
    let saved = serde_json::to_vec(&pending)?;
    drop(pending);
    let mut pending: Pending = serde_json::from_slice(&saved)?;
    assert!(pending.checked.is_none());
    pending.log = Some(Arc::new(Mutex::new(Journal::open(
        history.path(),
        Vault::from_hex(&pending.library, &pending.key).unwrap(),
    )?)));
    assert!(pending.candidate(doc, None).is_err());
    assert!(pending.upload.is_none());
    let png = include_bytes!("../../../../../fixtures/test-photo.png");
    pending.log.as_ref().unwrap().lock().unwrap().capture(
        &pending.library,
        [Ok((format!("{page}/{photo}"), png.to_vec()))],
        || Ok(()),
    )?;
    assert!(!pending.validation_pending());
    assert!(!pending.validation_deferred(deadline - Duration::from_secs(1)));
    assert!(pending.candidate(doc, None)?.is_some());
    assert!(pending.checked.as_ref().unwrap().retry.is_none());
    assert!(pending.upload.is_some());
    // A prepared transfer for that once-complete selection cannot be
    // reused if another sheet appears before publication without its asset.
    let next = "11111111-2222-3333-4444-555555555553";
    let content = format!(r#"{{"fileType":"notebook","pages":["{page}","{next}"]}}"#);
    pending.log.as_ref().unwrap().lock().unwrap().capture(
        &pending.library,
        [
            Ok(("content".into(), content.into_bytes())),
            Ok((format!("{next}/ink"), stock_photo_placement())),
        ],
        || Ok(()),
    )?;
    assert!(pending.candidate(doc, None).is_err());
    assert!(pending.upload.is_none());
    Ok(())
}

impl Pending {
    fn new(store: &Store, doc: &str) -> io::Result<Self> {
        let kind = book_kind(store, doc)?;
        let random = || Vault::generate_key().map_err(io::Error::other);
        Ok(Self {
            library: hex::encode(&random()?[..16]),
            key: hex::encode(random()?),
            kind,
            stock: store.stock_owns_index,
            stock_files: Files::new(),
            stock_failure: None,
            failed_open: None,
            checked: None,
            upload: None,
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
        self.stock_failure = None;
        self.failed_open = None;
        self.checked = None;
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
            if !child.journal.lock().unwrap().observed(&writer, tip) {
                return Err(io::Error::other("Incomplete transferred notebook"));
            }
            return Ok(());
        }
        let source = self.log.as_ref().ok_or_else(invalid)?;
        let listed = indexed.unwrap_or(&key.revision);
        if !child.journal.lock().unwrap().is_confirmed(listed) {
            // A slow or unavailable notebook must not block library discovery.
            let mut remote = child.relay.take().ok_or_else(invalid)?;
            let log = child.journal.clone();
            let pin = listed.to_owned();
            let mut timing = Attempt::new(Operation::Download, Stage::Queue);
            self.download = Some(relay::Download::start(move |slot| async move {
                timing.enter(Stage::Exchange);
                let result = remote.bootstrap(&log, &pin).await;
                drop(slot);
                timing.finish(&result);
                if let Err(e) = result {
                    eprintln!("Encrypted registration pending: {}", e.kind());
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            }));
            return Err(io::Error::other("Fetching registered notebook"));
        }
        let old = relay::Relay::book_writer(replica, &self.library, self.stock);
        let (count, tip) = tokio::task::block_in_place(|| {
            let prior = source.lock().unwrap();
            let mut target = child.journal.lock().unwrap();
            if !target.live_range(&key.library, &key.revision, listed) {
                return Err(invalid());
            }
            verify_member(&target, &key.revision, &child.document, Some(&key.kind))?;
            target.enroll_from(&writer, &key.revision, listed, &prior, &old)?;
            let task = self.task.as_ref().ok_or_else(invalid)?;
            task.abort();
            let count = prior.ids().len();
            Ok::<_, io::Error>((count, target.head(&writer).ok_or_else(invalid)?))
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
            stamps: Files::new(),
            indexed: None,
        };
        let copy = Local {
            state,
            writer: Some(writer),
            stock: Some(current),
            wake: &signal.wake,
            deliver: false,
        };
        copy.verify()?;
        let mut timing = Attempt::new(Operation::StockUpdate, Stage::Scan);
        let input = worker::Inputs::read(&book, copy, false);
        if let Some(failure) = self.stock_failure.as_ref().filter(|f| f.unchanged(&input)) {
            return Err(failure.kind.into());
        }
        book.stamps = std::mem::take(&mut self.stock_files);
        timing.enter(Stage::Capture);
        let result = book.capture_observed(copy, None, input.files.clone());
        self.stock_files = book.stamps;
        self.stock_failure = match &result {
            Err(e) if input.files.is_some() && e.kind() == io::ErrorKind::InvalidData => Some(
                worker::Failure::new(self.stock_failure.take(), input, e.kind(), None),
            ),
            _ => None,
        };
        if !matches!(result, Ok(false)) {
            timing.finish(&result);
        }
        if result? {
            signal.wake.notify_one();
        }
        Ok(())
    }

    // Pin the original save. The listing and upload must reflect any later
    // local observations made while waiting to register this notebook.
    pub(super) fn initial<'a>(&self, log: &'a Journal) -> io::Result<Option<(&'a str, String)>> {
        let Some(first) = log.initial() else {
            return Ok(None);
        };
        Ok(Some((
            first,
            log.live_head(&self.library).ok_or_else(invalid)?,
        )))
    }

    // A blocked first publication still counts as pending. Only the exact
    // selection already checked may use the normal idle scan interval.
    fn validation_deferred(&self, now: std::time::Instant) -> bool {
        // A remote registration starts a handoff. Its download can
        // complete without changing this local writer's tip.
        if self.target.is_some() {
            return false;
        }
        self.checked.as_ref().is_some_and(|check| {
            check.retry.is_some_and(|deadline| deadline > now)
                && self
                    .log
                    .as_ref()
                    .and_then(|log| log.try_lock().ok())
                    .and_then(|log| log.live_head(&self.library))
                    .is_some_and(|tip| tip == check.tip)
        })
    }

    // An expired deadline permits another check. It cannot clear a
    // failure. Keep the last result visible while the writer is busy,
    // until we can observe a new selection or a handoff.
    fn validation_pending(&self) -> bool {
        let (Some(log), Some(check)) = (&self.log, &self.checked) else {
            return false;
        };
        self.target.is_none()
            && self.joined.is_none()
            && check.retry.is_some()
            && log.try_lock().map_or(true, |log| {
                log.live_head(&self.library).as_ref() == Some(&check.tip)
            })
    }

    fn candidate(
        &mut self,
        doc: &str,
        signal: Option<&relay::Signal>,
    ) -> io::Result<Option<Entry>> {
        // A prior upload describes one exact selection, never a newer attempt.
        self.upload = None;
        let Some(mut log) = self.log.as_ref().and_then(|log| log.try_lock().ok()) else {
            return Ok(None);
        };
        let Some((first, tip)) = self.initial(&log)? else {
            return Ok(None);
        };
        log.check_root()?;
        let checked = self.checked.as_ref().filter(|c| c.tip == tip);
        if checked
            .and_then(|c| c.retry)
            .is_some_and(|deadline| deadline > std::time::Instant::now())
        {
            // Already reported this failed check. No registration until
            // another successful validation, including after restart.
            return Ok(None);
        }
        let first = first.to_owned();
        if checked.is_none_or(|c| c.retry.is_some()) {
            let result = verify_member(&log, &tip, doc, Some(&self.kind))
                .and_then(|_| check_pages(&mut log, &tip));
            // Arm under the same journal lock as validation. A new save
            // cannot fall between the failure and the notification request.
            if let Some(signal) = signal {
                signal.wait_for_capture(result.is_err().then_some(&log));
            }
            self.checked = Some(Checked {
                tip: tip.clone(),
                retry: result
                    .as_ref()
                    .err()
                    .map(|_| std::time::Instant::now() + Duration::from_secs(120)),
            });
            result?;
        }
        let bytes = log.read(&tip, "metadata")?.ok_or_else(invalid)?;
        let book = Book {
            library: self.library.clone(),
            key: self.key.clone(),
            kind: self.kind.clone(),
            revision: first,
        };
        let upload = weft_revisions::relay::FirstSave::prepare(&log, &book, &tip)?;
        let indexed = upload.indexed();
        self.upload = Some(upload);
        Ok(Some(Entry {
            document: doc.to_owned(),
            excluded: false,
            trashed_by: BTreeSet::new(),
            metadata: String::from_utf8(bytes).map_err(|_| invalid())?,
            indexed,
            book: Some(book),
        }))
    }
}

impl Directory {
    pub(super) fn enrollment_due(&self) -> bool {
        let now = std::time::Instant::now();
        self.local.books.iter().any(|(doc, p)| {
            !self.hidden.contains(doc) && p.joined.is_none() && !p.validation_deferred(now)
        })
    }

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

    // Record exactly the files we saw, even before metadata, pages or the
    // backing PDF arrive. This private record never creates a live page.
    pub(super) fn keep_partial(
        &mut self,
        doc: &str,
        store: &Store,
        siblings: &Files,
        current: &dyn Fn() -> bool,
    ) -> io::Result<Files> {
        let root = &store.xochitl_dir;
        let scan = || {
            let mut files = available_files(
                root,
                doc,
                &["metadata", "content", "pagedata", "pdf", "epub"],
            )?;
            for (key, (path, _)) in siblings {
                add(&mut files, format!("remote/{key}"), path.clone())?;
            }
            scan_pages(files, store, doc)
        };
        let files = scan()?;
        if files.is_empty() || !current() {
            return Err(invalid());
        }
        if store.stock_owns_index
            && self
                .local
                .books
                .get(doc)
                .is_some_and(|p| p.stock && p.stock_files == files)
        {
            // The ordinary writer already holds this exact generation.
            return Ok(files);
        }
        // No catalogue proves the meaning of an unfamiliar loose file.
        // Retain its exact name and bytes before keeping the handoff pending.
        let loose = !files.contains_key("metadata")
            && !files.contains_key("content")
            && files.keys().any(|k| opaque::opaque(k));
        self.archive(doc, store, true, files.clone(), |saved| {
            if !current() || &scan()? != saved {
                return Err(invalid());
            }
            Ok(())
        })?;
        if loose {
            return Err(invalid());
        }
        Ok(files)
    }

    fn discover(&mut self, doc: String, store: &Store) -> io::Result<Option<Entry>> {
        store.check_local_lock(&doc)?;
        let path = store.xochitl_dir.join(format!("{doc}.metadata"));
        let bytes = read(&path)?;
        let meta: serde_json::Value = serde_json::from_slice(&bytes)?;
        if meta["deleted"] == true || meta["parent"] == "trash" || store.excluded(&doc) {
            return Ok(None);
        }
        // A parent can arrive after its children. Preserve a partial copy
        // and report it pending until the native path can be verified.
        let parent = parent(&meta).ok_or_else(invalid)?;
        if store.parent_trashed(&doc, parent).ok_or_else(invalid)? {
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
                    trashed_by: BTreeSet::new(),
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
    ) -> io::Result<()> {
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
                    if stock.is_none() {
                        if self
                            .keep_partial(&doc, &state.store, &Files::new(), &|| true)
                            .is_ok()
                        {
                            partial.insert(doc);
                        } else {
                            eprintln!("Encrypted discovery pending: {}", e.kind());
                        }
                    }
                }
                _ => (),
            }
        }
        if stock.is_none() {
            self.incomplete[side].retain(|doc, _| partial.contains(doc));
        }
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
                // This reads the journal, not the PDF or EPUB. A journal
                // error cannot establish that the source is oversized.
                let mut failed = || {
                    if pending.stock || !registered.contains(&doc.to_ascii_lowercase()) {
                        skipped.insert(doc.clone(), false);
                    }
                };
                // Pending keys are local and outside directory decoding.
                // Only touch a scope path after validating its component.
                if pending.library.len() != 32
                    || !pending.library.bytes().all(|b| b.is_ascii_hexdigit())
                {
                    failed();
                    continue;
                }
                let path = self.path.join(&pending.library);
                let Ok(prior) = FailedOpen::prior(pending.failed_open.as_ref(), None, &path) else {
                    failed();
                    continue;
                };
                let enrollment = Enrollment {
                    document: doc.clone(),
                    library: pending.library.clone(),
                    key: pending.key.clone(),
                    from: None,
                };
                let mut rejected = None;
                let open = || {
                    let kind = Some(pending.kind.clone());
                    // Fresh scopes have no replay. Stock must preserve its
                    // physical files in this stopped generation.
                    if pending.stock
                        || (!self.opening.jobs.contains_key(&pending.library)
                            && restore::absent(&path)?)
                    {
                        return enrollment.open(
                            &self.path,
                            Home::Library(&self.home),
                            Some(sync),
                            kind,
                            writer.as_deref(),
                        );
                    }
                    let root = self.path.clone();
                    let home = self.home.clone();
                    let prepared = self.opening.pending(&pending.library, move || {
                        Parsed::replay(enrollment, &root, &home, None, None, prior)
                    })?;
                    // Only a current discovery pass may attach a writer.
                    let enrollment = prepared.enrollment;
                    if enrollment.document != *doc || enrollment.key != pending.key {
                        return Err(invalid());
                    }
                    rejected = prepared.failed;
                    let (journal, _) = prepared.result?;
                    crate::native_capture::private_child(&self.home, &path)?;
                    journal.check_root()?;
                    let mut remote = sync.connect(&pending.library, None)?;
                    remote.select_book();
                    enrollment.finish(journal, Some(remote), kind, None)
                };
                match open() {
                    Ok(book) => {
                        pending.failed_open = None;
                        pending.log = Some(book.journal.clone());
                        // Capture locally until the directory and first save commit together.
                        pending.task = Some(start(
                            book,
                            state,
                            registry,
                            true,
                            relay::Priority::Backfill,
                        ));
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        failed();
                        continue;
                    }
                    Err(e) => {
                        pending.failed_open =
                            rejected.or_else(|| FailedOpen::new(None, &path, &e, prior));
                        failed();
                        eprintln!("Encrypted capture pending: {}", e.kind());
                        continue;
                    }
                }
            }
            if let (Some(writer), Some(active)) = (writer, stock) {
                if let Err(e) =
                    pending.capture_stock(doc, &writer, state, registry, &|| active(doc))
                {
                    skipped.insert(doc.clone(), e.kind() == io::ErrorKind::FileTooLarge);
                    eprintln!("Encrypted paired registration pending: {}", e.kind());
                    continue;
                }
            }
            // Follow a competing registration only after a verified handoff.
            if registered.contains(&doc.to_ascii_lowercase()) {
                continue;
            }
            // A persisted writer can predate the source check. Count only
            // uncaptured local state, not a completed save awaiting the relay.
            let signal = if pending.stock {
                None
            } else {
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
                signal.map(|(_, s)| s.clone())
            };
            match pending.candidate(doc, signal.as_deref()) {
                Ok(Some(entry)) => additions.push(entry),
                Err(e) => {
                    eprintln!("Encrypted registration pending: {}", e.kind());
                }
                _ => (),
            }
        }
        // Local capture can be complete before a notebook passes its
        // first publication checks. Sample both copies even when offline.
        let registration_pending = self
            .local
            .books
            .iter()
            .filter(|(doc, pending)| {
                pending.validation_pending()
                    && !registered.contains(&doc.to_ascii_lowercase())
                    && !self.hidden.contains(*doc)
                    && !(pending.stock && self.trash[1].contains_key(*doc))
            })
            .count();
        {
            let mut progress = self.offline.0.lock().unwrap();
            progress.registration_pending = registration_pending;
            progress.scanned = true;
            progress.skipped[side] = skipped;
        }
        if additions.is_empty() {
            return Ok(());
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
        // Only register children with a live path in the shared directory.
        // A folder in a peer's Trash can still exist on this tablet.
        let mut folders = BTreeMap::new();
        for e in entries
            .iter()
            .chain(&*ready)
            .chain(&additions)
            .filter(|e| e.book.is_none() && e.trashed_by.is_empty())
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
        Ok(())
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn blocked_registration_sleeps_between_scans_and_wakes_on_each_late_photo() -> io::Result<()>
{
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let native = live.path().canonicalize()?;
    let sync = Arc::new(serde_json::from_value::<relay::Connection>(
        serde_json::json!({
            "relay":"http://127.0.0.1:1", "token":format!("che_{}", "1".repeat(64)), "replica":"2".repeat(32)
        }),
    )?);
    let mut dir = Key {
        library: "a".repeat(32),
        key: "b".repeat(64),
        from: "c".repeat(64),
        pins: None,
    }
    .open(&sync, &tmp.path().canonicalize()?, &native)?;
    let state = AppState {
        store: Store::new(native.clone()),
        dbus: None,
        events: tokio::sync::broadcast::channel(1).0,
        firmware: String::new(),
        model: String::new(),
    };
    let doc = "11111111-2222-3333-4444-555555555551";
    let a = "11111111-2222-3333-4444-555555555552";
    let b = "11111111-2222-3333-4444-555555555553";
    fs::write(
        native.join(format!("{doc}.metadata")),
        br#"{"type":"DocumentType","visibleName":"Book","parent":""}"#,
    )?;
    fs::write(
        native.join(format!("{doc}.content")),
        format!(r#"{{"fileType":"notebook","pages":["{a}","{b}"]}}"#),
    )?;
    let scene = stock_photo_placement();
    let photo = weft_revisions::ink::images(&scene).unwrap().pop().unwrap();
    for page in [a, b] {
        fs::create_dir_all(native.join(doc).join(page))?;
        fs::write(state.store.page_path(doc, page), &scene)?;
    }
    let registry = Registry::default();
    let root = relay::Signal::new(&dir.journal.lock().unwrap());
    registry
        .lock()
        .unwrap()
        .insert(String::new(), (dir.library.clone(), root.clone()));
    let scan = |dir: &mut Directory, listed: &[Entry]| {
        let mut additions = Vec::new();
        dir.scan(listed, &sync, &state, &registry, None, &mut additions)?;
        Ok::<_, io::Error>(additions)
    };
    assert!(scan(&mut dir, &[])?.is_empty());
    let writer = registry.lock().unwrap()[doc].1.clone();
    tokio::time::timeout(Duration::from_secs(4), root.received.notified()).await?;
    assert!(scan(&mut dir, &[])?.is_empty());
    let health = |dir: &Directory| {
        let mut report = serde_json::json!({});
        dir.offline.report(&mut report);
        report
    };
    assert_eq!(
        health(&dir),
        serde_json::json!({"historyPending":0,"registrationPending":1})
    );
    // A worker holding the journal must not hide the last failed check
    // or delay the next scan while it records a possible fix.
    {
        let journal = dir.local.books[doc].log.clone().unwrap();
        let _writing = journal.lock().unwrap();
        assert!(scan(&mut dir, &[])?.is_empty());
        assert_eq!(health(&dir)["registrationPending"], 1);
        assert!(dir.enrollment_due());
    }
    // Each failed check arms a new deadline. A stable pending count alone
    // would also pass if every unrelated discovery pass rechecked this book.
    let retry_at = |dir: &Directory| {
        let checked = dir.local.books[doc].checked.as_ref().unwrap();
        checked.retry.unwrap()
    };
    let first_retry = retry_at(&dir);
    let before = writer.report_state();
    assert!(before.1 && before.2);
    assert_eq!(dir.enrolling(), 1);
    // Count actual directory passes scheduled over 119 virtual seconds.
    // No task, receipt or watch signal is injected during these idle ticks.
    for (window, expected) in [(false, 3), (true, 11)] {
        let mut due = dir.scan_interval(window).as_secs();
        let mut passes = 0;
        for now in 1..120 {
            if now == due {
                assert!(scan(&mut dir, &[])?.is_empty());
                assert_eq!(retry_at(&dir), first_retry);
                passes += 1;
                due = now + dir.scan_interval(window).as_secs();
            }
        }
        assert_eq!(passes, expected);
        assert_eq!(health(&dir)["registrationPending"], 1);
    }
    dir.retry_listing = true;
    assert_eq!(dir.scan_interval(true), Duration::from_secs(1));
    dir.retry_listing = false;
    // An unrelated new notebook must still advance, even if the first
    // book cannot complete. A competing listing can reuse its paused writer.
    let other = "11111111-2222-3333-4444-555555555554";
    let sheet = "11111111-2222-3333-4444-555555555555";
    fs::write(
        native.join(format!("{other}.metadata")),
        br#"{"type":"DocumentType","visibleName":"Other","parent":""}"#,
    )?;
    fs::write(
        native.join(format!("{other}.content")),
        format!(r#"{{"fileType":"notebook","pages":["{sheet}"]}}"#),
    )?;
    fs::create_dir_all(native.join(other).join(sheet))?;
    fs::write(state.store.page_path(other, sheet), &scene)?;
    let png = include_bytes!("../../../../../fixtures/test-photo.png");
    fs::write(native.join(other).join(sheet).join(&photo), png)?;
    let _ = scan(&mut dir, &[])?;
    assert_eq!(dir.scan_interval(true), Duration::from_secs(1));
    tokio::time::timeout(Duration::from_secs(4), root.received.notified()).await?;
    let listed = scan(&mut dir, &[])?;
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].document, other);
    assert_eq!(health(&dir)["registrationPending"], 1);
    let other_writer = registry.lock().unwrap()[other].1.clone();
    {
        let mut log = dir.local.books[other].log.as_ref().unwrap().lock().unwrap();
        other_writer.wait_for_capture(Some(&log));
        let inventory = log.inventory();
        log.confirm(&inventory)?;
    }
    let mut open = dir
        .enroll(&listed[0], &sync, &state, &registry)
        .await?
        .unwrap();
    let task = open.task.take().unwrap();
    task.abort();
    let _ = task.await;
    assert!(other_writer.paused());
    {
        let mut log = open.journal.lock().unwrap();
        let previous = log.ids().len();
        log.capture(
            &open.key.library,
            [Ok(("pagedata".into(), b"Blank\n".to_vec()))],
            || Ok(()),
        )?;
        assert!(log.ids().len() > previous);
        assert!(!other_writer.registration_changed(&log, &open.key.library));
    }
    dir.local.books.remove(other);
    assert!(scan(&mut dir, &listed)?.is_empty());
    assert_eq!(retry_at(&dir), first_retry);
    assert_eq!(dir.scan_interval(true), Duration::from_secs(10));
    // Another device registered the same notebook while local admission
    // was deferred. Its download can finish without a local file event.
    let waiting = dir.local.books.get_mut(doc).unwrap();
    let target = listed[0].book.clone().unwrap();
    assert_ne!(waiting.library, target.library);
    waiting.target = Some(target);
    assert_eq!(dir.scan_interval(false), Duration::from_secs(1));
    assert_eq!(dir.scan_interval(true), Duration::from_secs(1));
    assert!(scan(&mut dir, &listed)?.is_empty());
    assert!(health(&dir)["registrationPending"].is_null());
    dir.local.books.get_mut(doc).unwrap().target = None;
    dir.hidden.insert(doc.into());
    assert!(scan(&mut dir, &listed)?.is_empty());
    assert!(health(&dir)["registrationPending"].is_null());
    dir.hidden.remove(doc);
    let mut registered = listed[0].clone();
    registered.document = doc.into();
    assert!(scan(&mut dir, &[listed[0].clone(), registered])?.is_empty());
    assert!(health(&dir)["registrationPending"].is_null());
    assert!(scan(&mut dir, &listed)?.is_empty());
    assert_eq!(health(&dir)["registrationPending"], 1);
    assert_eq!(dir.scan_interval(false), Duration::from_secs(30));
    assert_eq!(dir.scan_interval(true), Duration::from_secs(10));
    // These pages name the same asset but must retain different bytes.
    let alternate = base64::Engine::decode(
        &base64::engine::general_purpose::STANDARD,
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC",
    )
    .unwrap();
    let assets = [(a, png.as_slice()), (b, alternate.as_slice())];
    for (page, image) in assets {
        fs::write(native.join(doc).join(page).join(&photo), image)?;
        writer.received.notify_one();
        tokio::time::timeout(Duration::from_secs(4), root.received.notified()).await?;
        assert_eq!(dir.scan_interval(true), Duration::from_secs(1));
        let ready = scan(&mut dir, &listed)?;
        if page == a {
            // One photo is still absent. No status bit changed, yet the
            // first verified append woke validation and armed it again.
            assert_eq!(writer.report_state(), before);
            assert_eq!(health(&dir)["registrationPending"], 1);
            assert!(ready.is_empty());
            let second_retry = retry_at(&dir);
            assert!(second_retry > first_retry);
            assert!(scan(&mut dir, &listed)?.is_empty());
            assert_eq!(retry_at(&dir), second_retry);
            assert_eq!(dir.scan_interval(true), Duration::from_secs(10));
        } else {
            assert_eq!(ready.len(), 1);
            assert_eq!(health(&dir), serde_json::json!({"historyPending":0}));
            let pending = &dir.local.books[doc];
            assert!(pending.upload.is_some());
            let log = pending.log.as_ref().unwrap().lock().unwrap();
            for (sheet, expected) in assets {
                assert!(log.matches_entry("", &format!("{sheet}/{photo}"), expected));
            }
        }
    }
    dir.local.books.get_mut(doc).unwrap().stop().await;
    Ok(())
}
