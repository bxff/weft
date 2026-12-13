//! Only a stopped rm-sync generation may use the second writer. Everything
//! after local capture, including retry and key changes, runs on the book's
//! existing journal and connection.
use super::*;

impl Directory {
    #[cfg(target_os = "linux")]
    pub(super) async fn project(
        &mut self,
        entries: &[Entry],
        registry: &Registry,
        peer: &crate::paired::Peer,
        stock: &AppState,
        sync: &relay::Connection,
        additions: &mut Vec<Entry>,
    ) -> io::Result<()> {
        let mut guard = peer.project().inspect_err(|e| {
            // An active worker still owns the copy. Keep the last scan result.
            if e.kind() != io::ErrorKind::WouldBlock {
                self.offline.0.lock().unwrap().stock_pending = true;
            }
        })?;
        guard.begin_capture();
        let current = || guard.admission.current();
        let changed = self
            .mirror(
                entries,
                registry,
                stock,
                &current,
                guard.has_baseline(),
                (sync, additions),
            )
            .await;
        self.offline.0.lock().unwrap().stock_pending = changed.is_err();
        let changed = changed?;
        if guard.captured() || changed {
            peer.request();
        }
        Ok(())
    }

    // Keep stock's trash on this tablet. A tagged local journal is also
    // evidence against reinstalling a book after stock empties the trash.
    fn keep_trash(
        &mut self,
        state: &AppState,
        local: &mut BTreeMap<String, Native>,
        current: &dyn Fn() -> bool,
    ) -> io::Result<BTreeSet<String>> {
        let store = &state.store;
        let root = &store.xochitl_dir;
        let mut inactive = BTreeSet::new();
        let mut captured = false;
        let mut archive = |doc: &str, native: &Native| -> io::Result<bool> {
            if !native.metadata && native.markers.is_empty() {
                let tagged = !restore::absent(&self.path.join(format!("trash-{doc}")))?;
                if tagged && native.payload {
                    return Err(invalid());
                }
                return Ok(tagged);
            }
            let Some(files) = trash_files(store, doc, native)? else {
                return Ok(false);
            };
            if !current() {
                return Err(invalid());
            }
            if let Some((branch, mut log)) = self.local_history(
                "trash",
                &self.relay.writer,
                doc,
                self.trash.get(doc) != Some(&files),
            )? {
                let manifest = serde_json::to_vec(&files.keys().collect::<Vec<_>>())?;
                let changes = std::iter::once(Ok(("files".into(), manifest)));
                log.capture(
                    &branch,
                    changes.chain(changed_files(&files, &Files::new())),
                    || {
                        if !current() || trash_files(store, doc, native)?.as_ref() != Some(&files) {
                            return Err(invalid());
                        }
                        Ok(())
                    },
                )?;
                self.trash.insert(doc.to_owned(), files);
                captured = true;
            }
            Ok(true)
        };
        for (doc, native) in local.iter_mut() {
            if native.blocked {
                continue;
            }
            match archive(doc, native) {
                Ok(true) => {
                    inactive.insert(doc.clone());
                }
                Ok(false) => (),
                Err(e) => {
                    // Leave the failed document in the uncaptured set. Do
                    // not restore over it or stop other books being saved.
                    native.blocked = true;
                    eprintln!("Encrypted stock inspection pending: {e}");
                }
            }
        }
        // Check for new sidecars once per batch while the stock worker is stopped.
        if captured {
            let latest = documents(root)?;
            inactive.retain(|doc| {
                let native = local.get_mut(doc).unwrap();
                native.blocked = latest.get(doc) != Some(native);
                !native.blocked
            });
        }
        self.archive_folders(store, &inactive, |doc| {
            local.get(doc).is_none_or(|f| !f.metadata)
        })?;
        self.trash.retain(|doc, _| inactive.contains(doc));
        for doc in &inactive {
            local.remove(doc);
        }
        Ok(inactive)
    }

    pub(super) async fn mirror(
        &mut self,
        entries: &[Entry],
        registry: &Registry,
        state: &AppState,
        current: &(dyn Fn() -> bool + Sync),
        baseline: bool,
        (sync, additions): (&relay::Connection, &mut Vec<Entry>),
    ) -> io::Result<bool> {
        if !current() || !state.store.stock_owns_index || state.dbus.is_some() {
            return Err(invalid());
        }
        let root = &state.store.xochitl_dir;
        let (mut local, inactive) = tokio::task::block_in_place(|| {
            let mut files = documents(root)?;
            let inactive = self.keep_trash(state, &mut files, current)?;
            let allowed =
                |doc: &str| current() && files.get(doc).is_some_and(|f| f.metadata && !f.blocked);
            let captured = self.scan(entries, sync, state, registry, Some(&allowed), additions)?;
            for doc in captured {
                if files
                    .get(&doc)
                    .is_some_and(|f| f.siblings.is_empty() && f.markers.is_empty())
                {
                    files.remove(&doc);
                }
            }
            Ok::<_, io::Error>((files, inactive))
        })?;
        let mut visible = BTreeSet::from([String::new()]);
        let mut changed = false;
        let mut result = Ok(());
        for entry in entries {
            if !current() {
                return Err(invalid());
            }
            let doc = &entry.document;
            let meta: serde_json::Value = serde_json::from_str(&entry.metadata)?;
            let parent = meta["parent"].as_str().ok_or_else(invalid)?;
            let files = local.get(doc);
            if meta["deleted"] == true
                || !visible.contains(parent) && !files.is_some_and(|f| f.metadata)
                || inactive.contains(doc)
            {
                continue;
            }
            if files.is_none() {
                match restore::absent(&self.path.join(format!("trash-{doc}"))) {
                    Ok(true) => (),
                    Ok(false) => continue,
                    Err(e) => {
                        result = Err(e);
                        continue;
                    }
                }
            }
            if files.is_some_and(|f| {
                f.blocked
                    || !f.siblings.is_empty()
                        && (!f.metadata
                            || entry.book.is_none() && f.siblings.keys().any(|k| k != "metadata"))
            }) {
                continue;
            }
            let action = if let Some(key) = &entry.book {
                let Some(Some(book)) = self.opened.get_mut(doc) else {
                    continue;
                };
                let deferred = self.local.deferred.contains_key(&key.library);
                let client = registry.lock().unwrap().get(doc).cloned();
                let Some((_, signal)) = client.filter(|(scope, s)| {
                    *scope == key.library
                        && (s.ready()
                            || deferred && s.recording.load(std::sync::atomic::Ordering::Acquire))
                }) else {
                    continue;
                };
                let writer = relay::Relay::book_writer(&self.relay.writer, &key.library, true);
                let copy = Local {
                    state,
                    stock: Some(current),
                    writer: Some(&writer),
                    wake: &signal.wake,
                    deliver: baseline,
                };
                book.project(doc, copy, files, deferred).await
            } else {
                visible.insert(doc.clone());
                if !baseline && files.is_none_or(|f| !f.metadata) {
                    continue;
                }
                self.folder(
                    entry,
                    state,
                    current,
                    baseline,
                    files.and_then(|f| f.siblings.get("metadata")),
                )
            };
            local.remove(doc);
            match action {
                Ok(installed) => changed |= installed,
                Err(e) => result = Err(e),
            }
        }
        result?;
        // Persist changes to the folder agreements before stock can edit again.
        if self.dirty {
            self.persist_enrollment()?;
        }
        if !local.is_empty() || !current() {
            return Err(io::Error::other("Uncaptured stock documents"));
        }
        Ok(changed)
    }
}

impl OpenBook {
    async fn project(
        &mut self,
        doc: &str,
        copy: Local<'_>,
        files: Option<&Native>,
        deferred: bool,
    ) -> io::Result<bool> {
        self.stock_pending = files.is_some_and(|f| !f.siblings.is_empty());
        let mut book = Notebook {
            document: doc.to_owned(),
            library: self.key.library.clone(),
            kind: Some(self.key.kind.clone()),
            journal: self.journal.clone(),
            relay: None,
            stamps: std::mem::take(&mut self.stock),
            indexed: Some(self.indexed.clone()),
        };
        let result = async {
            if deferred
                && files.is_none()
                && !self
                    .journal
                    .lock()
                    .unwrap()
                    .history()
                    .replica_tips()
                    .map_err(io::Error::other)?
                    .is_empty()
            {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            if !book.join(copy, &self.key.revision, deferred).await? {
                return if files.is_some() {
                    Err(io::Error::other("Stock notebook is incomplete"))
                } else {
                    Ok(false)
                };
            }
            if let Some(f) = files.filter(|f| !f.siblings.is_empty()) {
                return book.siblings(copy, &f.siblings).await;
            }
            Ok(book.update(copy).await? || files.is_none_or(|f| !f.metadata))
        }
        .await;
        self.stock = book.stamps;
        result
    }
}

impl Notebook {
    async fn siblings(&mut self, copy: Local<'_>, files: &Files) -> io::Result<bool> {
        // Save the primary first. Keep both files in place while the network
        // task publishes their independent observations and merges them.
        let changed = self
            .update(Local {
                deliver: false,
                ..copy
            })
            .await?;
        let root = &copy.state.store.xochitl_dir;
        let writer = copy.writer.ok_or_else(invalid)?;
        let pending = || io::Error::new(io::ErrorKind::WouldBlock, "Waiting for stock pages");
        let ready = tokio::task::block_in_place(|| {
            if !files.keys().all(|k| self.stamps.contains_key(k)) {
                return Err(invalid());
            }
            let mut log = self.journal.lock().unwrap();
            let start = log.ids().len();
            if files.contains_key("metadata") {
                let live = log.history().head(&self.library).ok_or_else(invalid)?;
                let meta =
                    serde_json::from_slice(&log.read(&live, "metadata")?.ok_or_else(invalid)?)?;
                let parent =
                    weft_revisions::catalogue::document_parent(&meta).ok_or_else(invalid)?;
                if !copy.state.store.can_apply_parent(&self.document, parent) {
                    return Err(invalid());
                }
            }
            let result = log.capture_siblings(
                writer,
                files.keys().map(String::as_str),
                |key| {
                    let (path, stamp) = files
                        .get(key)
                        .or_else(|| self.stamps.get(key))
                        .ok_or_else(invalid)?;
                    read_stamped(path, stamp)
                },
                || {
                    copy.verify()?;
                    if inventory(root, &self.document)? != self.stamps {
                        return Err(invalid());
                    }
                    Ok(())
                },
            );
            if log.ids().len() != start {
                copy.wake.notify_one();
            }
            result
        })?;
        use weft_revisions::SiblingCapture;
        let live = match ready {
            SiblingCapture::Pending => return Err(pending()),
            SiblingCapture::WaitingForImage => return Ok(changed),
            SiblingCapture::Merged(live) => live,
        };
        if !copy.deliver {
            return Ok(changed);
        }
        self.deliver(copy, Some(&live)).await?;
        tokio::task::block_in_place(|| {
            let log = self.journal.lock().unwrap();
            if log.history().head(&self.library).as_ref() != Some(&live) {
                return Err(pending());
            }
            // Check the entire set against the same catalogue before cleanup.
            for (key, (path, _)) in files {
                if !log.verify_entry(&live, key, &discover::read(&path.with_extension(""))?)? {
                    return Err(pending());
                }
            }
            for (path, stamp) in files.values() {
                super::folders::remove_sibling(path, stamp, || copy.verify())?;
            }
            Ok(true)
        })
    }
}

fn trash_files(
    store: &crate::store::Store,
    doc: &str,
    native: &Native,
) -> io::Result<Option<Files>> {
    if native.blocked {
        return Err(invalid());
    }
    let root = &store.xochitl_dir;
    let mut markers = Files::new();
    for ext in &native.markers {
        add(&mut markers, ext.clone(), root.join(format!("{doc}.{ext}")))?;
    }
    // Keep a stock marker privately even after the rest of the item
    // disappeared. A partial backing file is still an uncaptured save.
    if !native.metadata {
        if native.markers.is_empty() || native.payload {
            return Err(invalid());
        }
        return Ok(Some(markers));
    }
    let path = root.join(format!("{doc}.metadata"));
    let meta: serde_json::Value = serde_json::from_slice(&discover::read(&path)?)?;
    let deleted = meta
        .get("deleted")
        .map_or(Some(false), serde_json::Value::as_bool)
        .ok_or_else(invalid)?;
    if !deleted && native.markers.is_empty() {
        use crate::store::Ancestor;
        match store.ancestor(doc, meta["parent"].as_str().ok_or_else(invalid)?) {
            Some(Ancestor::Trash) => (),
            Some(Ancestor::Live) => return Ok(None),
            Some(Ancestor::Cycle) if meta["type"] == "CollectionType" => return Ok(None),
            _ => return Err(invalid()),
        }
    }
    let mut files = match meta["type"].as_str() {
        Some("CollectionType") => {
            Directory::validate_folder(root, doc)?;
            let mut files = Files::new();
            add(&mut files, "metadata".into(), path)?;
            files
        }
        Some("DocumentType") => {
            let files = inventory(root, doc)?;
            let content = serde_json::from_slice(&discover::read(&files["content"].0)?)?;
            weft_revisions::catalogue::complete(&content, None, |key| files.contains_key(key))
                .map_err(io::Error::other)?;
            files
        }
        _ => return Err(invalid()),
    };
    for (key, (path, _)) in &native.siblings {
        add(&mut files, format!("remote/{key}"), path.clone())?;
    }
    files.extend(markers);
    Ok(Some(files))
}

#[derive(Default, PartialEq, Eq)]
struct Native {
    metadata: bool,
    payload: bool,
    blocked: bool,
    siblings: Files,
    markers: BTreeSet<String>,
}

fn documents(root: &Path) -> io::Result<BTreeMap<String, Native>> {
    let mut local = BTreeMap::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name().into_string().map_err(|_| invalid())?;
        let doc = name.split('.').next().unwrap();
        if !uuid(doc) {
            continue;
        }
        let files = local.entry(doc.to_owned()).or_insert_with(Native::default);
        if let Some((_, marker @ ("tombstone" | "cloudarchive"))) = name.split_once('.') {
            files.markers.insert(marker.into());
            continue;
        }
        files.payload |=
            name.strip_suffix(".thumbnails") != Some(doc) || !entry.file_type()?.is_dir();
        files.metadata |= name.strip_suffix(".metadata") == Some(doc);
        if name.strip_suffix(".metadata.remote") == Some(doc) {
            files.blocked |= add(&mut files.siblings, "metadata".into(), entry.path()).is_err();
        } else if name.strip_suffix(".content.remote") == Some(doc) {
            files.blocked |= add(&mut files.siblings, "content".into(), entry.path()).is_err();
        } else {
            files.blocked |= name.ends_with(".remote");
        }
        if name == doc {
            // An unreadable subtree holds this generation just like a
            // sidecar. Finish the other books before returning the error.
            files.blocked |= scan_remote(entry, Some(&mut files.siblings)).is_err();
        }
    }
    Ok(local)
}

fn scan_remote(dir: fs::DirEntry, mut pages: Option<&mut Files>) -> io::Result<()> {
    if !dir.file_type()?.is_dir() {
        return Err(invalid());
    }
    for file in fs::read_dir(dir.path())? {
        let file = file?;
        let name = file.file_name().into_string().map_err(|_| invalid())?;
        if name.ends_with(".remote") {
            let page = name
                .strip_suffix(".rm.remote")
                .filter(|id| uuid(id))
                .ok_or_else(invalid)?;
            add(
                pages.as_deref_mut().ok_or_else(invalid)?,
                format!("{page}/ink"),
                file.path(),
            )?;
        } else if pages.is_some() && uuid(&name) {
            scan_remote(file, None)?;
        }
    }
    Ok(())
}

#[cfg(test)]
fn test_stock(tmp: &Path, live: &Path) -> io::Result<(Directory, relay::Connection, AppState)> {
    let sync = serde_json::from_value(serde_json::json!({
        "relay":"http://127.0.0.1:1", "token":format!("che_{}", "1".repeat(64)), "replica":"2".repeat(32)
    }))?;
    let directory = Key {
        library: "a".repeat(32),
        key: "b".repeat(64),
        from: "c".repeat(64),
    }
    .open(&sync, &tmp.canonicalize()?, &live.canonicalize()?)?;
    let stock = AppState {
        store: crate::store::Store::new(live.canonicalize()?).with_stock_index(),
        dbus: None,
        events: tokio::sync::broadcast::channel(1).0,
        firmware: String::new(),
        model: String::new(),
    };
    Ok((directory, sync, stock))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stock_waits_for_its_first_pass_and_new_editor_session() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let (mut directory, sync, stock) = test_stock(tmp.path(), live.path())?;
    let doc = "00000000-1111-2222-3333-444444444444";
    let entries = [Entry {
        document: doc.into(),
        book: None,
        indexed: None,
        metadata: r#"{"visibleName":"Work","type":"CollectionType","parent":""}"#.into(),
    }];
    let reg = Registry::default();
    let file = live.path().join(format!("{doc}.metadata"));
    let trash = "00000000-1111-2222-3333-444444444445";
    let broken = directory.path.join(format!("trash-{trash}"));
    let marker = live.path().join(format!("{doc}.tombstone"));
    let mut pass = async |signed_in: bool, baseline: bool| {
        directory
            .mirror(
                &entries,
                &reg,
                &stock,
                &|| signed_in,
                baseline,
                (&sync, &mut vec![]),
            )
            .await
    };
    assert!(!pass(true, false).await?);
    assert!(pass(false, true).await.is_err());
    fs::create_dir(live.path().join(format!("{doc}.thumbnails")))?;
    assert!(pass(true, false).await.is_err());
    assert!(!file.exists());
    // A damaged trash journal holds the stock worker across passes,
    // but does not prevent the unrelated folder being installed.
    fs::write(
        live.path().join(format!("{trash}.metadata")),
        br#"{"type":"CollectionType","parent":"trash","visibleName":"Other"}"#,
    )?;
    fs::write(&broken, b"bad journal")?;
    for _ in 0..2 {
        assert!(pass(true, true).await.is_err());
        assert_eq!(fs::read(&file)?, entries[0].metadata.as_bytes());
        assert_eq!(fs::read(&broken)?, b"bad journal");
    }
    fs::remove_file(&broken)?;
    assert!(!pass(true, true).await?);
    // Reject the stock folder's move into itself and restore its parent.
    let mut moved: serde_json::Value = serde_json::from_slice(&fs::read(&file)?)?;
    moved["parent"] = doc.into();
    fs::write(&file, moved.to_string())?;
    assert!(pass(true, true).await?);
    let original = fs::read(&file)?;
    let sibling = live.path().join(format!("{doc}.metadata.remote"));
    fs::write(&sibling, &original)?;
    assert!(pass(true, true).await?);
    assert!(!sibling.exists());
    assert_eq!(fs::read(&file)?, original);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&original)?["parent"],
        ""
    );
    fs::write(
        &file,
        br#"{"type":"CollectionType","parent":"trash","visibleName":"Work"}"#,
    )?;
    assert!(!pass(true, true).await?);
    fs::remove_file(&file)?;
    assert!(!pass(true, true).await?);
    assert!(!file.exists());
    // Reappearing with an older name does not establish a new rename.
    fs::write(
        &file,
        br#"{"type":"CollectionType","parent":"","visibleName":"Older"}"#,
    )?;
    assert!(pass(true, true).await?);
    let restored: serde_json::Value = serde_json::from_slice(&fs::read(&file)?)?;
    assert_eq!(restored["visibleName"], "Work");
    fs::write(&marker, b"")?;
    assert!(!pass(true, true).await?);
    fs::remove_file(&file)?;
    assert!(!pass(true, true).await?);
    assert!(!file.exists());
    fs::remove_file(&marker)?;
    fs::write(&file, original)?;
    fs::write(live.path().join(format!("{doc}.content")), b"page")?;
    assert!(pass(true, true).await.is_err());
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pending_stock_capture_can_advance_offline() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let (mut directory, sync, stock) = test_stock(tmp.path(), live.path())?;
    let doc = "00000000-1111-2222-3333-444444444444";
    // Keep the worker offline until its receipts are replayed below.
    let _pause = relay::TRANSFERS
        .acquire_many(weft_revisions::relay::MAX_TRANSFERS as u32)
        .await
        .unwrap();
    let reg = Registry::default();
    let meta = live.path().join(format!("{doc}.metadata"));
    let content = live.path().join(format!("{doc}.content"));
    let marker = live.path().join(format!("{doc}.tombstone"));
    let remote = live.path().join(format!("{doc}.metadata.remote"));
    let pdf = live.path().join(format!("{doc}.pdf"));
    let create = |page: &str| {
        fs::write(&pdf, b"%PDF-1.7\n%%EOF")?;
        fs::write(
            &meta,
            br#"{"type":"DocumentType","parent":"","visibleName":"Book"}"#,
        )?;
        fs::write(
            &content,
            format!(r#"{{"fileType":"pdf","pages":["{page}"]}}"#),
        )
    };
    let mut pass = async || {
        let mut added = Vec::new();
        directory
            .mirror(&[], &reg, &stock, &|| true, false, (&sync, &mut added))
            .await?;
        assert!(added.is_empty());
        Ok::<_, io::Error>(())
    };
    create("12345678-0000-4000-a000-000000000001")?;
    pass().await?;
    fs::write(&remote, fs::read(&meta)?)?;
    assert!(pass().await.is_err());
    fs::remove_file(remote)?;
    fs::remove_file(&meta)?;
    fs::remove_file(&content)?;
    fs::remove_file(&pdf)?;
    fs::write(&marker, b"")?;
    pass().await?;
    fs::remove_file(&marker)?;
    create("12345678-0000-4000-a000-000000000002")?;
    pass().await?;
    // Receipts alone must not publish the older copy before the new one merges.
    let log = directory.local.books[doc].log.as_ref().unwrap().clone();
    {
        let log = &mut *log.lock().unwrap();
        for id in log.ids().cloned().collect::<Vec<_>>() {
            let (branch, parent) = log.route(&id).unwrap();
            log.receive(
                &id,
                &log.packet(&id)?,
                &branch.to_owned(),
                &parent.to_owned(),
            )?;
        }
    }
    let mut added = vec![];
    directory
        .mirror(&[], &reg, &stock, &|| true, false, (&sync, &mut added))
        .await?;
    directory.local.books.get_mut(doc).unwrap().stop().await;
    assert!(added.is_empty());
    Ok(())
}
