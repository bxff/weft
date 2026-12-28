//! Only a stopped rm-sync generation may use the second writer. Everything
//! after local capture, including retry and key changes, runs on the book's
//! existing journal and connection.
use super::*;

#[cfg(test)]
mod rounds;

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

    // Only Trash can suppress installation on a later empty scan. Leave
    // all other private bytes for the same capture as incomplete live books.
    fn inspect_stock(
        &mut self,
        store: &crate::store::Store,
        local: &mut BTreeMap<String, Native>,
        current: &dyn Fn() -> bool,
    ) -> io::Result<(BTreeSet<String>, BTreeSet<String>)> {
        let root = &store.xochitl_dir;
        let mut inactive = BTreeSet::new();
        let mut empty = BTreeSet::new();
        let mut trashed = BTreeSet::new();
        let mut captured = false;
        let mut inspect = |doc: &str, native: &Native| -> io::Result<()> {
            // A staged install must resume via join, which checks the pin
            // and all staged files before publishing metadata.
            if !native.metadata && native.markers.is_empty() {
                if let Some(Some(book)) = self.opened.get(doc) {
                    let writer =
                        relay::Relay::book_writer(&self.relay.writer, &book.key.library, true);
                    if !restore::absent(&root.join(doc).join(format!(".weft-enroll-{writer}")))? {
                        return Ok(());
                    }
                }
            }
            let hidden = self.hidden.contains(doc);
            let scan = || classify(store, doc, native, hidden);
            match scan()? {
                Stock::Active => return Ok(()),
                Stock::Partial | Stock::Excluded => (),
                Stock::Empty => {
                    empty.insert(doc.to_owned());
                    return Ok(());
                }
                Stock::Trash(files) => {
                    if !current() {
                        return Err(invalid());
                    }
                    captured |= self.archive(doc, store, false, files, |saved| {
                        if !current() || !matches!(scan()?, Stock::Trash(now) if &now == saved) {
                            return Err(invalid());
                        }
                        Ok(())
                    })?;
                    trashed.insert(doc.to_owned());
                }
            }
            inactive.insert(doc.to_owned());
            Ok(())
        };
        for (doc, native) in local.iter_mut() {
            if !native.blocked {
                if let Err(e) = inspect(doc, native) {
                    native.blocked = true;
                    eprintln!("Encrypted stock inspection pending: {}", e.kind());
                }
            }
        }
        // Check for new sidecars once per batch while the worker is stopped.
        if captured {
            let latest = documents(root)?.books;
            trashed.retain(|doc| {
                let native = local.get_mut(doc).unwrap();
                native.blocked = latest.get(doc) != Some(native);
                !native.blocked
            });
        }
        self.archive_folders(store, &trashed, |doc| {
            local.get(doc).is_none_or(|f| !f.metadata)
        })?;
        self.trash[1].retain(|doc, _| trashed.contains(doc));
        for doc in trashed.iter().chain(&empty) {
            local.remove(doc);
        }
        Ok((inactive, empty))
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
        let Inventory {
            books: mut files,
            downloads,
        } = tokio::task::block_in_place(|| documents(root))?;
        // The stopped worker cannot legitimately create a new book or
        // sidecar. Weft can install a book and consume existing sidecars.
        let mut seen: BTreeSet<_> = files.keys().cloned().collect();
        let siblings: BTreeMap<_, _> = files
            .iter()
            .filter(|(_, file)| !file.siblings.is_empty())
            .map(|(doc, file)| (doc.clone(), file.siblings.clone()))
            .collect();
        let downloads = Arc::new(downloads);
        let mut expected = BTreeMap::new();
        let mut stopped = state.clone();
        stopped.store.stopped_downloads = Arc::downgrade(&downloads);
        let state = &stopped;
        let (mut local, inactive, empty) = tokio::task::block_in_place(|| {
            let mut rejected = BTreeMap::new();
            for doc in downloads.keys() {
                match download_inputs(&state.store, doc, files.get(doc)) {
                    Ok(inputs) => {
                        expected.insert(doc.clone(), inputs);
                    }
                    Err(error) => {
                        files.entry(doc.clone()).or_default().blocked = true;
                        rejected.insert(doc.clone(), error.kind() == io::ErrorKind::FileTooLarge);
                    }
                }
            }
            let (inactive, empty) = self.inspect_stock(&state.store, &mut files, current)?;
            let allowed = |doc: &str| {
                current()
                    && !inactive.contains(doc)
                    && files.get(doc).is_some_and(|f| f.metadata && !f.blocked)
            };
            // An unlisted stock book has no editor writer checking its ancestry.
            // Only this stopped generation may release the pending upload.
            for (doc, p) in self.local.books.iter().filter(|(_, p)| p.stock) {
                if let Some((scope, signal)) = registry.lock().unwrap().get(doc) {
                    if *scope == p.library {
                        signal.hide(!allowed(doc) || self.hidden.contains(doc));
                    }
                }
            }
            self.scan(entries, sync, state, registry, Some(&allowed), additions)?;
            // Discovery replaces the prior status and does not inspect a
            // blocked input. Retain its reason until a scan can read it.
            if !rejected.is_empty() {
                self.offline.0.lock().unwrap().skipped[1].extend(rejected);
            }
            for doc in &empty {
                expected.entry(doc.clone()).or_default();
            }
            for (doc, inputs) in &self.trash[1] {
                expected
                    .entry(doc.clone())
                    .or_insert_with(|| inputs.clone());
            }
            Ok::<_, io::Error>((files, inactive, empty))
        })?;
        let mut visible = BTreeSet::from([String::new()]);
        let mut changed = false;
        let mut result = Ok(());
        let mut repairs = BTreeSet::new();
        let mut withheld = Vec::new();
        let mut holds = Vec::new();
        for entry in entries {
            if !current() {
                return Err(invalid());
            }
            let doc = &entry.document;
            let meta: serde_json::Value = serde_json::from_str(&entry.metadata)?;
            let parent = meta["parent"].as_str().ok_or_else(invalid)?;
            let files = local.get(doc);
            // A previous stock projection may not apply to this scan.
            if let Some(Some(book)) = self.opened.get_mut(doc) {
                book.stock_reader_update = false;
            }
            if meta["deleted"] == true
                || self.no_install.contains(doc) && files.is_none_or(|f| !f.metadata)
                || inactive.contains(doc)
                || self.hidden.contains(doc)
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
                if let Some(Some(book)) = self.opened.get_mut(doc) {
                    if book.stock_state == StockState::Clear {
                        book.stock_state = StockState::Waiting;
                    }
                }
            }
            if !visible.contains(parent) && files.is_none_or(|f| !f.metadata) {
                continue;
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
                if empty.contains(doc) {
                    // Stock can clear a partial download but leave its directory.
                    // Only a first install may claim it. Never remove children.
                    let joined = book.journal.lock().unwrap().head(&writer).is_some();
                    if joined {
                        book.stock_state = StockState::Unresolved;
                        continue;
                    }
                    if !baseline {
                        continue;
                    }
                    copy.verify()?;
                    if let Err(e) = state.store.check_local_lock(doc) {
                        book.stock_state = StockState::Unresolved;
                        result = Err(e);
                        continue;
                    }
                    match fs::remove_dir(root.join(doc)) {
                        Ok(()) => (),
                        Err(e) if e.kind() == io::ErrorKind::DirectoryNotEmpty => continue,
                        Err(e) => return Err(e),
                    }
                }
                let projection = book.project(doc, copy, files, deferred).await;
                signal.held.store(
                    relay::held(&book.journal.lock().unwrap()),
                    std::sync::atomic::Ordering::Release,
                );
                match projection {
                    Ok(Projection::Held(installed, hold)) => {
                        // Keep existing files in local for the full private
                        // archive and recheck below. Never repair this copy.
                        if files.is_none() {
                            withheld.push(doc.as_str());
                        }
                        holds.push((doc, writer, hold));
                        changed |= installed;
                        continue;
                    }
                    // An absent book can also be waiting for its parent.
                    // Any files already here go through keep_partial below.
                    Err(e) if incomplete(&e) => {
                        if baseline
                            && !self.no_install.contains(doc)
                            && files.is_some_and(|f| f.metadata && f.siblings.is_empty())
                        {
                            repairs.insert(doc);
                        }
                        continue;
                    }
                    Ok(Projection::Applied(installed)) => {
                        if installed || files.is_some() {
                            // Only admit the exact stamps captured by the writer or
                            // verified at install. Never bless an unverified rescan.
                            let mut captured = book.stock.clone();
                            if let Some(files) = files {
                                for (key, item) in &files.siblings {
                                    if !installed || !restore::absent(&item.0)? {
                                        captured.insert(format!("remote/{key}"), item.clone());
                                    }
                                }
                            }
                            if installed {
                                expected.insert(doc.clone(), captured);
                            } else {
                                expected.entry(doc.clone()).or_insert(captured);
                            }
                        }
                        Ok(installed)
                    }
                    Err(error) => Err(error),
                }
            } else {
                visible.insert(doc.clone());
                if !baseline && files.is_none_or(|f| !f.metadata) {
                    continue;
                }
                // The folder journal captures metadata alone. Archive other
                // native files before releasing them to the stopped worker.
                if let Some(files) = files {
                    let extra = state.store.extra_paths(doc)?;
                    if !extra.is_empty() {
                        let saved =
                            self.keep_partial(doc, &state.store, &files.siblings, current)?;
                        expected.entry(doc.clone()).or_insert(saved);
                    }
                }
                let proof = expected.entry(doc.clone()).or_default();
                let sibling = files.and_then(|f| f.siblings.get("metadata"));
                if let Some(item) = sibling {
                    proof.insert("remote/metadata".into(), item.clone());
                }
                self.folder(entry, state, current, baseline, sibling, Some(proof))
            };
            match action {
                Ok(installed) => {
                    if installed {
                        seen.insert(doc.clone());
                    }
                    local.remove(doc);
                    changed |= installed;
                }
                Err(e) => {
                    if e.kind() == io::ErrorKind::FileTooLarge {
                        self.offline.0.lock().unwrap().skipped[1].insert(doc.clone(), true);
                    }
                    result = Err(e);
                }
            }
        }
        // A failed inspection or capture cannot count as confirmed even
        // when the editor writer is current and private archival must wait.
        for doc in local.keys() {
            if let Some(Some(book)) = self.opened.get_mut(doc) {
                book.stock_state = StockState::Unresolved;
            }
        }
        // A malformed sibling cannot authorize release. Still preserve safe
        // originals, including unfamiliar .remote files, while this stopped
        // generation is ours. One bad path must not skip every later book.
        tokio::task::block_in_place(|| {
            self.incomplete[1].retain(|doc, _| local.contains_key(doc));
            for (doc, native) in &local {
                if !current() {
                    return Err(invalid());
                }
                if native.markers.is_empty() {
                    match self.keep_partial(doc, &state.store, &native.siblings, current) {
                        Ok(inputs) => {
                            expected.entry(doc.clone()).or_insert(inputs);
                        }
                        Err(error) => result = result.and(Err(error)),
                    }
                }
                if native.blocked || !native.markers.is_empty() {
                    result = result.and(Err(invalid()));
                }
            }
            result
        })?;
        // Persist changes to the folder agreements before stock can edit again.
        if self.dirty {
            self.persist_enrollment()?;
        }
        // Registration and merge eligibility can depend on a later stock
        // pass. Release this pass only after every remaining input is safe.
        tokio::task::block_in_place(|| {
            let recheck = |expected: &BTreeMap<String, Files>| {
                if !current() {
                    return Err(invalid());
                }
                let latest = documents(root)?;
                if latest.downloads != *downloads
                    || latest.books.iter().any(|(doc, file)| {
                        file.blocked
                            || !seen.contains(doc)
                            || file.siblings.iter().any(|(key, item)| {
                                siblings.get(doc).and_then(|files| files.get(key)) != Some(item)
                            })
                    })
                    || downloads.keys().any(|doc| !expected.contains_key(doc))
                    || !still_captured(&local, &withheld, &latest.books)
                {
                    return Err(invalid());
                }
                for (doc, inputs) in expected {
                    if download_inputs(&state.store, doc, latest.books.get(doc))? != *inputs {
                        return Err(invalid());
                    }
                }
                Ok(())
            };
            if !repairs.is_empty() {
                recheck(&expected)?;
            }
            // Only after the stopped inventory is durably archived. The next
            // scan re-reads any repair through normal enrollment.
            for doc in repairs {
                let Some(saved) = self.incomplete[1].get(doc) else {
                    continue;
                };
                let book = self.opened[doc].as_ref().ok_or_else(invalid)?;
                let writer = relay::Relay::book_writer(&self.relay.writer, &book.key.library, true);
                if let Some(verified) =
                    book.align_stock(&state.store, doc, &writer, saved, current)?
                {
                    changed = true;
                    expected.insert(doc.clone(), verified);
                }
            }
            // The directory scan checks sidecars and membership. Also
            // fence same-name edits to the primary and new install markers
            // right before the stopped generation can be handed back.
            recheck(&expected)?;
            for (doc, writer, hold) in holds {
                // recheck() verified every archived file, including siblings.
                if matches!(&hold.primary, HeldPrimary::Partial(files) if expected.get(doc) != Some(files))
                    || !hold.unchanged(&state.store, doc)?
                {
                    return Err(invalid());
                }
                // The relay can advance while other books are archived.
                // Ordinary progress leaves the original hold eligible.
                let Some(Some(book)) = self.opened.get(doc) else {
                    return Err(invalid());
                };
                let log = book.journal.lock().unwrap();
                log.check_root()?;
                if log.install_blocked() || log.head(&writer).is_some() != hold.joined {
                    return Err(invalid());
                }
            }
            // Archived Trash bypasses OpenBook::project. Retire its old
            // pending flag only after the stopped scan has succeeded.
            for doc in self.trash[1].keys() {
                if let Some(Some(book)) = self.opened.get_mut(doc) {
                    book.stock_state = StockState::Clear;
                }
            }
            Ok(changed)
        })
    }
}

impl OpenBook {
    fn align_stock(
        &self,
        store: &crate::store::Store,
        doc: &str,
        writer: &str,
        saved: &Files,
        current: &dyn Fn() -> bool,
    ) -> io::Result<Option<Files>> {
        let root = &store.xochitl_dir;
        let log = self.journal.lock().unwrap();
        let Some(pin) = log.head(&self.key.library) else {
            return Ok(None);
        };
        let joined = log.head(writer);
        if !log.is_confirmed(&pin)
            || !saved.contains_key("content")
            || !restore::absent(&root.join(doc).join(format!(".weft-enroll-{writer}")))?
            || log.read(&pin, "document")?.as_deref() != Some(doc.as_bytes())
        {
            return Ok(None);
        }
        let mut missing = native_keys(&log, &pin, log.keys(&pin))?;
        missing.remove("document");
        // Keep the first join atomic from the writer's perspective. A legacy
        // template sidecar is the only possible extra file here.
        let sidecar = (!missing.contains("pagedata"))
            .then(|| saved.get("pagedata"))
            .flatten();
        for key in saved.keys() {
            if !missing.remove(key.as_str()) && key != "pagedata" {
                return Ok(None);
            }
        }
        if relay::held(&log) {
            return Ok(None);
        }
        let mut photo = None;
        let mut unresolved = false;
        for key in missing {
            if log.local_backup(&pin, key) {
                continue;
            }
            let Some((page, name)) = key
                .split_once('/')
                .filter(|(page, name)| uuid(page) && valid_asset_filename(name))
            else {
                return Ok(None);
            };
            if unreferenced_photo(&log, &pin, key, saved)? {
                continue;
            }
            // A live image can be missing alongside an unused one. Restore
            // the referenced image first, regardless of filename order.
            unresolved = true;
            if photo.is_none()
                && log
                    .read(&pin, &format!("{page}/ink"))?
                    .and_then(|ink| weft_revisions::ink::images(&ink))
                    .is_some_and(|names| names.iter().any(|n| n == name))
            {
                photo = Some((key, page, name));
            }
        }
        if unresolved && photo.is_none() {
            return Ok(None);
        }
        let (path, stamp) = &saved["content"];
        let source = read_stamped(path, stamp)?;
        let mut target = log.read(&pin, "content")?.ok_or_else(invalid)?;
        let Some((file, stamp)) = saved.get("metadata") else {
            return Ok(None);
        };
        let listing = read_stamped(file, stamp)?;
        let original = log.read(&pin, "metadata")?.ok_or_else(invalid)?;
        // A reading change is independent of a layout repair, image
        // download or sidecar cleanup. Keep it on disk for normal capture.
        let needs_listing =
            original != listing && !log.independent_file(&pin, "metadata", &listing)?;
        let mut install_content =
            source != target && !log.independent_file(&pin, "content", &source)?;
        if joined.is_some()
            && (photo.is_none() || install_content || needs_listing || sidecar.is_some())
        {
            return Ok(None);
        }
        let mut repair_listing = None;
        if sidecar.is_some()
            || needs_listing
            || install_content && !weft_revisions::catalogue::same_stock_sheets(&target, &source)
        {
            use weft_revisions::catalogue::{
                generated_stock_copy, legacy_blank_layout, paired_layout,
            };
            let compatible = if let Some((file, stamp)) = sidecar {
                legacy_blank_layout(
                    &target,
                    &source,
                    &original,
                    &listing,
                    &read_stamped(file, stamp)?,
                )
            } else if let Some(layout) = paired_layout(&target, &source, &original, &listing) {
                target = layout;
                install_content &= source != target;
                true
            } else {
                generated_stock_copy(&target, &source, &original, &listing)
            };
            if !compatible {
                return Ok(None);
            }
            if needs_listing {
                repair_listing = Some((file, original));
            }
        }
        if !install_content && repair_listing.is_none() && photo.is_none() && sidecar.is_none() {
            return Ok(None);
        }
        // Exact bytes for all ink, photos and source chunks. Never treat a
        // missing annotation or a new source as an encoding difference.
        for input in changed_files(root, saved, &Files::new()) {
            let (key, bytes) = input?;
            if key != "content"
                && !log.verify_entry(&pin, &key, &bytes)?
                && !(key == "metadata"
                    && (repair_listing.is_some() || log.independent_file(&pin, &key, &bytes)?))
                && !(key == "pagedata"
                    && (sidecar.is_some() || log.initialized_file(&pin, &key, &bytes)?))
            {
                return Ok(None);
            }
        }
        let check = || {
            if !current() || store.hidden(doc)? || window::settled(store, doc)? != *saved {
                return Err(invalid());
            }
            Ok(())
        };
        // A repair changes one file. Preserve the proofs for all the others.
        let mut verified = saved.clone();
        if let Some((file, original)) = repair_listing.filter(|_| photo.is_none()) {
            // Recheck the entire inventory on the next pass. If interrupted,
            // the generated catalogue is still recognizable on its own.
            crate::store::atomic_write_checked(file, &original, check)?;
            super::folders::record_file(&mut verified, "metadata", file, &original)?;
        } else if let Some((key, page, name)) = photo {
            if !weft_revisions::catalogue::document_pages(&target)
                .is_ok_and(|pages| pages.iter().any(|id| id == page))
            {
                return Ok(None);
            }
            let photo = log.read(&pin, key)?.ok_or_else(invalid)?;
            if let Some(tip) = joined {
                let ink = format!("{page}/ink");
                let Some(scene) = log.read(&pin, &ink)? else {
                    return Ok(None);
                };
                if !log.verify_entry(&tip, key, &photo)? || !log.verify_entry(&tip, &ink, &scene)? {
                    return Ok(None);
                }
            }
            if !weft_revisions::catalogue::valid_image(name, &photo) {
                return Ok(None);
            }
            check()?;
            let dir = root.join(doc).join(page);
            if restore::absent(&dir)? {
                fs::create_dir(&dir)?;
                sync_directory(&root.join(doc))?;
            }
            let path = dir.join(name);
            crate::store::install_new_file(&path, &photo, 0o666, check)?;
            super::folders::record_file(&mut verified, key, &path, &photo)?;
        } else if install_content {
            crate::store::atomic_write_checked(path, &target, check)?;
            super::folders::record_file(&mut verified, "content", path, &target)?;
        } else if let Some((file, stamp)) = sidecar {
            // Both catalogues now express the exact archived blank template.
            super::folders::remove_sibling(file, stamp, check)?;
            verified.remove("pagedata");
        }
        Ok(Some(verified))
    }

    async fn project(
        &mut self,
        doc: &str,
        copy: Local<'_>,
        files: Option<&Native>,
        deferred: bool,
    ) -> io::Result<Projection> {
        copy.verify()?;
        let mut book = Notebook {
            document: doc.to_owned(),
            library: self.key.library.clone(),
            kind: Some(self.key.kind.clone()),
            journal: self.journal.clone(),
            relay: None,
            stamps: std::mem::take(&mut self.stock),
            indexed: Some(self.indexed.clone()),
        };
        let mut input = tokio::task::block_in_place(|| worker::Inputs::read(&book, copy, deferred));
        input.siblings = files.map(|native| native.siblings.clone());
        if let Some(failure) = self.stock_failure.as_ref().filter(|f| f.unchanged(&input)) {
            self.stock = book.stamps;
            self.stock_state = StockState::Unresolved;
            return Err(failure.kind.into());
        }
        // A metadata-only download has no full inventory. Pin its available
        // files before enrollment so disappearance also aborts the handoff.
        let partial = files.filter(|_| input.files.is_none()).and_then(|f| {
            download_inputs(&copy.state.store, doc, Some(f))
                .ok()
                .filter(|present| {
                    !present.contains_key("content") && present.contains_key("metadata")
                })
        });
        let mut captured = None;
        let mut waiting = false;
        let result = async {
            if deferred && files.is_none() && !self.journal.lock().unwrap().fully_confirmed() {
                // With no stock files to preserve, only this install has to wait.
                return Ok(false);
            }
            match book.join_state(copy, &self.key.revision, deferred).await? {
                Join::AwaitingReceipt => {
                    waiting = true;
                    return Ok(false);
                }
                Join::Waiting if files.is_some() => {
                    return Err(io::Error::other("Stock notebook is incomplete"))
                }
                Join::Waiting => return Ok(false),
                Join::Untouched | Join::Recheck => {}
            }
            if let Some(f) = files.filter(|f| !f.siblings.is_empty()) {
                return book.siblings(copy, &f.siblings).await;
            }
            let observed = if self.journal.lock().unwrap().progress() == input.progress {
                input.files.as_ref()
            } else {
                None
            };
            // Finish any interrupted delivery and capture this stock copy
            // before trying a new installation. A reader error during
            // recovery or capture must still hold the entire generation.
            let installed = book
                .update_observed(
                    Local {
                        deliver: false,
                        ..copy
                    },
                    observed,
                )
                .await?;
            captured = Some(installed);
            Ok(book.deliver(copy, None).await? || installed || files.is_none_or(|f| !f.metadata))
        }
        .await;
        self.stock = std::mem::take(&mut book.stamps);
        let pending_files = waiting.then(|| input.files.take()).flatten();
        // Do not release the stopped generation on an unchanged failure.
        // Incomplete downloads and ancestry checks can advance independently.
        self.stock_failure = match &result {
            Err(e) if input.files.is_some() && e.kind() == io::ErrorKind::InvalidData => Some(
                worker::Failure::new(self.stock_failure.take(), input, e.kind(), None),
            ),
            _ => None,
        };
        self.stock_state = match &result {
            Err(_) => StockState::Unresolved,
            Ok(_) if waiting => StockState::Unresolved,
            Ok(_) if relay::held(&self.journal.lock().unwrap()) => StockState::Unresolved,
            Ok(false) if files.is_none() => self.stock_state,
            Ok(_) if files.is_some_and(|f| !f.siblings.is_empty()) => StockState::Unresolved,
            // A valid older copy can join before the first successful
            // batch. The journal still has a delivery for that writer.
            Ok(_)
                if !copy.deliver
                    && copy.writer.is_some_and(|writer| {
                        self.journal.lock().unwrap().needs_install(writer)
                    }) =>
            {
                StockState::Waiting
            }
            Ok(_) => StockState::Clear,
        };
        self.stock_reader_update = result.as_ref().is_err_and(reader_update);
        // A confirmed first projection can lack a photo or a readable ink
        // dependency. Isolate it only when there was no stock copy to capture
        // and this writer has never joined. Recheck absence before admission.
        let first_dependency = files.is_none()
            && captured.is_none()
            && result.as_ref().is_err_and(|e| {
                e.get_ref()
                    .is_some_and(|cause| cause.is::<restore::PendingDependency>())
            });
        // Before the baseline and during deferred enrollment the ordinary
        // inventory cannot see a staged metadata file. Pin absence too.
        let withheld =
            waiting || (matches!(result, Ok(false)) && files.is_none() && captured.is_none());
        if withheld || (self.stock_reader_update || first_dependency) && copy.deliver {
            let writer = copy.writer.ok_or_else(invalid)?;
            let log = self.journal.lock().unwrap();
            let joined = log.head(writer).is_some();
            log.check_root()?;
            if !log.install_blocked()
                && (withheld && !joined || reader_can_wait(files, joined, captured.is_some()))
            {
                drop(log);
                let store = &copy.state.store;
                let hold = InstallHold {
                    joined,
                    primary: match files {
                        None => HeldPrimary::Absent,
                        Some(_) if waiting => match pending_files {
                            Some(complete) => HeldPrimary::Captured(complete),
                            None => HeldPrimary::Partial(partial.ok_or_else(invalid)?),
                        },
                        Some(_) => HeldPrimary::Captured(self.stock.clone()),
                    },
                    marker: store
                        .xochitl_dir
                        .join(doc)
                        .join(format!(".weft-enroll-{writer}")),
                    staged: store.xochitl_dir.join(book.staged_metadata(writer)),
                };
                // Never reinterpret a failed check as a partial download.
                if copy.verify().is_ok() && hold.unchanged(store, doc).unwrap_or(false) {
                    return Ok(Projection::Held(captured.unwrap_or(false), hold));
                }
            }
            if withheld {
                return Err(invalid());
            }
        }
        result.map(Projection::Applied)
    }
}

enum Projection {
    Applied(bool),
    Held(bool, InstallHold),
}

enum HeldPrimary {
    Absent,
    // keep_partial and download_inputs prove this copy even if only
    // metadata has arrived. A full inventory would require .content.
    Partial(Files),
    Captured(Files),
}

struct InstallHold {
    joined: bool,
    primary: HeldPrimary,
    marker: PathBuf,
    staged: PathBuf,
}

impl InstallHold {
    // Only untouched, unstaged files can wait for firmware or a receipt
    // independently of the stopped generation. Never adopt them as a base.
    fn unchanged(&self, store: &crate::store::Store, doc: &str) -> io::Result<bool> {
        store.check_local_lock(doc)?;
        if !restore::absent(&self.staged)? || !restore::absent(&self.marker)? {
            return Ok(false);
        }
        match &self.primary {
            HeldPrimary::Absent => restore::absent(&store.xochitl_dir.join(doc)),
            HeldPrimary::Partial(_) => Ok(true),
            HeldPrimary::Captured(stock) => {
                Ok(!stock.is_empty() && inventory(store, doc)? == *stock)
            }
        }
    }
}

fn still_captured(
    local: &BTreeMap<String, Native>,
    withheld: &[&str],
    now: &BTreeMap<String, Native>,
) -> bool {
    withheld.iter().all(|doc| !now.contains_key(*doc))
        && local.iter().all(|(doc, files)| now.get(doc) == Some(files))
}

fn reader_can_wait(files: Option<&Native>, joined: bool, captured: bool) -> bool {
    match files {
        None => !joined && !captured,
        Some(f) => {
            joined
                && captured
                && f.metadata
                && !f.blocked
                && f.siblings.is_empty()
                && f.markers.is_empty()
        }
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
        let writer = copy.writer.ok_or_else(invalid)?;
        let pending = || io::Error::new(io::ErrorKind::WouldBlock, "Waiting for stock pages");
        let ready = tokio::task::block_in_place(|| {
            let mut log = self.journal.lock().unwrap();
            let live = log.head(&self.library).ok_or_else(invalid)?;
            let start = log.ids().len();
            if files.contains_key("metadata") {
                let meta =
                    serde_json::from_slice(&log.read(&live, "metadata")?.ok_or_else(invalid)?)?;
                let parent =
                    weft_revisions::catalogue::document_parent(&meta).ok_or_else(invalid)?;
                restore::check_destination(&copy.state.store, &self.document, parent)?;
            }
            let result = log.capture_siblings(
                writer,
                files.keys().map(String::as_str),
                |key| self.stamps.contains_key(key),
                |key| {
                    let (path, stamp) = files
                        .get(key)
                        .or_else(|| self.stamps.get(key))
                        .ok_or_else(invalid)?;
                    read_stamped(path, stamp)
                },
                || {
                    copy.verify()?;
                    if inventory(&copy.state.store, &self.document)? != self.stamps
                        || files.values().any(|(path, stamp)| {
                            path.symlink_metadata()
                                .ok()
                                .and_then(|m| FileStamp::from_metadata(&m))
                                .as_ref()
                                != Some(stamp)
                        })
                    {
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
            SiblingCapture::Captured => return Ok(changed),
            SiblingCapture::Merged(live) => live,
        };
        if !copy.deliver {
            return Ok(changed);
        }
        self.deliver(copy, Some(&live)).await?;
        tokio::task::block_in_place(|| {
            let log = self.journal.lock().unwrap();
            if log.head(&self.library).as_ref() != Some(&live) {
                return Err(pending());
            }
            // Delivery can change the primary. Tie each verified byte to
            // its new stamp and keep that inventory through cleanup.
            let primary = inventory(&copy.state.store, &self.document)?;
            for (key, (path, _)) in files {
                let (original, stamp) = primary.get(key).ok_or_else(pending)?;
                if *original != path.with_extension("")
                    || !log.verify_entry(&live, key, &read_stamped(original, stamp)?)?
                {
                    return Err(pending());
                }
            }
            for (path, stamp) in files.values() {
                super::folders::remove_sibling(path, stamp, || {
                    copy.verify_document(&self.document)?;
                    if inventory(&copy.state.store, &self.document)? != primary {
                        return Err(pending());
                    }
                    Ok(())
                })?;
            }
            Ok(true)
        })
    }
}

enum Stock {
    Active,
    Empty,
    Partial,
    Excluded,
    Trash(Files),
}

fn classify(
    store: &crate::store::Store,
    doc: &str,
    native: &Native,
    hidden: bool,
) -> io::Result<Stock> {
    let root = &store.xochitl_dir;
    let mut files = Files::new();
    if native.metadata {
        let path = root.join(format!("{doc}.metadata"));
        let meta: serde_json::Value = serde_json::from_slice(&discover::read(&path)?)?;
        let deleted = meta
            .get("deleted")
            .map_or(Some(false), serde_json::Value::as_bool)
            .ok_or_else(invalid)?;
        let mut trash = deleted || !native.markers.is_empty();
        if !hidden && !trash {
            use crate::store::Ancestor;
            let location = |meta: &serde_json::Value| match store
                .ancestor(doc, meta["parent"].as_str().ok_or_else(invalid)?)
            {
                Some(Ancestor::Cycle) if meta["type"] != "CollectionType" => Err(invalid()),
                Some(place) => Ok(place),
                None => Err(invalid()),
            };
            match location(&meta)? {
                Ancestor::Missing => return Ok(Stock::Partial),
                Ancestor::Trash => trash = true,
                Ancestor::Excluded => (),
                _ => {
                    // The destination of either move may still be downloading.
                    let Some((path, stamp)) = native.siblings.get("metadata") else {
                        return Ok(Stock::Active);
                    };
                    let other = serde_json::from_slice(&read_stamped(path, stamp)?)?;
                    match location(&other)? {
                        Ancestor::Missing => return Ok(Stock::Partial),
                        Ancestor::Excluded | Ancestor::Trash => (),
                        _ => return Ok(Stock::Active),
                    }
                }
            }
        }
        match meta["type"].as_str() {
            Some("CollectionType") => Directory::validate_folder(root, doc)?,
            Some("DocumentType") => (),
            _ => return Err(invalid()),
        }
        if !trash {
            return Ok(Stock::Excluded);
        }
        add(&mut files, "metadata".into(), path)?;
    }
    files.extend(available_files(
        root,
        doc,
        &["content", "pagedata", "pdf", "epub"],
    )?);
    for (key, (path, _)) in &native.siblings {
        add(&mut files, format!("remote/{key}"), path.clone())?;
    }
    let mut files = scan_pages(files, store, doc)?;
    // A loose page or sidecar is never evidence of deletion.
    if !native.metadata && native.markers.is_empty() {
        return Ok(if files.is_empty() {
            Stock::Empty
        } else {
            Stock::Partial
        });
    }
    for ext in &native.markers {
        add(&mut files, ext.clone(), root.join(format!("{doc}.{ext}")))?;
    }
    Ok(Stock::Trash(files))
}

#[derive(Default, PartialEq, Eq)]
struct Native {
    metadata: bool,
    blocked: bool,
    siblings: Files,
    markers: BTreeSet<String>,
}

// A .dirty persists across many stopped scans. Its stamp cannot tell us
// whether the underlying page or a sidecar changed during this scan.
fn download_inputs(
    store: &crate::store::Store,
    doc: &str,
    native: Option<&Native>,
) -> io::Result<Files> {
    let mut files = available_files(
        &store.xochitl_dir,
        doc,
        &[
            "metadata",
            "content",
            "pagedata",
            "pdf",
            "epub",
            "tombstone",
            "cloudarchive",
        ],
    )?;
    if let Some(native) = native {
        if native.blocked {
            return Err(invalid());
        }
        for (key, (path, _)) in &native.siblings {
            // A verified install may already have consumed this sidecar.
            if !restore::absent(path)? {
                add(&mut files, format!("remote/{key}"), path.clone())?;
            }
        }
    }
    scan_pages(files, store, doc)
}

struct Inventory {
    books: BTreeMap<String, Native>,
    downloads: BTreeMap<String, FileStamp>,
}

fn documents(root: &Path) -> io::Result<Inventory> {
    let mut local = BTreeMap::<String, Native>::new();
    let mut downloads = BTreeMap::new();
    let mut markers = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name().into_string().map_err(|_| invalid())?;
        let doc = name.split('.').next().unwrap();
        if !uuid(doc)
            || name.strip_suffix(".thumbnails") == Some(doc) && entry.file_type()?.is_dir()
        {
            continue;
        }
        if name.strip_suffix(".local") == Some(doc) {
            markers.push(doc.to_owned());
            continue;
        }
        if name.strip_suffix(".dirty") == Some(doc) {
            // A notification alone is not a document. DirEntry::metadata
            // never follows symlinks. Leave the worker's marker untouched.
            if let Some(stamp) = entry
                .metadata()
                .ok()
                .and_then(|m| FileStamp::download_marker(&m))
            {
                downloads.insert(doc.to_owned(), stamp);
            } else {
                local.entry(doc.to_owned()).or_default().blocked = true;
            }
            continue;
        }
        let files = local.entry(doc.to_owned()).or_default();
        if let Some((_, marker @ ("tombstone" | "cloudarchive"))) = name.split_once('.') {
            files.markers.insert(marker.into());
            continue;
        }
        files.blocked |= name.strip_suffix(".lock") == Some(doc);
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
            files.blocked |= scan_remote(entry, Some(&mut files.siblings)).unwrap_or(true);
        }
    }
    // A verified format marker alone cannot establish a document. Existing
    // books check their marker during scan_pages, once per inventory.
    for doc in markers {
        if local.contains_key(&doc) {
            continue;
        }
        let path = root.join(format!("{doc}.local"));
        match opaque::local_metadata(root, &doc, &path, false) {
            Ok(true) => (),
            other => local.entry(doc).or_default().blocked = other.is_err(),
        }
    }
    Ok(Inventory {
        books: local,
        downloads,
    })
}

fn scan_remote(dir: fs::DirEntry, mut pages: Option<&mut Files>) -> io::Result<bool> {
    if !dir.file_type()?.is_dir() {
        return Err(invalid());
    }
    let mut blocked = false;
    for file in fs::read_dir(dir.path())? {
        let file = file?;
        let name = file.file_name().into_string().map_err(|_| invalid())?;
        if name.ends_with(".remote") {
            if let (Some(files), Some(page)) = (
                pages.as_deref_mut(),
                name.strip_suffix(".rm.remote").filter(|id| uuid(id)),
            ) {
                add(files, format!("{page}/ink"), file.path())?;
            } else {
                blocked = true;
            }
        } else if pages.is_some() && uuid(&name) {
            blocked |= scan_remote(file, None)?;
        }
    }
    Ok(blocked)
}

#[test]
fn a_reader_hold_requires_no_copy_or_a_captured_primary() {
    assert!(reader_can_wait(None, false, false));
    assert!(!reader_can_wait(None, true, false));
    assert!(!reader_can_wait(None, false, true));
    let mut f = Native::default();
    assert!(!reader_can_wait(Some(&f), true, true));
    f.metadata = true;
    assert!(!reader_can_wait(Some(&f), false, true));
    assert!(!reader_can_wait(Some(&f), true, false));
    assert!(reader_can_wait(Some(&f), true, true));
    f.blocked = true;
    assert!(!reader_can_wait(Some(&f), true, true));
    f.blocked = false;
    f.markers.insert("tombstone".into());
    assert!(!reader_can_wait(Some(&f), true, true));
    f.markers.clear();
    let path = std::env::current_exe().unwrap();
    let stamp = FileStamp::from_metadata(&path.metadata().unwrap()).unwrap();
    f.siblings.insert("metadata".to_owned(), (path, stamp));
    assert!(!reader_can_wait(Some(&f), true, true));
}

#[test]
fn an_unexpected_stock_item_prevents_release() {
    let mut local = BTreeMap::new();
    let mut after = BTreeMap::new();
    let held = ["waiting"];
    assert!(still_captured(&local, &held, &after));
    local.insert("observed".into(), Native::default());
    assert!(!still_captured(&local, &held, &after));
    after.insert("observed".into(), Native::default());
    assert!(still_captured(&local, &held, &after));
    after.insert("waiting".into(), Native::default());
    assert!(!still_captured(&local, &held, &after));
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
        pins: None,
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
async fn stock_projection_recovers_between_files() -> io::Result<()> {
    for case in ["generated", "layout", "legacy", "rotated_pick", "defaults"] {
        let legacy = case == "legacy";
        use weft_revisions::catalogue::{create, PageEntry};
        let tmp = tempfile::tempdir()?;
        let live = tempfile::tempdir()?;
        let root = &live.path().canonicalize()?;
        let (mut dir, sync, stock) = test_stock(tmp.path(), root)?;
        let doc = "00000000-1111-2222-3333-444444444444";
        let page = "10000000-1111-2222-3333-444444444444";
        let pages = [PageEntry {
            id: page.into(),
            template: None,
            last_modified: None,
            file_index: None,
            native_index: None,
        }];
        let (mut metadata, mut content) = create("Book", "", 10, 11, &pages, None).unwrap();
        metadata["lastOpened"] = "0".into();
        content["coverPageNumber"] = (-1).into();
        content["cPages"]["uuids"][0]["first"] = doc.into();
        let sidecar = root.join(format!("{doc}.pagedata"));
        let (listing, projection) = if legacy {
            metadata["lastOpened"] = "12".into();
            content["coverPageNumber"] = 0.into();
            let mut old = content.clone();
            old.as_object_mut().unwrap().remove("cPages");
            old["pages"] = serde_json::json!([page]);
            old["formatVersion"] = 1.into();
            old["lastOpenedPage"] = 0.into();
            let mut listing = metadata.clone();
            listing["lastModified"] = "10".into();
            listing["createdTime"] = "0".into();
            fs::write(&sidecar, b"Blank\n")?;
            (listing, old)
        } else if case == "defaults" {
            let mut other = metadata.clone();
            other.as_object_mut().unwrap().remove("source");
            (other, content.clone())
        } else if case == "rotated_pick" {
            let picked = weft_revisions::catalogue::set_template(
                &serde_json::to_vec(&content)?,
                page,
                "Grid",
                doc,
            )
            .unwrap();
            let mut other: serde_json::Value = serde_json::from_slice(&picked)?;
            other["orientation"] = "landscape".into();
            (metadata.clone(), other)
        } else if case == "layout" {
            let mut layout = content.clone();
            layout["orientation"] = "landscape".into();
            layout["cPages"]["pages"][0]["template"]["value"] = "Grid".into();
            (metadata.clone(), layout)
        } else {
            create("Book", "", 20, 11, &pages, None).unwrap()
        };
        let listing = serde_json::to_vec(&listing)?;
        let projection = serde_json::to_vec(&projection)?;
        let metadata = serde_json::to_vec(&metadata)?;
        let content = serde_json::to_vec(&content)?;
        let scope = "01".repeat(16);
        let writer = relay::Relay::book_writer(&dir.relay.writer, &scope, true);
        fs::create_dir(dir.path.join(&scope))?;
        let mut log = Journal::open(
            &dir.path.join(&scope),
            Vault::new(&[1; 16], &[2; 32]).unwrap(),
        )?;
        let ink = weft_revisions::ink::empty_page(page).unwrap();
        log.capture(
            &scope,
            [
                ("document".into(), doc.as_bytes()),
                ("metadata".into(), &metadata),
                ("content".into(), &content),
                (format!("{page}/ink"), &ink),
            ]
            .map(|(k, v)| Ok((k, v.to_vec())))
            .into_iter(),
            || Ok(()),
        )?;
        let pin = log.initial().unwrap().to_owned();
        log.confirm(&log.inventory())?;
        let key = Book {
            library: scope,
            key: "02".repeat(32),
            kind: "notebook".into(),
            revision: pin,
        };
        let log = Arc::new(Mutex::new(log));
        let meta = root.join(format!("{doc}.metadata"));
        let catalogue = root.join(format!("{doc}.content"));
        fs::create_dir(root.join(doc))?;
        let file = root.join(doc).join(format!("{page}.rm"));
        fs::write(&meta, &listing)?;
        fs::write(&catalogue, &projection)?;
        let pass = || {
            OpenBook::new(&key, &log).align_stock(
                &stock.store,
                doc,
                &writer,
                &inventory(&stock.store, doc)?,
                &|| true,
            )
        };
        fs::write(
            &file,
            include_bytes!("../../../../../fixtures/ferrari-bridge-real-page.rm"),
        )?;
        assert!(pass()?.is_none());
        assert_eq!(fs::read(&meta)?, listing);
        fs::write(&file, ink)?;
        let signal = relay::Signal::new(&log.lock().unwrap());
        signal
            .recording
            .store(true, std::sync::atomic::Ordering::Release);
        let reg = Registry::default();
        reg.lock()
            .unwrap()
            .insert(doc.into(), (key.library.clone(), signal));
        dir.local.deferred.insert(key.library.clone(), 0);
        dir.opened
            .insert(doc.into(), Some(OpenBook::new(&key, &log)));
        let entries = [Entry {
            document: doc.into(),
            metadata: String::from_utf8(metadata.clone()).unwrap(),
            excluded: false,
            trashed_by: BTreeSet::new(),
            book: Some(key),
            indexed: None,
        }];
        let scan = async |dir: &mut Directory| {
            dir.moves.begin(&entries)?;
            dir.mirror(&entries, &reg, &stock, &|| true, true, (&sync, &mut vec![]))
                .await
        };
        assert!(scan(&mut dir).await?);
        assert_eq!(fs::read(&meta)?, metadata);
        if case == "generated" || legacy {
            assert_eq!(fs::read(&catalogue)?, projection);
            if legacy {
                let mut opened: serde_json::Value = serde_json::from_slice(&metadata)?;
                opened["lastOpened"] = "13".into();
                fs::write(&meta, serde_json::to_vec_pretty(&opened)?)?;
            }
            assert!(scan(&mut dir).await?);
        }
        let expected = if case == "rotated_pick" {
            weft_revisions::catalogue::set_template(&content, page, "Grid", doc).unwrap()
        } else {
            content
        };
        assert_eq!(fs::read(&catalogue)?, expected);
        if legacy {
            assert_eq!(fs::read(&sidecar)?, b"Blank\n");
            // The user opened the stock copy between the catalogue write
            // and sidecar cleanup. Keep the new reading time on disk.
            let mut reopened: serde_json::Value = serde_json::from_slice(&fs::read(&meta)?)?;
            assert_eq!(reopened["lastOpened"], "13");
            reopened["lastOpened"] = "14".into();
            let reopened = serde_json::to_vec(&reopened)?;
            fs::write(&meta, &reopened)?;
            assert!(scan(&mut dir).await?);
            assert!(!sidecar.exists());
            assert_eq!(fs::read(&meta)?, reopened);
        }
        assert!(!scan(&mut dir).await?);
        assert!(log.lock().unwrap().head(&writer).is_some());
        assert!(!dir.incomplete[1].contains_key(doc));
        let (_, saved) = dir
            .local_history("stock-partial", &dir.relay.writer, doc, true)?
            .unwrap();
        assert!(saved.ids().any(|id| saved.matches_entry(
            id,
            &archive_key("content"),
            &projection
        ) && saved.matches_entry(
            id,
            &archive_key("metadata"),
            &listing
        ) && (!legacy
            || saved.matches_entry(id, "pagedata", b"Blank\n"))));
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stock_waits_for_its_first_pass_and_new_editor_session() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let (mut directory, sync, stock) = test_stock(tmp.path(), live.path())?;
    let doc = "00000000-1111-2222-3333-444444444444";
    let entries = [Entry {
        excluded: false,
        trashed_by: BTreeSet::new(),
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
    directory.no_install.insert(doc.into());
    assert!(
        !directory
            .mirror(&entries, &reg, &stock, &|| true, true, (&sync, &mut vec![]))
            .await?
    );
    assert!(!file.exists());
    directory.no_install.clear();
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
    let cache = live
        .path()
        .join("10000000-1111-2222-3333-444444444444.thumbnails");
    fs::create_dir(&cache)?;
    fs::write(cache.join("cover.png"), b"cached")?;
    assert!(!pass(true, false).await?);
    assert_eq!(fs::read(cache.join("cover.png"))?, b"cached");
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
async fn a_rename_immediately_after_install_survives_restart() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let doc = "00000000-1111-2222-3333-444444444444";
    let mut entries = [Entry {
        excluded: false,
        trashed_by: BTreeSet::new(),
        document: doc.into(),
        book: None,
        indexed: None,
        metadata: r#"{"visibleName":"Work","type":"CollectionType","parent":""}"#.into(),
    }];
    for install in [true, false] {
        let (mut directory, sync, stock) = test_stock(tmp.path(), live.path())?;
        directory.moves.begin(&entries)?;
        let remote = live.path().join(format!("{doc}.metadata.remote"));
        if !install {
            fs::write(&remote, entries[0].metadata.replace("Work", "Archive"))?;
        }
        directory
            .mirror(
                &entries,
                &Registry::default(),
                &stock,
                &|| true,
                true,
                (&sync, &mut vec![]),
            )
            .await?;
        assert_eq!(directory.moves.apply(&mut entries), !install);
        assert_eq!(remote.exists(), !install);
    }
    assert!(entries[0].metadata.contains("Archive"));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn partial_download_stays_private_while_stock_fetches_the_rest() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let (mut dir, sync, stock) = test_stock(tmp.path(), live.path())?;
    let doc = "00000000-1111-2222-3333-444444444444";
    let page = "10000000-1111-2222-3333-444444444444";
    let reg = Registry::default();
    fs::write(
        live.path().join(format!("{doc}.metadata")),
        br#"{"type":"DocumentType","parent":"","visibleName":"Book"}"#,
    )?;
    fs::write(
        live.path().join(format!("{doc}.content")),
        format!(r#"{{"fileType":"notebook","pages":["{page}","{doc}"]}}"#),
    )?;
    fs::create_dir(live.path().join(doc))?;
    let ink = live.path().join(doc).join(format!("{page}.rm"));
    for bytes in [b"initial", b"revised", b"revised"] {
        fs::write(&ink, bytes)?;
        let mut added = vec![];
        assert!(
            !dir.mirror(&[], &reg, &stock, &|| true, false, (&sync, &mut added))
                .await?
        );
        assert!(added.is_empty() && reg.lock().unwrap().is_empty());
    }
    // A new folder needs no relay acknowledgement before the next pass.
    let folder = live.path().join(format!("{page}.metadata"));
    let name = br#"{"type":"CollectionType","parent":"","visibleName":"Work"}"#;
    fs::write(&folder, name)?;
    let mut added = vec![];
    assert!(
        !dir.mirror(&[], &reg, &stock, &|| true, true, (&sync, &mut added))
            .await?
    );
    assert_eq!(added[0].document, page);
    let (_, saved) = dir
        .local_history("stock-partial", &dir.relay.writer, page, true)?
        .unwrap();
    assert!(saved
        .ids()
        .any(|id| saved.matches_entry(id, &archive_key("metadata"), name)));
    fs::remove_file(folder)?;
    // The same incomplete book can also be in the editor's library.
    let mut editor = stock.clone();
    editor.store.stock_owns_index = false;
    dir.scan(&[], &sync, &editor, &reg, None, &mut vec![])?;
    let mut health = serde_json::json!({});
    dir.offline.report(&mut health);
    assert_eq!(health["historyPending"], 1);
    let (_, log) = dir
        .local_history("stock-partial", &dir.relay.writer, doc, true)?
        .unwrap();
    assert_eq!(log.ids().len(), 2);
    for bytes in [b"initial", b"revised"] {
        assert!(log.ids().any(|id| log.matches_entry(
            id,
            &archive_key(&format!("{page}/ink")),
            bytes
        )));
    }
    assert!(!live.path().join(doc).join(format!("{doc}.rm")).exists());
    drop(log);
    // A page directory without metadata or a deletion marker stays partial.
    for ext in ["metadata", "content"] {
        fs::remove_file(live.path().join(format!("{doc}.{ext}")))?;
    }
    let mut added = vec![];
    assert!(
        !dir.mirror(&[], &reg, &stock, &|| true, true, (&sync, &mut added))
            .await?
    );
    assert!(added.is_empty() && reg.lock().unwrap().is_empty());
    let (_, saved) = dir
        .local_history("stock-partial", &dir.relay.writer, doc, true)?
        .unwrap();
    assert!(saved.ids().any(|id| saved.matches_entry(
        id,
        &archive_key(&format!("{page}/ink")),
        b"revised"
    )));
    drop(saved);
    fs::write(ink.with_extension("rm.remote"), b"pending")?;
    assert!(
        !dir.mirror(&[], &reg, &stock, &|| true, true, (&sync, &mut added))
            .await?
    );
    let (_, saved) = dir
        .local_history("stock-partial", &dir.relay.writer, doc, true)?
        .unwrap();
    assert!(saved.ids().any(|id| saved.matches_entry(
        id,
        &archive_key(&format!("remote/{page}/ink")),
        b"pending"
    )));
    drop(saved);
    fs::write(ink.with_extension("unknown"), b"unrecognized")?;
    assert!(dir
        .mirror(&[], &reg, &stock, &|| true, true, (&sync, &mut added))
        .await
        .is_err());
    let (_, saved) = dir
        .local_history("stock-partial", &dir.relay.writer, doc, true)?
        .unwrap();
    let name = format!("{doc}/{page}.unknown");
    let key = opaque::key(&name);
    let value = saved.read(saved.ids().last().unwrap(), &key)?.unwrap();
    assert_eq!(opaque::validate(&key, doc, &value)?, b"unrecognized");
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn empty_directory_and_deleted_pdf_do_not_hold_stock() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let root = live.path();
    let (mut dir, sync, stock) = test_stock(tmp.path(), root)?;
    let doc = "00000000-1111-2222-3333-444444444444";
    let reg = Registry::default();
    fs::create_dir(root.join(doc))?;
    let mut added = vec![];
    assert!(
        !dir.mirror(&[], &reg, &stock, &|| true, true, (&sync, &mut added))
            .await?
    );
    assert!(!dir.path.join(format!("trash-{doc}")).exists());
    fs::write(root.join(format!("{doc}.tombstone")), b"deleted")?;
    fs::write(root.join(format!("{doc}.pdf")), b"original")?;
    assert!(
        !dir.mirror(&[], &reg, &stock, &|| true, true, (&sync, &mut added))
            .await?
    );
    assert!(added.is_empty() && reg.lock().unwrap().is_empty());
    let (_, saved) = dir
        .local_history("trash", &dir.relay.writer, doc, true)?
        .unwrap();
    assert!(saved
        .ids()
        .any(|id| saved.matches_entry(id, "tombstone", b"deleted")
            && saved.matches_entry(id, "pdf", b"original")));
    drop(saved);
    // After cleanup, a lone sidecar still needs its own private receipt.
    fs::remove_dir(root.join(doc))?;
    fs::remove_file(root.join(format!("{doc}.pdf")))?;
    fs::remove_file(root.join(format!("{doc}.tombstone")))?;
    let remote = br#"{"visibleName":"Later"}"#;
    fs::write(root.join(format!("{doc}.metadata.remote")), remote)?;
    assert!(
        !dir.mirror(&[], &reg, &stock, &|| true, true, (&sync, &mut added))
            .await?
    );
    let (_, saved) = dir
        .local_history("stock-partial", &dir.relay.writer, doc, true)?
        .unwrap();
    assert!(saved
        .ids()
        .any(|id| saved.matches_entry(id, "remote/metadata", remote)));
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
    let history = directory.offline.clone();
    let mut before = serde_json::json!({});
    history.report(&mut before);
    assert!(before["historyPending"].is_null());
    let mut pass = async || {
        let mut added = Vec::new();
        directory
            .mirror(&[], &reg, &stock, &|| true, false, (&sync, &mut added))
            .await?;
        // Even after a lost reply, another scan must keep the same anchor.
        if let Some(book) = directory.local.books.get(doc) {
            let log = book.log.as_ref().unwrap().lock().unwrap();
            assert!(book.initial(&log)?.is_some());
        }
        Ok::<_, io::Error>(())
    };
    create("12345678-0000-4000-a000-000000000001")?;
    let source = fs::OpenOptions::new().write(true).open(&pdf)?;
    source.set_len(MAX_SOURCE_BYTES + 1)?;
    let notification = live.path().join(format!("{doc}.dirty"));
    fs::write(&notification, [])?;
    assert!(pass().await.is_err());
    assert!(reg.lock().unwrap().is_empty());
    let mut health = serde_json::json!({});
    history.report(&mut health);
    assert_eq!(health["historyPending"], 1);
    assert_eq!(health["sourceOversized"], 1);
    assert_eq!(source.metadata()?.len(), MAX_SOURCE_BYTES + 1);
    source.set_len(MAX_SOURCE_BYTES)?;
    fs::remove_file(notification)?;
    inventory(&stock.store, doc)?;
    drop(source);
    create("12345678-0000-4000-a000-000000000001")?;
    pass().await?;
    let mut health = serde_json::json!({});
    history.report(&mut health);
    assert_eq!(health["historyPending"], 0);
    assert!(health.get("sourceOversized").is_none());
    // Discovery can prepare the listing, but the child cannot upload on its own.
    assert!(reg.lock().unwrap()[doc].1.paused());
    fs::write(
        &meta,
        br#"{"type":"DocumentType","parent":"","visibleName":"Updated"}"#,
    )?;
    pass().await?;
    let snapshot = fs::read(&meta)?;
    fs::write(&remote, &snapshot)?;
    pass().await?;
    assert_eq!(fs::read(&remote)?, fs::read(&meta)?);
    fs::remove_file(remote)?;
    fs::remove_file(&meta)?;
    fs::remove_file(&content)?;
    fs::remove_file(&pdf)?;
    fs::write(&marker, b"")?;
    pass().await?;
    assert!(reg.lock().unwrap()[doc].1.hidden());
    fs::remove_file(&marker)?;
    create("12345678-0000-4000-a000-000000000002")?;
    pass().await?;
    assert!(!reg.lock().unwrap()[doc].1.hidden());
    let (_, saved) = directory
        .local_history("stock-partial", &directory.relay.writer, doc, true)?
        .unwrap();
    assert!(saved
        .ids()
        .any(|id| saved.matches_entry(id, "remote/metadata", &snapshot)));
    // The shared log already contains both observations. Its listing must
    // match the latest complete capture and keep the original anchor.
    let log = directory.local.books[doc].log.as_ref().unwrap().clone();
    {
        let log = &mut *log.lock().unwrap();
        log.confirm(&log.inventory())?;
    }
    let mut added = vec![];
    directory
        .mirror(&[], &reg, &stock, &|| true, false, (&sync, &mut added))
        .await?;
    assert_eq!(added.len(), 1);
    {
        let log = log.lock().unwrap();
        let row = &added[0];
        let book = row.book.as_ref().unwrap();
        assert_eq!(book.revision, log.initial().unwrap());
        assert!(log.matches_entry(&book.revision, "metadata", row.metadata.as_bytes()));
        assert!(log.matches_entry(
            row.indexed.as_ref().unwrap(),
            "metadata",
            row.metadata.as_bytes()
        ));
        assert!(log.matches_entry(
            &log.head(&book.library).unwrap(),
            "content",
            &fs::read(content)?
        ));
        assert!(log
            .ids()
            .any(|id| log.matches_entry(id, "metadata", &snapshot)));
    }
    directory.local.books.get_mut(doc).unwrap().stop().await;
    Ok(())
}

#[test]
fn hidden_editor_keeps_private_history_and_the_existing_writer() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let (mut directory, _, _) = test_stock(tmp.path(), live.path())?;
    let store = crate::store::Store::new(live.path().canonicalize()?);
    let folder = "10000000-1111-2222-3333-444444444444";
    let doc = "20000000-1111-2222-3333-444444444444";
    let metadata = |kind, parent| {
        serde_json::json!({
            "type":kind, "visibleName":"Book", "parent":parent,
        })
        .to_string()
    };
    let folder_file = live.path().join(format!("{folder}.metadata"));
    let file = live.path().join(format!("{doc}.metadata"));
    fs::write(
        live.path().join(format!("{doc}.content")),
        br#"{"fileType":"notebook","pages":["12345678-0000-4000-a000-000000000001"]}"#,
    )?;
    let content = live.path().join(format!("{doc}.pagedata"));
    fs::write(&content, b"first")?;
    let scope = "34".repeat(16);
    let mut entries = vec![
        Entry {
            document: folder.into(),
            metadata: metadata("CollectionType", ""),
            excluded: false,
            trashed_by: BTreeSet::new(),
            book: None,
            indexed: None,
        },
        Entry {
            document: doc.into(),
            metadata: metadata("DocumentType", folder),
            excluded: false,
            trashed_by: BTreeSet::new(),
            book: Some(Book {
                library: scope.clone(),
                key: "10".repeat(32),
                revision: "12".repeat(32),
                kind: "notebook".into(),
            }),
            indexed: None,
        },
    ];
    let reg = Registry::default();
    let signal = relay::Signal::new(&directory.journal.lock().unwrap());
    reg.lock()
        .unwrap()
        .insert(doc.into(), (scope, signal.clone()));
    let replica = directory.relay.writer.clone();
    let peer = "56".repeat(16);
    let mut scan = |entries: &mut [Entry], changed| {
        let view = weft_revisions::directory::visibility(entries).unwrap();
        store.selection(view.excluded);
        directory.no_install = view.trash;
        let (failed, updated) = directory.keep_private(entries, &store, &reg);
        assert!(failed.is_empty());
        assert_eq!(updated, changed);
        signal.pause(false);
        signal.hidden()
    };
    entries[0].trashed_by.insert("legacy".into());
    assert!(scan(&mut entries, false)); // No install of a missing descendant.
    entries[0].trashed_by.clear();
    assert!(!scan(&mut entries, false));
    fs::write(&file, &entries[1].metadata)?;
    fs::write(&folder_file, metadata("CollectionType", "trash"))?;
    assert!(scan(&mut entries, true));
    assert!(entries[0].trashed_by.contains(&replica));
    assert!(entries[1].trashed_by.is_empty());
    assert!(scan(&mut entries, false));
    fs::write(&folder_file, metadata("CollectionType", ""))?;
    fs::write(&file, metadata("DocumentType", "trash"))?;
    fs::write(&content, b"second")?;
    assert!(scan(&mut entries, true));
    assert!(entries[0].trashed_by.is_empty());
    assert!(entries[1].trashed_by.contains(&replica));
    assert_eq!(entries[1].metadata, metadata("DocumentType", folder));
    entries[1]
        .trashed_by
        .extend([peer.clone(), "legacy".into()]);
    fs::remove_file(&file)?;
    assert!(scan(&mut entries, false));
    fs::write(&file, &entries[1].metadata)?;
    entries[0].excluded = true;
    assert!(scan(&mut entries, false));
    entries[1].excluded = true;
    entries[0].excluded = false;
    assert!(scan(&mut entries, false));
    entries[1].excluded = false;
    fs::create_dir(live.path().join(doc))?;
    fs::write(
        live.path()
            .join(doc)
            .join("12345678-0000-4000-a000-000000000001.rm"),
        b"ink",
    )?;
    assert!(!scan(&mut entries, true));
    assert_eq!(
        entries[1].trashed_by,
        BTreeSet::from([peer, "legacy".into()])
    );
    assert!(!scan(&mut entries, false));
    let read =
        |entries: &[Entry]| decode(&serde_json::to_vec(entries).unwrap(), &directory.library);
    assert!(read(&entries).unwrap() == entries);
    entries[1].trashed_by.insert("bad".into());
    assert!(read(&entries).is_err());
    let writer = relay::Relay::book_writer(&directory.relay.writer, &directory.library, false);
    let (_, log) = directory
        .local_history("editor-trash", &writer, doc, true)?
        .unwrap();
    assert!(log
        .ids()
        .any(|id| log.matches_entry(id, "pagedata", b"first")));
    assert!(log
        .ids()
        .any(|id| log.matches_entry(id, "pagedata", b"second")));
    assert!(Arc::ptr_eq(&reg.lock().unwrap()[doc].1, &signal));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn retained_private_stock_rename() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let (mut directory, sync, stock) = test_stock(tmp.path(), live.path())?;
    let doc = "00000000-1111-2222-3333-444444444444";
    let mut entries = [Entry {
        excluded: false,
        trashed_by: BTreeSet::new(),
        document: doc.into(),
        book: None,
        indexed: None,
        metadata: r#"{"visibleName":"Work","type":"CollectionType","parent":""}"#.into(),
    }];
    let reg = Registry::default();
    let file = live.path().join(format!("{doc}.metadata"));
    fs::write(&file, &entries[0].metadata)?;
    let pass = async |dir: &mut Directory, entries: &[Entry]| {
        dir.moves.begin(entries)?;
        let excluded = weft_revisions::directory::exclusions(entries).unwrap();
        stock.store.selection(excluded.clone());
        dir.hidden = excluded;
        dir.mirror(entries, &reg, &stock, &|| true, true, (&sync, &mut vec![]))
            .await
    };
    pass(&mut directory, &entries).await?;
    entries[0].excluded = true;
    pass(&mut directory, &entries).await?;
    fs::write(&file, entries[0].metadata.replace("Work", "Renamed"))?;
    pass(&mut directory, &entries).await?;
    let name = || -> io::Result<_> {
        Ok(
            serde_json::from_slice::<serde_json::Value>(&fs::read(&file)?)?["visibleName"]
                .as_str()
                .unwrap()
                .to_owned(),
        )
    };
    assert_eq!(name()?, "Renamed");
    entries[0].excluded = false;
    pass(&mut directory, &entries).await?;
    let proposed = directory.moves.apply(&mut entries);
    assert_eq!(name()?, "Renamed");
    assert!(proposed);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resume_stock_install_and_keep_syncing_before_publication() -> io::Result<()> {
    let doc = "00000000-1111-2222-3333-444444444444";
    let metadata = r#"{"type":"DocumentType","parent":"","visibleName":"Book","lastOpened":"12","version":1,"lastModified":"10"}"#;
    let content = br#"{"fileType":"pdf","pages":["10000000-1111-2222-3333-444444444444","20000000-1111-2222-3333-444444444444"]}"#;
    let second = "20000000-1111-2222-3333-444444444444";
    let page = "10000000-1111-2222-3333-444444444444";
    let ink = include_bytes!("../../../../../fixtures/ferrari-bridge-real-page.rm");
    for (stage, notified) in (0..23).flat_map(|stage| [(stage, false), (stage, true)]) {
        let modern = serde_json::to_vec(&serde_json::json!({
            "fileType":"pdf","formatVersion":2,"pageCount":2,
            "cPages":{"uuids":[],"original":{"timestamp":"0:1","value":2},"pages":[
                {"id":page,"idx":{"timestamp":"0:2","value":"aa"},"redir":{"timestamp":"0:3","value":0}},
                {"id":second,"idx":{"timestamp":"0:4","value":"bb"},"redir":{"timestamp":"0:5","value":1}}
            ]}
        }))?;
        let content: &[u8] = if stage == 12 { &modern } else { content };
        let tmp = tempfile::tempdir()?;
        let live = tempfile::tempdir()?;
        let root = live.path();
        let dirty = root.join(format!("{doc}.dirty"));
        if notified {
            fs::write(&dirty, [])?;
        }
        let stamp = || {
            fs::symlink_metadata(&dirty)
                .ok()
                .and_then(|m| FileStamp::from_metadata(&m))
        };
        let expected = stamp();
        if matches!(stage, 6 | 7) {
            // Stock clears an incomplete download, with or without excluded
            // metadata. Neither should suppress the first install on restart.
            let (mut dir, sync, stock) = test_stock(tmp.path(), root)?;
            fs::create_dir(root.join(doc))?;
            let remote = root.join(format!("{doc}.metadata.remote"));
            fs::write(&remote, metadata)?;
            if stage == 7 {
                dir.hidden.insert(doc.into());
                fs::write(root.join(format!("{doc}.metadata")), metadata)?;
            }
            assert!(
                !dir.mirror(
                    &[],
                    &Registry::default(),
                    &stock,
                    &|| true,
                    false,
                    (&sync, &mut vec![])
                )
                .await?
            );
            fs::remove_file(remote)?;
            if stage == 7 {
                fs::remove_file(root.join(format!("{doc}.metadata")))?;
                fs::remove_dir(root.join(doc))?;
            }
        }
        let (mut dir, sync, stock) = test_stock(tmp.path(), root)?;
        let scope = "01".repeat(16);
        let writer = relay::Relay::book_writer(&dir.relay.writer, &scope, true);
        let journal = dir.path.join(&scope);
        fs::create_dir(&journal)?;
        let mut log = Journal::open(&journal, Vault::new(&[1; 16], &[2; 32]).unwrap())?;
        let pdf = b"%PDF-1.7\n%%EOF";
        log.capture(
            &scope,
            [
                ("document", doc.as_bytes()),
                ("metadata", metadata.as_bytes()),
                ("content", content),
                ("pdf", pdf),
            ]
            .map(|(k, v)| Ok((k.into(), v.to_vec())))
            .into_iter()
            .chain(matches!(stage, 5 | 10).then(|| Ok((format!("{page}/ink"), ink.to_vec())))),
            || Ok(()),
        )?;
        let pin = log.head(&scope).unwrap();
        if !matches!(stage, 20 | 22) {
            log.confirm(&log.inventory())?;
        }
        let mut remote = sync.connect(&scope, Some(pin.clone()))?;
        remote.select_book();
        let folder = root.join(doc);
        if stage < 3 {
            fs::create_dir(&folder)?;
            fs::write(folder.join(format!(".weft-enroll-{writer}")), &pin)?;
        } else if matches!(stage, 3 | 19 | 20) {
            let editor = remote.writer.clone();
            log.attach(&editor, Provenance::Editor, None)?;
            log.capture(
                &editor,
                [Ok((
                    "metadata".into(),
                    metadata.replace("12", "13").into_bytes(),
                ))],
                || Ok(()),
            )?;
            assert!(log.unpublished(&editor));
        } else if !matches!(stage, 6 | 7 | 9 | 15..=18 | 21 | 22) {
            fs::write(root.join(format!("{doc}.pdf")), pdf)?;
        }
        if matches!(stage, 1 | 2) {
            fs::write(root.join(format!("{doc}.content")), content)?;
            fs::write(
                folder.join(format!(".weft-enroll-{writer}.part")),
                b"partial",
            )?;
        }
        if stage == 2 {
            fs::write(root.join(format!("{doc}.pdf")), pdf)?;
            fs::write(root.join(format!(".weft-install-{writer}-{doc}")), metadata)?;
            log.attach(&writer, Provenance::Stock, Some(&pin))?;
        }
        let key = Book {
            library: scope.clone(),
            key: "02".repeat(32),
            kind: "pdf".into(),
            revision: log.initial().unwrap().to_owned(),
        };
        let signal = relay::Signal::new(&log);
        signal
            .recording
            .store(true, std::sync::atomic::Ordering::Release);
        let reg = Registry::default();
        reg.lock()
            .unwrap()
            .insert(doc.into(), (scope.clone(), signal));
        if stage == 19 {
            let signal = reg.lock().unwrap()[doc].1.clone();
            assert!(signal.resume(&remote, &log));
            assert!(signal.ready());
        } else {
            dir.local.deferred.insert(scope, 0);
        }
        let log = Arc::new(Mutex::new(log));
        dir.opened
            .insert(doc.into(), Some(OpenBook::new(&key, &log)));
        let entries = [Entry {
            document: doc.into(),
            metadata: metadata.into(),
            excluded: false,
            trashed_by: BTreeSet::new(),
            book: Some(key),
            indexed: None,
        }];
        let project = async |dir: &mut Directory, items: &[Entry], baseline| {
            dir.moves.begin(items)?;
            let result = dir
                .mirror(
                    items,
                    &reg,
                    &stock,
                    &|| true,
                    baseline,
                    (&sync, &mut vec![]),
                )
                .await;
            assert!(stamp() == expected, "changed marker at stage {stage}");
            result
        };
        let scan = async |dir: &mut Directory, baseline| project(dir, &entries, baseline).await;
        {
            let mut progress = dir.offline.0.lock().unwrap();
            progress.scanned = true;
            progress
                .writers
                .insert(doc.into(), Arc::downgrade(&reg.lock().unwrap()[doc].1));
        }
        let paired = |dir: &Directory| {
            dir.report_status(&entries, false);
            let mut health = serde_json::json!({});
            dir.offline.report(&mut health);
            health["pairedPending"].clone()
        };
        if stage >= 21 {
            // No metadata, directory or writer yet. A staged metadata
            // file alone must still invalidate a stopped generation.
            use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
            let path = root.join(format!(".weft-install-{writer}-{doc}"));
            for baseline in [false, true] {
                if stage == 21 && baseline {
                    continue;
                }
                let calls = AtomicUsize::new(0);
                let run = async |dir: &mut Directory, late: usize| {
                    dir.moves.begin(&entries)?;
                    dir.mirror(
                        &entries,
                        &reg,
                        &stock,
                        &|| {
                            if calls.fetch_add(1, Relaxed) + 1 == late {
                                fs::write(&path, b"late").unwrap();
                            }
                            true
                        },
                        baseline,
                        (&sync, &mut vec![]),
                    )
                    .await
                };
                run(&mut dir, 0).await?;
                let last = calls.swap(0, Relaxed);
                assert!(last > 1);
                assert!(run(&mut dir, last).await.is_err(), "late stage {stage}");
                assert_eq!(fs::read(&path)?, b"late");
                assert!(
                    scan(&mut dir, baseline).await.is_err(),
                    "prior stage {stage}"
                );
                assert_eq!(fs::read(&path)?, b"late");
                assert!(log.lock().unwrap().head(&writer).is_none());
                fs::remove_file(&path)?;
                scan(&mut dir, baseline).await?;
            }
            continue;
        }
        if matches!(stage, 19 | 20) {
            // Stock has the original. The editor has a newer local save.
            // Stage 20 also lacks the initial receipt for a Free reservation.
            // Waiting for a receipt must not prevent the next download.
            fs::write(root.join(format!("{doc}.metadata")), metadata)?;
            // rm-sync may deliver the listing one session before the payload.
            for baseline in [false, true] {
                assert!(!scan(&mut dir, baseline).await?);
                assert_eq!(paired(&dir), 1);
                assert!(!root.join(format!("{doc}.content")).exists());
                assert!(!root.join(format!("{doc}.pdf")).exists());
                assert!(log.lock().unwrap().head(&writer).is_none());
            }
            fs::write(root.join(format!("{doc}.pdf")), pdf)?;
            fs::write(root.join(format!("{doc}.content")), content)?;
            for baseline in [false, true] {
                assert!(!scan(&mut dir, baseline).await?);
                assert_eq!(paired(&dir), 1);
                assert_eq!(
                    fs::read(root.join(format!("{doc}.metadata")))?,
                    metadata.as_bytes()
                );
                assert!(!folder.join(format!(".weft-enroll-{writer}")).exists());
                assert!(!root.join(format!(".weft-install-{writer}-{doc}")).exists());
                let log = log.lock().unwrap();
                assert!(log.head(&writer).is_none());
                assert!(log.unpublished(&remote.writer));
            }
            // At the last generation check a new staged file or enrollment
            // marker is absent from the ordinary native inventory.
            let marker = if notified {
                fs::create_dir_all(&folder)?;
                folder.join(format!(".weft-enroll-{writer}"))
            } else {
                root.join(format!(".weft-install-{writer}-{doc}"))
            };
            use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
            let calls = AtomicUsize::new(0);
            let listing = root.join(format!("{doc}.content"));
            let moved = tmp.path().join("moved");
            for step in 0..6 {
                let last = calls.swap(0, Relaxed);
                dir.moves.begin(&entries)?;
                let result = dir
                    .mirror(
                        &entries,
                        &reg,
                        &stock,
                        &|| {
                            let n = calls.fetch_add(1, Relaxed) + 1;
                            if step == 1 && n == last {
                                fs::write(&marker, b"late").unwrap();
                            } else if step == 3 && n == last {
                                // Stock files are unchanged, but the held journal is gone.
                                fs::rename(&journal, &moved).unwrap();
                            } else if step == 5 && n + 2 == last {
                                fs::remove_file(&listing).unwrap();
                            }
                            true
                        },
                        true,
                        (&sync, &mut vec![]),
                    )
                    .await;
                assert_eq!(result.is_err(), step % 2 == 1, "stage {stage}, step {step}");
                if step == 1 {
                    assert_eq!(fs::read(&marker)?, b"late");
                    fs::remove_file(&marker)?;
                } else if step == 3 {
                    fs::rename(&moved, &journal)?;
                }
            }
            assert!(!listing.exists());
            assert!(!scan(&mut dir, true).await?);
            assert!(log.lock().unwrap().head(&writer).is_none());
            fs::write(&listing, content)?;
            {
                let mut log = log.lock().unwrap();
                let receipt = log.inventory();
                log.confirm(&receipt)?;
            }
            scan(&mut dir, true).await?;
            assert!(log.lock().unwrap().head(&writer).is_some());
            assert_eq!(paired(&dir), 0);
            continue;
        }
        if stage == 12 {
            // The stock service still has the original PDF page map. Verify
            // bytes and mapping independently before upgrading the catalogue.
            let old = |order: [u8; 2]| {
                serde_json::to_vec(&serde_json::json!({
                    "fileType":"pdf", "formatVersion":1, "pages":[page,second], "pageCount":2,
                    "redirectionPageMap":order,"originalPageCount":2
                }))
            };
            fs::write(root.join(format!("{doc}.metadata")), metadata)?;
            let catalogue = root.join(format!("{doc}.content"));
            let source = root.join(format!("{doc}.pdf"));
            fs::write(&catalogue, old([1, 0])?)?;
            assert!(!scan(&mut dir, true).await?);
            assert_eq!(fs::read(&catalogue)?, old([1, 0])?);
            fs::write(&catalogue, old([0, 1])?)?;
            fs::write(&source, b"%PDF-different")?;
            assert!(!scan(&mut dir, true).await?);
            assert_eq!(fs::read(&catalogue)?, old([0, 1])?);
            fs::write(&source, pdf)?;
            assert!(!scan(&mut dir, false).await?);
            assert_eq!(fs::read(&catalogue)?, old([0, 1])?);
            assert!(scan(&mut dir, true).await?);
            assert_eq!(fs::read(&catalogue)?, modern);
            assert!(!scan(&mut dir, true).await?);
            assert!(log.lock().unwrap().head(&writer).is_some());
            assert!(!dir.incomplete[1].contains_key(doc));
            let (_, saved) = dir
                .local_history("stock-partial", &dir.relay.writer, doc, true)?
                .unwrap();
            let original = old([0, 1])?;
            assert!(saved.ids().any(|id| saved.matches_entry(
                id,
                &archive_key("content"),
                &original
            )));
            // A disappearing joined copy has no remaining files to archive.
            // The failed inventory must still prevent a clean status and proof.
            assert_eq!(
                dir.opened[doc].as_ref().unwrap().stock_state,
                StockState::Clear
            );
            fs::create_dir_all(&folder)?;
            for empty_dir in [true, false] {
                if !empty_dir {
                    fs::remove_dir(&folder)?;
                }
                for ext in ["metadata", "content", "pdf"] {
                    fs::remove_file(root.join(format!("{doc}.{ext}")))?;
                }
                assert!(!scan(&mut dir, true).await?);
                assert_eq!(folder.exists(), empty_dir);
                assert!(!dir.incomplete[1].contains_key(doc));
                assert_eq!(
                    dir.opened[doc].as_ref().unwrap().stock_state,
                    StockState::Unresolved
                );
                fs::write(root.join(format!("{doc}.metadata")), metadata)?;
                fs::write(&catalogue, &modern)?;
                fs::write(&source, pdf)?;
                scan(&mut dir, true).await?;
                assert_eq!(
                    dir.opened[doc].as_ref().unwrap().stock_state,
                    StockState::Clear
                );
            }
            continue;
        }
        if matches!(stage, 9 | 15..=18) {
            // The notebook moved into a new folder. Its feed can arrive
            // before the directory, even while stock is still at the root.
            let parent = "30000000-1111-2222-3333-444444444444";
            let moved =
                weft_revisions::directory::edit_listing(metadata, "Book", parent, false, 15)
                    .unwrap();
            let key = entries[0].book.as_ref().unwrap();
            let tip = {
                let mut log = log.lock().unwrap();
                log.capture(
                    &key.library,
                    [Ok(("metadata".into(), moved.as_bytes().to_vec()))]
                        .into_iter()
                        .chain((stage == 17).then(|| Ok((format!("{page}/ink"), ink.to_vec())))),
                    || Ok(()),
                )?;
                let receipt = log.inventory();
                log.confirm(&receipt)?;
                log.latest_save("metadata").unwrap()
            };
            let latest = [
                Entry {
                    document: parent.into(),
                    metadata:
                        r#"{"type":"CollectionType","parent":"","visibleName":"Destination"}"#
                            .into(),
                    book: None,
                    ..entries[0].clone()
                },
                Entry {
                    metadata: moved.clone(),
                    indexed: Some(tip),
                    ..entries[0].clone()
                },
            ];
            // A new install waits without publishing even a staging marker.
            let path = root.join(format!("{doc}.metadata"));
            assert!(!scan(&mut dir, true).await?);
            assert!(!path.exists() && !folder.exists());
            assert_eq!(paired(&dir), 1);
            // An existing copy joins at its exact older pin before baseline.
            fs::write(&path, metadata)?;
            fs::write(root.join(format!("{doc}.content")), content)?;
            fs::write(root.join(format!("{doc}.pdf")), pdf)?;
            assert!(!project(&mut dir, &latest, false).await?);
            assert!(log.lock().unwrap().head(&writer).is_some());
            let destination = root.join(format!("{parent}.metadata"));
            assert!(!destination.exists());
            assert_eq!(paired(&dir), 1);
            assert!(!scan(&mut dir, true).await?);
            assert_eq!(paired(&dir), 1);
            assert!(log.lock().unwrap().delivery(&writer, true)?.is_none());
            let remote = path.with_extension("metadata.remote");
            let sibling = metadata.replace("12", "13");
            fs::write(&remote, &sibling)?;
            assert!(!scan(&mut dir, true).await?);
            let (branch, saved) = dir
                .local_history("stock-partial", &dir.relay.writer, doc, true)?
                .unwrap();
            let copy = saved.head(&branch).unwrap();
            assert!(saved.matches_entry(&copy, &archive_key("metadata"), metadata.as_bytes()));
            assert!(saved.matches_entry(&copy, "remote/metadata", sibling.as_bytes()));
            drop(saved);
            assert_eq!(fs::read(&remote)?, sibling.as_bytes());
            fs::remove_file(remote)?;
            // A cycle is not an incomplete download.
            fs::write(
                &destination,
                serde_json::json!({"type":"CollectionType","parent":doc}).to_string(),
            )?;
            assert!(scan(&mut dir, true).await.is_err());
            assert_eq!(fs::read(&path)?, metadata.as_bytes());
            fs::remove_file(&destination)?;
            if stage == 18 {
                fs::write(&destination, &latest[0].metadata)?;
                let extra = format!("{parent}.extra");
                fs::write(root.join(&extra), b"private folder data")?;
                if notified {
                    fs::write(root.join(format!("{parent}.dirty")), [])?;
                }
                assert!(project(&mut dir, &latest, true).await?);
                let (branch, saved) = dir
                    .local_history("stock-partial", &dir.relay.writer, parent, true)?
                    .unwrap();
                let key = opaque::key(&extra);
                let data = saved.read(&saved.head(&branch).unwrap(), &key)?.unwrap();
                assert_eq!(
                    opaque::validate(&key, parent, &data)?,
                    b"private folder data"
                );
                continue;
            }
            if stage >= 15 {
                // A private writer changes another input during the last
                // admission check after the metadata was already published.
                let edited = std::sync::atomic::AtomicBool::new(false);
                let child = root.join(format!("{doc}.content"));
                let first_ink = folder.join(format!("{page}.rm"));
                let (trigger, target, bytes) = if stage == 17 {
                    (&path, &first_ink, b"".as_slice())
                } else if stage == 15 {
                    (
                        &path,
                        &child,
                        br#"{"fileType":"pdf","pages":["20000000-1111-2222-3333-444444444444"]}"#
                            .as_slice(),
                    )
                } else {
                    (
                        &destination,
                        &destination,
                        br#"{"type":"CollectionType","parent":"","visibleName":"New local title"}"#
                            .as_slice(),
                    )
                };
                let check = || {
                    if trigger.exists()
                        && (stage == 16 || fs::read(trigger).unwrap() == moved.as_bytes())
                        && !edited.swap(true, std::sync::atomic::Ordering::SeqCst)
                    {
                        if stage == 17 {
                            fs::remove_file(target).unwrap();
                        } else {
                            fs::write(target, bytes).unwrap();
                        }
                    }
                    true
                };
                dir.moves.begin(&latest)?;
                let result = dir
                    .mirror(&latest, &reg, &stock, &check, true, (&sync, &mut vec![]))
                    .await;
                assert!(edited.into_inner());
                if stage == 17 {
                    assert!(!target.exists());
                } else {
                    assert_eq!(fs::read(target)?, bytes);
                }
                assert!(stamp() == expected);
                assert!(
                    result.is_err(),
                    "released late edit at stage {stage}, notified={notified}"
                );
                continue;
            }
            assert!(project(&mut dir, &latest, true).await?);
            assert_eq!(paired(&dir), 0);
            assert_eq!(fs::read(&path)?, moved.as_bytes());
            assert_eq!(fs::read(root.join(format!("{doc}.pdf")))?, pdf);
            continue;
        }
        if matches!(stage, 6 | 7) {
            assert!(!scan(&mut dir, false).await?);
            assert_eq!(paired(&dir), 1);
            assert_eq!(
                dir.opened[doc].as_ref().unwrap().stock_state,
                StockState::Waiting
            );
            if stage == 6 {
                // Stock gets its first pass. An empty sheet directory still
                // counts as a child and must not be removed by enrollment.
                fs::create_dir(folder.join(page))?;
                assert!(!scan(&mut dir, true).await?);
                assert_eq!(paired(&dir), 1);
                fs::remove_dir(folder.join(page))?;
            }
            assert!(scan(&mut dir, true).await?);
            assert_eq!(paired(&dir), 0);
            assert_eq!(
                fs::read(root.join(format!("{doc}.metadata")))?,
                metadata.as_bytes()
            );
            let (_, saved) = dir
                .local_history("stock-partial", &dir.relay.writer, doc, true)?
                .unwrap();
            assert!(saved.ids().any(|id| saved.matches_entry(
                id,
                "remote/metadata",
                metadata.as_bytes()
            )));
            continue;
        }
        if stage == 11 {
            // A different catalogue must neither replace the live one nor
            // prevent stock from fetching other files. A later match joins.
            let mut other: serde_json::Value = serde_json::from_slice(content)?;
            other["orientation"] = "landscape".into();
            let changed = serde_json::to_vec(&other)?;
            let path = root.join(format!("{doc}.content"));
            fs::write(&path, &changed)?;
            fs::create_dir_all(&folder)?;
            fs::write(folder.join(format!("{second}.rm")), ink)?;
            fs::write(root.join(format!("{doc}.metadata")), metadata)?;
            for baseline in [false, true] {
                assert!(!scan(&mut dir, baseline).await?);
                assert!(log.lock().unwrap().head(&writer).is_none());
                assert_eq!(fs::read(&path)?, changed);
            }
            let (_, saved) = dir
                .local_history("stock-partial", &dir.relay.writer, doc, true)?
                .unwrap();
            assert!(saved.ids().any(|id| saved.matches_entry(
                id,
                &archive_key("content"),
                &changed
            )));
            drop(saved);
            // A stopped scan can find a deletion instead of the rest of this
            // download. A failed private capture must still block offload.
            let pending = |dir: &Directory| {
                let held = dir.opened[doc].as_ref().unwrap().stock_state == StockState::Unresolved;
                assert_eq!(paired(dir), usize::from(held));
                held
            };
            assert!(pending(&dir));
            let marker = root.join(format!("{doc}.tombstone"));
            let trash = dir.path.join(format!("trash-{doc}"));
            fs::write(&marker, b"deleted")?;
            fs::write(&trash, b"unavailable")?;
            assert!(scan(&mut dir, true).await.is_err());
            assert!(pending(&dir));
            assert!(dir.incomplete[1].contains_key(doc));
            fs::remove_file(trash)?;
            assert!(!scan(&mut dir, true).await?);
            assert!(dir.trash[1][doc].contains_key("tombstone"));
            assert!(!dir.incomplete[1].contains_key(doc));
            assert!(!pending(&dir));
            assert!(log.lock().unwrap().head(&writer).is_none());
            fs::remove_file(marker)?;
            assert!(!scan(&mut dir, true).await?);
            assert!(pending(&dir));
            fs::write(&path, content)?;
            scan(&mut dir, true).await?;
            assert!(!pending(&dir));
            assert!(log.lock().unwrap().head(&writer).is_some());
            continue;
        }
        if matches!(stage, 8 | 13 | 14) {
            // First annotation on a sparse PDF. Stock can deliver the photo
            // and its native placement (ink/native/tests.rs::photo) separately.
            let name = "de000000-0000-4000-a000-000000000001.png";
            let png = include_bytes!("../../../../../fixtures/test-photo.png");
            let placement = stock_photo_placement();
            fs::write(root.join(format!("{doc}.metadata")), metadata)?;
            fs::write(root.join(format!("{doc}.content")), content)?;
            fs::create_dir_all(folder.join(second))?;
            let photo = folder.join(second).join(name);
            let page_file = folder.join(format!("{second}.rm"));
            if stage != 8 {
                let key = entries[0].book.as_ref().unwrap();
                let scene: &[u8] = if stage == 13 { &placement } else { ink };
                {
                    let mut journal = log.lock().unwrap();
                    journal.capture(
                        &key.library,
                        [
                            Ok((format!("{second}/ink"), scene.to_vec())),
                            Ok((format!("{second}/{name}"), png.to_vec())),
                        ],
                        || Ok(()),
                    )?;
                    let receipt = journal.inventory();
                    journal.confirm(&receipt)?;
                }
                // A different scene and an unreferenced original must not
                // restore a deleted image, even if its filename is known.
                fs::write(&page_file, ink)?;
                assert!(!scan(&mut dir, true).await?);
                assert!(!photo.exists());
                if stage == 14 {
                    assert!(log.lock().unwrap().head(&writer).is_some());
                    assert!(!dir.incomplete[1].contains_key(doc));
                    assert!(!scan(&mut dir, true).await?);
                    assert!(!photo.exists());
                    continue;
                }
                fs::write(&page_file, scene)?;
                assert!(!scan(&mut dir, false).await?);
                assert!(!photo.exists());
                // A deletion or a different download after the archive was
                // sealed must win over a repair based on the stale inventory.
                let repair = || {
                    dir.opened[doc].as_ref().unwrap().align_stock(
                        &stock.store,
                        doc,
                        &writer,
                        &dir.incomplete[1][doc],
                        &|| true,
                    )
                };
                let marker = root.join(format!("{doc}.tombstone"));
                fs::write(&marker, b"deleted")?;
                assert!(repair().is_err());
                assert!(!photo.exists());
                fs::remove_file(marker)?;
                fs::write(&photo, b"incoming")?;
                assert!(repair().is_err());
                assert_eq!(fs::read(&photo)?, b"incoming");
                fs::remove_file(&photo)?;
                fs::remove_dir(folder.join(second))?;
                assert!(scan(&mut dir, true).await?);
                assert_eq!(fs::read(&photo)?, png);
                assert_eq!(fs::read(&page_file)?, scene);
                assert!(dir.incomplete[1].contains_key(doc));
                assert!(log.lock().unwrap().head(&writer).is_none());
                assert!(!scan(&mut dir, true).await?);
                assert!(!dir.incomplete[1].contains_key(doc));
                let joined = log.lock().unwrap().head(&writer).unwrap();
                // If stock later discards a file that is still displayed,
                // both writers must independently agree on the missing bytes.
                for opened in ["12", "13"] {
                    fs::remove_file(&photo)?;
                    let meta = root.join(format!("{doc}.metadata"));
                    let reading = metadata.replace("12", opened);
                    fs::write(&meta, &reading)?;
                    assert!(scan(&mut dir, true).await?, "repair after joining");
                    assert_eq!(fs::read(&photo)?, png);
                    assert_eq!(fs::read_to_string(&meta)?, reading);
                    assert_eq!(log.lock().unwrap().head(&writer).as_ref(), Some(&joined));
                    scan(&mut dir, true).await?;
                    assert_eq!(fs::read_to_string(&meta)?, reading);
                }
                assert!(!dir.incomplete[1].contains_key(doc));
                continue;
            }
            fs::write(&photo, b"not a photo")?;
            assert!(scan(&mut dir, true).await.is_err());
            fs::write(&photo, png)?;
            let unknown = folder.join(doc);
            fs::rename(folder.join(second), &unknown)?;
            assert!(scan(&mut dir, true).await.is_err()); // Unknown sheet.
            fs::rename(unknown, folder.join(second))?;
            fs::write(&page_file, ink)?;
            assert!(scan(&mut dir, true).await.is_err()); // Existing page does not reference the file.
            fs::remove_file(&page_file)?;
            for baseline in [false, true] {
                assert!(!scan(&mut dir, baseline).await?);
                assert!(log.lock().unwrap().head(&writer).is_none());
            }
            fs::remove_file(&photo)?;
            fs::write(&page_file, &placement)?;
            for baseline in [false, true] {
                assert!(!scan(&mut dir, baseline).await?);
                assert!(log.lock().unwrap().head(&writer).is_none());
            }
            fs::write(&photo, png)?;
            scan(&mut dir, true).await?;
            let log = log.lock().unwrap();
            let tip = log.head(&writer).unwrap();
            assert!(log.matches_entry(&tip, &format!("{second}/{name}"), png));
            assert!(log.matches_entry(&tip, &format!("{second}/ink"), &placement));
            let (_, saved) = dir
                .local_history("stock-partial", &dir.relay.writer, doc, true)?
                .unwrap();
            assert!(saved.ids().any(|id| saved.matches_entry(
                id,
                &format!("{second}/{name}"),
                png
            )));
            assert!(saved.ids().any(|id| saved.matches_entry(
                id,
                &archive_key(&format!("{second}/ink")),
                &placement
            )));
            continue;
        }
        if stage == 10 {
            // A sparse PDF can lose a previously joined page during a
            // later stock download, just as a peer edits that page.
            fs::write(root.join(format!("{doc}.metadata")), metadata)?;
            fs::write(root.join(format!("{doc}.content")), content)?;
            fs::create_dir(&folder)?;
            let path = folder.join(format!("{page}.rm"));
            fs::write(&path, ink)?;
            assert!(!scan(&mut dir, true).await?);
            // A competing rename has no common listing receipt. Keep it and
            // the other sidecars together without publishing either version.
            let alternate = root.join(format!("{doc}.metadata.remote"));
            let other =
                weft_revisions::directory::edit_listing(metadata, "Stock conflict", "", false, 15)
                    .unwrap();
            fs::write(&alternate, &other)?;
            let sibling = folder.join(format!("{second}.rm.remote"));
            fs::write(&sibling, ink)?;
            let branch = relay::Relay::sibling_writer(&writer);
            for baseline in [false, true] {
                assert!(!scan(&mut dir, baseline).await?);
                assert_eq!(fs::read(&alternate)?, other.as_bytes());
                assert_eq!(fs::read(&sibling)?, ink);
                assert!(log.lock().unwrap().head(&branch).is_none());
                let (id, saved) = dir
                    .local_history("stock-partial", &dir.relay.writer, doc, true)?
                    .unwrap();
                let tip = saved.head(&id).unwrap();
                assert!(saved.matches_entry(&tip, &archive_key("metadata"), metadata.as_bytes()));
                assert!(saved.matches_entry(&tip, "remote/metadata", other.as_bytes()));
                assert!(saved.matches_entry(
                    &tip,
                    &archive_key(&format!("remote/{second}/ink")),
                    ink
                ));
            }
            fs::write(&sibling, b"invalid")?;
            assert!(scan(&mut dir, true).await.is_err());
            fs::remove_file(&sibling)?;
            fs::write(
                &alternate,
                other.replace(r#""version":2"#, r#""version":false"#),
            )?;
            assert!(scan(&mut dir, true).await.is_err());
            fs::remove_file(&alternate)?;
            assert!(!scan(&mut dir, true).await?);
            let edit = include_bytes!("../../../../../fixtures/ferrari-text-sizes-numbered.rm");
            let key = entries[0].book.as_ref().unwrap();
            {
                let mut log = log.lock().unwrap();
                log.capture(
                    &key.library,
                    [Ok((format!("{page}/ink"), edit.to_vec()))],
                    || Ok(()),
                )?;
                let receipt = log.inventory();
                log.confirm(&receipt)?;
            }
            fs::remove_file(&path)?;
            for _ in 0..2 {
                assert!(!scan(&mut dir, true).await?);
                assert!(!path.exists());
                assert!(log.lock().unwrap().delivery(&writer, true)?.is_none());
            }
            let remote = path.with_extension("rm.remote");
            fs::write(&remote, ink)?;
            assert!(!scan(&mut dir, true).await?);
            let (_, saved) = dir
                .local_history("stock-partial", &dir.relay.writer, doc, true)?
                .unwrap();
            assert!(saved.ids().any(|id| saved.matches_entry(
                id,
                &archive_key(&format!("remote/{page}/ink")),
                ink
            )));
            drop(saved);
            fs::write(&remote, b"invalid")?;
            assert!(scan(&mut dir, true).await.is_err());
            fs::remove_file(&remote)?;
            fs::write(&path, b"invalid")?;
            assert!(scan(&mut dir, true).await.is_err());
            fs::remove_file(&path)?;
            // Once a write has been staged, the same absence is not safe.
            {
                let mut log = log.lock().unwrap();
                let next = log.delivery(&writer, false)?.unwrap();
                log.stage_delivery(&next)?;
            }
            assert!(scan(&mut dir, true).await.is_err());
            fs::write(&path, ink)?;
            assert!(scan(&mut dir, true).await?);
            let log = log.lock().unwrap();
            let projected = assert_native_projection(
                &log,
                &log.head(&writer).unwrap(),
                &format!("{page}/ink"),
                &[ink, edit],
            );
            assert!(fs::read(&path)? == projected);
            continue;
        }
        if stage == 5 {
            fs::write(root.join(format!("{doc}.metadata")), metadata)?;
            fs::write(root.join(format!("{doc}.content")), content)?;
            assert!(!scan(&mut dir, true).await?);
            assert!(log.lock().unwrap().head(&writer).is_none());
            let (_, saved) = dir
                .local_history("stock-partial", &dir.relay.writer, doc, true)?
                .unwrap();
            assert!(saved.ids().any(|id| saved.matches_entry(id, "pdf", pdf)));
            drop(saved);
            fs::create_dir_all(&folder)?;
            // An annotation on another sheet is safe to preserve while
            // waiting, but one outside the pinned catalogue must still fail.
            let unknown = folder.join(format!("{doc}.rm"));
            fs::write(&unknown, ink)?;
            assert!(scan(&mut dir, true).await.is_err());
            assert_eq!(fs::read(&unknown)?, ink);
            fs::rename(unknown, folder.join(format!("{second}.rm")))?;
            assert!(!scan(&mut dir, true).await?);
            assert!(log.lock().unwrap().head(&writer).is_none());
            let (_, saved) = dir
                .local_history("stock-partial", &dir.relay.writer, doc, true)?
                .unwrap();
            assert!(saved.ids().any(|id| saved.matches_entry(
                id,
                &archive_key(&format!("{second}/ink")),
                ink
            )));
            drop(saved);
            fs::write(folder.join(format!("{page}.rm")), ink)?;
            // Even a same-size replacement must stay private before the
            // first join. It cannot excuse another unidentified file.
            let path = root.join(format!("{doc}.pdf"));
            let stale = b"%PDF-1.6\n%%EOF";
            fs::remove_file(&path)?;
            assert!(!scan(&mut dir, true).await?);
            fs::write(&path, stale)?;
            for baseline in [false, true] {
                assert!(!scan(&mut dir, baseline).await?);
                assert!(log.lock().unwrap().head(&writer).is_none());
            }
            let (_, saved) = dir
                .local_history("stock-partial", &dir.relay.writer, doc, true)?
                .unwrap();
            assert!(saved.ids().any(|id| saved.matches_entry(id, "pdf", stale)
                && saved.matches_entry(id, &archive_key(&format!("{page}/ink")), ink)));
            drop(saved);
            let unknown = folder.join(format!("{doc}.rm"));
            fs::write(&unknown, ink)?;
            assert!(scan(&mut dir, true).await.is_err());
            fs::remove_file(unknown)?;
            fs::write(&path, pdf)?;
            scan(&mut dir, true).await?;
            let tip = log.lock().unwrap().head(&writer).unwrap();
            for id in [page, second] {
                assert!(log
                    .lock()
                    .unwrap()
                    .matches_entry(&tip, &format!("{id}/ink"), ink));
            }
            // Cloud can return a stale PDF without rolling back its ink.
            let stale = b"%PDF-1.7 stale";
            fs::write(root.join(format!("{doc}.pdf")), stale)?;
            assert!(!scan(&mut dir, true).await?);
            assert_eq!(log.lock().unwrap().head(&writer).as_ref(), Some(&tip));
            let (_, saved) = dir
                .local_history("stock-partial", &dir.relay.writer, doc, true)?
                .unwrap();
            assert!(saved.ids().any(|id| saved.matches_entry(id, "pdf", stale)
                && saved.matches_entry(id, &archive_key(&format!("{page}/ink")), ink)));
            drop(saved);
            // Once the installed source returns, ordinary edits resume.
            let updated = metadata.replace("12", "15");
            fs::write(root.join(format!("{doc}.pdf")), pdf)?;
            fs::write(root.join(format!("{doc}.metadata")), &updated)?;
            scan(&mut dir, true).await?;
            let log = log.lock().unwrap();
            let resumed = log.head(&writer).unwrap();
            assert!(log.matches_entry(&resumed, "metadata", updated.as_bytes()));
            assert!(log.matches_entry(&resumed, "pdf", pdf));
            continue;
        }
        if stage >= 3 {
            // An unpublished editor change or only the first downloaded file
            // should defer this installation without blocking the stock worker.
            assert!(!scan(&mut dir, true).await?);
            assert!(!root.join(format!("{doc}.metadata")).exists());
            if stage == 4 {
                fs::create_dir(&folder)?;
                fs::write(folder.join("unrecognized"), b"keep")?;
                assert!(scan(&mut dir, true).await.is_err());
            }
            continue;
        }
        assert!(scan(&mut dir, false).await?);
        assert_eq!(
            fs::read(root.join(format!("{doc}.metadata")))?,
            metadata.as_bytes()
        );
        for (part, bytes) in [
            ("pdf", pdf.as_slice()),
            ("content", content),
            ("metadata", metadata.as_bytes()),
        ] {
            let path = root.join(format!("{doc}.{part}"));
            fs::remove_file(&path)?;
            assert!(!scan(&mut dir, false).await?);
            fs::write(&path, bytes)?;
            assert!(!scan(&mut dir, false).await?);
        }
        if stage == 0 {
            // Repeat a quiet scan, this time replacing the page list at
            // the last admission check. An unchanged marker says nothing
            // about this write. Run this for unmarked books as well.
            use std::sync::atomic::{AtomicUsize, Ordering};
            let path = root.join(format!("{doc}.content"));
            let scan_until = async |dir: &mut Directory, stop: usize| {
                let calls = AtomicUsize::new(0);
                let current = || {
                    if calls.fetch_add(1, Ordering::Relaxed) == stop {
                        fs::write(&path, [content, b" "].concat()).unwrap();
                    }
                    true
                };
                dir.moves.begin(&entries).unwrap();
                let result = dir
                    .mirror(
                        &entries,
                        &reg,
                        &stock,
                        &current,
                        false,
                        (&sync, &mut vec![]),
                    )
                    .await;
                (calls.load(Ordering::Relaxed), result)
            };
            let (n, stable) = scan_until(&mut dir, usize::MAX).await;
            assert!(!stable?);
            let (_, changed) = scan_until(&mut dir, n - 1).await;
            assert_eq!(fs::read(&path)?, [content, b" "].concat());
            assert!(changed.is_err(), "missed late content, marker {notified}");
            fs::write(&path, content)?;
        }
        let path = root.join(format!("{doc}.metadata.remote"));
        // A PDF's first annotation can arrive before any local .rm exists.
        fs::write(folder.join(format!("{page}.rm.remote")), ink)?;
        for time in ["13", "14", "14"] {
            let remote = metadata.replace("12", time);
            fs::write(&path, &remote)?;
            assert!(!scan(&mut dir, false).await?);
            let log = log.lock().unwrap();
            let tip = log.head(&relay::Relay::sibling_writer(&writer)).unwrap();
            assert!(log.matches_entry(&tip, &format!("{page}/ink"), ink));
            assert!(log.matches_entry(&tip, "metadata", remote.as_bytes()));
            assert_eq!(fs::read(&path)?, remote.as_bytes());
        }
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stock_waits_for_missing_parents_before_creating_or_moving_folders() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let id = |n| format!("00000000-1111-2222-3333-44444444444{n}");
    let path = |n| live.path().join(format!("{}.metadata", id(n)));
    let folder = |n, parent: &str| Entry {
        document: id(n),
        book: None,
        indexed: None,
        excluded: false,
        trashed_by: BTreeSet::new(),
        metadata:
            serde_json::json!({"type":"CollectionType","parent": parent,"visibleName":"Work"})
                .to_string(),
    };
    let project = async |entries: &[Entry]| {
        let (mut dir, sync, stock) = test_stock(tmp.path(), live.path())?;
        dir.moves.begin(entries)?;
        dir.mirror(
            entries,
            &Registry::default(),
            &stock,
            &|| true,
            true,
            (&sync, &mut vec![]),
        )
        .await
    };
    assert!(project(&[folder(1, ""), folder(2, "")]).await?);
    let before = fs::read(path(2))?;
    fs::remove_file(path(1))?;
    let entries = [folder(1, ""), folder(2, &id(1)), folder(3, &id(1))];
    // A known folder might be deleted. Only stock may bring it back.
    for _ in 0..2 {
        assert!(!project(&entries).await?);
        assert!(!path(1).exists() && !path(3).exists());
        assert_eq!(fs::read(path(2))?, before);
    }
    // Stock may also mark the destination unavailable instead of
    // returning it. Neither case authorizes moving its child.
    for ext in ["tombstone", "cloudarchive"] {
        let marker = path(1).with_extension(ext);
        fs::write(&marker, b"deleted")?;
        assert!(!project(&entries).await?);
        assert!(!path(3).exists());
        assert_eq!(fs::read(path(2))?, before);
        fs::remove_file(marker)?;
    }
    // The destination arrived before its own parent.
    fs::write(path(1), folder(1, &id(4)).metadata)?;
    assert!(!project(&entries).await?);
    assert!(!path(3).exists());
    assert_eq!(fs::read(path(2))?, before);
    fs::write(path(1), &entries[0].metadata)?;
    assert!(project(&entries).await?);
    for n in [2, 3] {
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&fs::read(path(n))?)?["parent"],
            id(1)
        );
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stock_fetches_missing_ancestors_before_offering_moves() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let id = |n| format!("00000000-1111-2222-3333-44444444444{n}");
    let path = |n| live.path().join(format!("{}.metadata", id(n)));
    let data = |parent: &str| {
        serde_json::json!({"type":"CollectionType","parent": parent,"visibleName":"Work"})
            .to_string()
    };
    fs::write(path(1), data(&id(2)))?;
    fs::write(path(2), data(&id(3)))?;
    fs::write(path(4), data(""))?;
    let other = path(4).with_extension("metadata.remote");
    fs::write(&other, fs::read(path(1))?)?;
    for ready in [false, false, true] {
        if ready {
            fs::write(path(3), data(""))?;
        }
        let (mut dir, sync, stock) = test_stock(tmp.path(), live.path())?;
        let mut added = Vec::new();
        assert!(
            !dir.mirror(
                &[],
                &Registry::default(),
                &stock,
                &|| true,
                true,
                (&sync, &mut added)
            )
            .await?
        );
        assert_eq!(added.len(), if ready { 4 } else { 0 });
        assert!(other.exists());
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn private_downloads_can_fetch_missing_files() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let doc = "00000000-1111-2222-3333-444444444444";
    let metadata = br#"{"type":"DocumentType","parent":"","visibleName":"Book"}"#;
    let content = br#"{"fileType":"pdf","pages":["10000000-1111-2222-3333-444444444444"]}"#;
    let path = |ext: &str| live.path().join(format!("{doc}.{ext}"));
    fs::write(path("metadata"), metadata)?;
    fs::write(path("metadata.remote"), metadata)?;
    for stage in 0..3 {
        let (mut dir, sync, stock) = test_stock(tmp.path(), live.path())?;
        dir.hidden.insert(doc.into());
        if stage == 1 {
            fs::write(path("content"), content)?;
        }
        if stage == 2 {
            fs::write(path("pdf"), b"%PDF-1.7\n%%EOF")?;
        }
        let mut additions = vec![];
        let registry = Registry::default();
        assert!(
            !dir.mirror(
                &[],
                &registry,
                &stock,
                &|| true,
                true,
                (&sync, &mut additions)
            )
            .await?
        );
        assert!(additions.is_empty() && registry.lock().unwrap().is_empty());
        let (branch, log) = dir
            .local_history("stock-partial", &dir.relay.writer, doc, true)?
            .unwrap();
        let tip = log.head(&branch).unwrap();
        assert!(log.matches_entry(&tip, &archive_key("metadata"), metadata));
        assert!(log.matches_entry(&tip, "remote/metadata", metadata));
        if stage >= 1 {
            assert!(log.matches_entry(&tip, &archive_key("content"), content));
        }
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unknown_stock_sibling_holds_release_and_preserves_adjacent_originals() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let doc = "00000000-1111-2222-3333-444444444444";
    let page = "10000000-1111-2222-3333-444444444444";
    let root = live.path();
    let folder = root.join(doc);
    fs::create_dir(&folder)?;
    let top = format!("{doc}.extra.remote");
    let other = format!("{doc}/note.remote");
    let scene = weft_revisions::ink::empty_page(page).unwrap();
    fs::write(folder.join(format!("{page}.rm.remote")), &scene)?;
    fs::write(root.join(&top), b"extra")?;
    fs::write(root.join(&other), b"note")?;
    let mut initial = String::new();
    for bytes in [b"one", b"one", b"two"] {
        let (mut dir, sync, stock) = test_stock(tmp.path(), root)?;
        fs::write(folder.join(format!("{page}.rm")), bytes)?;
        let mut additions = vec![];
        assert!(dir
            .mirror(
                &[],
                &Registry::default(),
                &stock,
                &|| true,
                true,
                (&sync, &mut additions)
            )
            .await
            .is_err());
        assert!(additions.is_empty());
        let (_, log) = dir
            .local_history("stock-partial", &dir.relay.writer, doc, true)?
            .unwrap();
        let latest = log.ids().last().unwrap();
        if initial.is_empty() {
            initial = latest.to_owned();
        }
        assert_eq!(log.ids().len(), if bytes == b"one" { 1 } else { 2 });
        let old = archive_key(&format!("{page}/ink"));
        assert!(log.matches_entry(&initial, &old, b"one"));
        assert!(log.matches_entry(latest, &old, bytes));
        assert!(log.matches_entry(latest, &archive_key(&format!("remote/{page}/ink")), &scene));
        for (name, payload) in [(&top, b"extra".as_slice()), (&other, b"note")] {
            let key = opaque::key(name);
            assert_eq!(
                opaque::validate(&key, doc, &log.read(latest, &key)?.unwrap())?,
                payload
            );
            assert_eq!(fs::read(root.join(name))?, payload);
        }
    }
    Ok(())
}

#[test]
fn missing_editor_ancestry_keeps_local_bytes_pending() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let (mut dir, sync, mut editor) = test_stock(tmp.path(), live.path())?;
    editor.store.stock_owns_index = false;
    let doc = "00000000-1111-2222-3333-444444444444";
    let folder = "00000000-1111-2222-3333-444444444445";
    let metadata =
        serde_json::json!({"type":"DocumentType","parent":folder,"visibleName":"Book"}).to_string();
    fs::write(live.path().join(format!("{doc}.metadata")), &metadata)?;
    let registry = Registry::default();
    let scan = |dir: &mut Directory| -> io::Result<_> {
        let mut added = vec![];
        dir.scan(&[], &sync, &editor, &registry, None, &mut added)?;
        assert!(!added.iter().any(|e| e.document == doc));
        assert!(!dir.local.books.contains_key(doc));
        assert!(registry.lock().unwrap().is_empty());
        let mut health = serde_json::json!({});
        dir.offline.report(&mut health);
        Ok(health["historyPending"].clone())
    };
    assert_eq!(scan(&mut dir)?, 1);
    let (path, stamp) = &dir.incomplete[0][doc]["metadata"];
    assert_eq!(read_stamped(path, stamp)?, metadata.as_bytes());
    // The catalogue is still missing after the parent appears.
    for (parent, pending) in [("", 1), ("trash", 0)] {
        fs::write(
            live.path().join(format!("{folder}.metadata")),
            serde_json::json!({"type":"CollectionType","parent":parent,"visibleName":"Work"})
                .to_string(),
        )?;
        assert_eq!(scan(&mut dir)?, pending);
    }
    Ok(())
}

#[test]
fn local_format_marker_is_not_a_document_or_an_importable_resource() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let doc = "10000000-1111-2222-3333-444444444444";
    let name = format!("{doc}.local");
    let path = root.join(&name);
    let marker = b"{\n    \"contentFormatVersion\": 2\n}\n";
    fs::write(&path, marker)?;
    assert!(documents(&root)?.books.is_empty());
    let editor = crate::store::Store::new(root.clone());
    let stock = crate::store::Store::new(root.clone()).with_stock_index();
    for store in [&editor, &stock] {
        assert!(scan_pages(Files::new(), store, doc)?.is_empty());
    }

    // Changing an existing file does not change the directory listing.
    // Preserve any unrecognized payload in the ordinary opaque inventory.
    let future = br#"{"contentFormatVersion":2,"more":true}"#;
    fs::write(&path, future)?;
    assert!(documents(&root)?.books.contains_key(doc));
    let key = opaque::key(&name);
    for store in [&editor, &stock] {
        let files = scan_pages(Files::new(), store, doc)?;
        let (path, stamp) = &files[&key];
        let bytes = opaque::read(&root, &key, path, stamp)?;
        assert_eq!(opaque::validate(&key, doc, &bytes)?, future);
    }
    fs::write(&path, marker)?;
    fs::create_dir(root.join(doc))?;
    let nested = format!("{doc}/{name}");
    fs::write(root.join(&nested), marker)?;
    let files = scan_pages(Files::new(), &editor, doc)?;
    assert!(!files.contains_key(&key));
    assert!(files.contains_key(&opaque::key(&nested)));

    // One unreadable marker cannot abort the inventory for every other book.
    let orphan = "20000000-1111-2222-3333-444444444444";
    fs::hard_link(&path, root.join(format!("{orphan}.local")))?;
    let local = documents(&root)?.books;
    assert!(local[orphan].blocked);
    assert!(local.contains_key(doc));
    assert!(scan_pages(Files::new(), &editor, doc).is_err());
    Ok(())
}

#[test]
fn epub_index_requires_a_matching_book_and_a_recognized_layout() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let doc = "10000000-1111-2222-3333-444444444444";
    let name = format!("{doc}.epubindex");
    let path = root.join(&name);
    let key = opaque::key(&name);
    let editor = crate::store::Store::new(root.clone());
    let scan = || scan_pages(available_files(&root, doc, &["epub"])?, &editor, doc);
    let mut index = 26u32.to_be_bytes().to_vec();
    index.extend("rM epub index".encode_utf16().flat_map(u16::to_be_bytes));
    index.extend(1u32.to_be_bytes());
    index.extend([0u8; 40]); // three doubles, page count, empty name and two empty tables
    fs::write(&path, &index)?;
    assert!(scan()?.contains_key(&key));
    fs::write(root.join(format!("{doc}.epub")), b"book")?;
    assert!(!scan()?.contains_key(&key));
    index[33] = 3;
    fs::write(&path, &index)?;
    assert!(scan()?.contains_key(&key));
    // A well-framed but oversized UTF-16 layout name with two empty tables.
    index[33] = 1;
    index.resize(32 << 10, 0);
    index[62..66].copy_from_slice(&((32u32 << 10) - 74).to_be_bytes());
    fs::write(&path, &index)?;
    assert!(scan()?.contains_key(&key));
    Ok(())
}

#[test]
fn live_document_lock_stays_busy_and_is_never_captured() -> io::Result<()> {
    use std::os::unix::fs::symlink;
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let doc = "10000000-1111-2222-3333-444444444444";
    let other = "20000000-1111-2222-3333-444444444444";
    let name = format!("{doc}.lock");
    let path = root.join(&name);
    let editor = crate::store::Store::new(root.clone());
    let stock = crate::store::Store::new(root.clone()).with_stock_index();
    let scan = |store, id| scan_pages(Files::new(), store, id);
    let busy = || -> io::Result<()> {
        for store in [&editor, &stock] {
            let error = scan(store, doc).err().ok_or_else(invalid)?;
            assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
            assert!(!incomplete(&error));
            assert_eq!(
                store.check_quiet(doc).unwrap_err().kind(),
                io::ErrorKind::WouldBlock
            );
            assert!(scan(store, other)?.is_empty());
        }
        Ok(())
    };
    assert!(scan(&editor, doc)?.is_empty());
    let dirty = root.join(format!("{doc}.dirty"));
    fs::write(&dirty, [])?;
    busy()?;
    assert!(stock.extra_paths(doc)?.is_empty());
    assert!(editor.extra_paths(doc)?.is_empty());
    assert_eq!(fs::metadata(&dirty)?.len(), 0);
    fs::remove_file(&dirty)?;
    for bytes in [b"123\nxochitl\n".as_slice(), b"unknown"] {
        fs::write(&path, bytes)?;
        busy()?;
        assert_eq!(fs::read(&path)?, bytes);
    }
    fs::remove_file(&path)?;
    symlink(root.join("absent"), &path)?;
    busy()?;
    assert!(path.is_symlink());
    fs::remove_file(&path)?;
    fs::create_dir(&path)?;
    busy()?;
    fs::remove_dir(&path)?;
    fs::create_dir(root.join(doc))?;
    let nested = format!("{doc}/{name}");
    fs::write(root.join(&nested), b"unknown")?;
    for store in [&editor, &stock] {
        store.check_quiet(doc)?;
        let files = scan(store, doc)?;
        assert_eq!(files.len(), 1);
        assert!(files.contains_key(&opaque::key(&nested)));
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stopped_download_does_not_wait_for_an_editor_in_the_private_library() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let root = live.path();
    let doc = "00000000-1111-2222-3333-444444444444";
    let other = "10000000-1111-2222-3333-444444444444";
    let dirty = root.join(format!("{doc}.dirty"));
    let pdf = b"%PDF-1.7\n%%EOF";
    for id in [doc, other] {
        fs::write(root.join(format!("{id}.pdf")), pdf)?;
        fs::write(
            root.join(format!("{id}.metadata")),
            br#"{"type":"DocumentType","parent":"","visibleName":"Book"}"#,
        )?;
        fs::write(
            root.join(format!("{id}.content")),
            br#"{"fileType":"pdf","pages":["12345678-0000-4000-a000-000000000001"]}"#,
        )?;
    }
    fs::write(&dirty, [])?;
    let stamp = FileStamp::from_metadata(&fs::symlink_metadata(&dirty)?).unwrap();
    let _pause = relay::TRANSFERS
        .acquire_many(weft_revisions::relay::MAX_TRANSFERS as u32)
        .await
        .unwrap();
    let mut captured = BTreeMap::new();
    for pass in 0..2 {
        let (mut dir, sync, stock) = test_stock(tmp.path(), root)?;
        let reg = Registry::default();
        dir.mirror(&[], &reg, &stock, &|| true, false, (&sync, &mut vec![]))
            .await?;
        for id in [doc, other] {
            let book = dir.local.books.get(id).ok_or_else(invalid)?;
            let log = book.log.as_ref().unwrap().lock().unwrap();
            let (_, pin) = book.initial(&log)?.unwrap();
            assert!(log.matches_entry(&pin, "pdf", pdf));
            assert_eq!(log.ids().count(), 1);
            if pass == 0 {
                captured.insert(id, pin);
            } else {
                assert_eq!(captured[id], pin);
            }
            assert!(stock.store.extra_paths(id)?.is_empty());
        }
        assert!(FileStamp::from_metadata(&fs::symlink_metadata(&dirty)?).as_ref() == Some(&stamp));
        for pending in dir.local.books.values_mut() {
            pending.stop().await;
        }
        // A stock path by itself grants no permission outside the stopped pass.
        assert_eq!(
            stock.store.check_local_lock(doc).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
    }
    Ok(())
}

#[test]
fn download_permission_expires_with_the_stopped_scan() -> io::Result<()> {
    use std::os::unix::fs::symlink;
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let doc = "00000000-1111-2222-3333-444444444444";
    let dirty = root.join(format!("{doc}.dirty"));
    let lock = root.join(format!("{doc}.lock"));
    let aside = root.join("other");
    let mut store = crate::store::Store::new(root.to_owned()).with_stock_index();
    let busy = |store: &crate::store::Store| {
        let err = store.check_local_lock(doc).unwrap_err();
        assert_eq!(err.raw_os_error(), Some(libc::EWOULDBLOCK));
        assert!(!incomplete(&err));
    };
    fs::write(&dirty, [])?;
    busy(&store);
    let stamp = documents(root)?.downloads.remove(doc).unwrap();
    let downloads = Arc::new(BTreeMap::from([(doc.to_owned(), stamp)]));
    store.stopped_downloads = Arc::downgrade(&downloads);
    store.check_local_lock(doc)?;
    let mut editor = store.clone();
    editor.stock_owns_index = false;
    busy(&editor);
    fs::write(&lock, [])?;
    busy(&store);
    fs::remove_file(&lock)?;
    store.check_local_lock(doc)?;
    let copy = store.clone();
    drop(downloads);
    busy(&copy);

    // A new generation cannot use the first scan's stamp, even for a
    // replacement empty file with the same name.
    let stamp = documents(root)?.downloads.remove(doc).unwrap();
    let downloads = Arc::new(BTreeMap::from([(doc.to_owned(), stamp)]));
    store.stopped_downloads = Arc::downgrade(&downloads);
    store.check_local_lock(doc)?;
    fs::rename(&dirty, &aside)?;
    busy(&store);
    fs::write(&dirty, [])?;
    busy(&store);
    fs::write(&dirty, b"pending")?;
    busy(&store);
    assert!(documents(root)?.books[doc].blocked);
    fs::remove_file(&dirty)?;
    fs::hard_link(&aside, &dirty)?;
    busy(&store);
    assert!(documents(root)?.books[doc].blocked);
    fs::remove_file(&dirty)?;
    symlink(&aside, &dirty)?;
    busy(&store);
    assert!(documents(root)?.books[doc].blocked);
    fs::remove_file(&dirty)?;
    fs::create_dir(&dirty)?;
    busy(&store);
    assert!(documents(root)?.books[doc].blocked);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_download_notification_does_not_complete_a_partial_book() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let doc = "00000000-1111-2222-3333-444444444444";
    let path = |suffix: &str| live.path().join(format!("{doc}.{suffix}"));
    fs::write(path("dirty"), [])?;
    let (mut dir, sync, stock) = test_stock(tmp.path(), live.path())?;
    let registry = Registry::default();
    for stage in 0..3 {
        if stage == 1 {
            fs::write(
                path("content"),
                br#"{"fileType":"pdf","pages":["10000000-1111-2222-3333-444444444444"]}"#,
            )?;
        }
        if stage == 2 {
            fs::write(
                path("metadata"),
                br#"{"type":"DocumentType","parent":"","visibleName":"Book"}"#,
            )?;
        }
        let mut additions = vec![];
        assert!(
            !dir.mirror(
                &[],
                &registry,
                &stock,
                &|| true,
                true,
                (&sync, &mut additions)
            )
            .await?
        );
        assert!(additions.is_empty());
        assert!(registry.lock().unwrap().is_empty());
        assert!(!path("pdf").exists());
        assert_eq!(fs::metadata(path("dirty"))?.len(), 0);
        if stage != 0 {
            let (branch, log) = dir
                .local_history("stock-partial", &dir.relay.writer, doc, true)?
                .unwrap();
            let tip = log.head(&branch).unwrap();
            assert!(log.matches_entry(&tip, &archive_key("content"), &fs::read(path("content"))?));
            assert!(!log
                .keys(&tip)
                .contains(opaque::key(&format!("{doc}.dirty")).as_str()));
        }
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn download_release_rechecks_late_files() -> io::Result<()> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    for suffix in ["content", "metadata.remote", "extra.remote", "lock"] {
        let tmp = tempfile::tempdir()?;
        let live = tempfile::tempdir()?;
        let doc = "00000000-1111-2222-3333-444444444444";
        let path = |ext: &str| live.path().join(format!("{doc}.{ext}"));
        fs::write(path("dirty"), [])?;
        let (mut dir, sync, stock) = test_stock(tmp.path(), live.path())?;
        let calls = AtomicUsize::new(0);
        let current = || {
            if calls.fetch_add(1, Ordering::Relaxed) == 1 {
                fs::write(path(suffix), b"late").unwrap();
            }
            true
        };
        let result = dir
            .mirror(
                &[],
                &Registry::default(),
                &stock,
                &current,
                true,
                (&sync, &mut vec![]),
            )
            .await;
        assert_eq!(fs::read(path(suffix))?, b"late");
        assert!(result.is_err(), "uncaptured {suffix} released");
    }
    Ok(())
}

#[test]
fn download_release_ignores_an_empty_notification_for_a_reader_hold() -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir()?;
    let doc = "00000000-1111-2222-3333-444444444444";
    let dirty = tmp.path().join(format!("{doc}.dirty"));
    fs::write(&dirty, [])?;
    assert!(still_captured(
        &BTreeMap::new(),
        &[doc],
        &documents(tmp.path())?.books
    ));
    fs::set_permissions(&dirty, fs::Permissions::from_mode(0o666))?;
    assert!(documents(tmp.path())?.books[doc].blocked);
    Ok(())
}

#[test]
fn download_release_sees_same_name_replacements() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let doc = "00000000-1111-2222-3333-444444444444";
    let path = |ext: &str| root.join(format!("{doc}.{ext}"));
    let mut stock = crate::store::Store::new(root.to_owned()).with_stock_index();
    fs::write(path("dirty"), [])?;
    fs::write(path("content"), b"one")?;
    fs::write(path("metadata.remote"), b"two")?;
    let initial = documents(root)?;
    let downloads = Arc::new(initial.downloads);
    stock.stopped_downloads = Arc::downgrade(&downloads);
    let mut before = download_inputs(&stock, doc, initial.books.get(doc))?;
    for name in ["content", "metadata.remote"] {
        fs::write(root.join("replacement"), b"new")?;
        fs::rename(root.join("replacement"), path(name))?;
        let latest = documents(root)?;
        assert!(latest.downloads == *downloads);
        let after = download_inputs(&stock, doc, latest.books.get(doc))?;
        assert!(before != after);
        before = after;
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn download_release_checks_other_books_even_after_an_empty_scan() -> io::Result<()> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    for initial_marker in [false, true] {
        for suffix in ["lock", "dirty", "content", "metadata.remote"] {
            let tmp = tempfile::tempdir()?;
            let live = tempfile::tempdir()?;
            if initial_marker {
                fs::write(
                    live.path()
                        .join("00000000-1111-2222-3333-444444444444.dirty"),
                    [],
                )?;
            }
            let path = live
                .path()
                .join(format!("10000000-1111-2222-3333-444444444444.{suffix}"));
            let (mut dir, sync, stock) = test_stock(tmp.path(), live.path())?;
            let calls = AtomicUsize::new(0);
            let current = || {
                if calls.fetch_add(1, Ordering::Relaxed) == 1 {
                    fs::write(&path, b"late").unwrap();
                }
                true
            };
            let result = dir
                .mirror(
                    &[],
                    &Registry::default(),
                    &stock,
                    &current,
                    true,
                    (&sync, &mut vec![]),
                )
                .await;
            assert_eq!(fs::read(path)?, b"late");
            assert!(result.is_err(), "uncaptured {suffix} released");
        }
    }
    Ok(())
}

// The independent oracle is the current filesystem and the last private
// capture. A successful handoff must cover the exact bytes on disk. A
// deferred handoff must finish when the directory stops changing.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stopped_handoff_seeded_changes() -> io::Result<()> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let number = |name| {
        std::env::var(name)
            .ok()
            .map(|n| n.parse::<u64>().expect("decimal seed"))
    };
    let start = number("WEFT_HISTORY_SEED");
    let count = number("WEFT_HISTORY_CASES").unwrap_or(if start.is_some() { 1 } else { 24 });
    assert!((1..=512).contains(&count));
    for i in 0..count {
        let seed = start.unwrap_or(0).wrapping_add(i);
        let variant = seed / 24;
        let doc = "10000000-1111-2222-3333-444444444444";
        let tmp = tempfile::tempdir()?;
        let live = tempfile::tempdir()?;
        let root = live.path();
        let path = |ext: &str| root.join(format!("{doc}.{ext}"));
        fs::write(root.join("00000000-1111-2222-3333-444444444444.dirty"), [])?;
        if seed % 2 == 1 {
            fs::write(path("dirty"), [])?;
        }
        fs::write(
            path("content"),
            br#"{"fileType":"notebook","formatVersion":1,"pages":[]}"#,
        )?;
        let (mut dir, sync, stock) = test_stock(tmp.path(), root)?;
        let reg = Registry::default();
        dir.mirror(&[], &reg, &stock, &|| true, false, (&sync, &mut vec![]))
            .await?;
        let ext = ["content", "pagedata", "content.remote", "lock"][(seed / 2 % 4) as usize];
        let gate = [3, 2, 1][(seed / 8 % 3) as usize];
        let calls = AtomicUsize::new(0);
        let bytes = match ext {
            "content" | "content.remote" => format!(
                r#"{{"fileType":"notebook","formatVersion":1,"pages":["12345678-0000-4000-a000-{:012x}"]}}"#,
                seed & 0xffffffffffff
            ),
            "pagedata" => "Blank\n".repeat(1 + (seed % 7) as usize),
            _ => String::new(),
        };
        let current = || {
            if calls.fetch_add(1, Ordering::Relaxed) == gate {
                if variant & 1 == 0 {
                    let next = root.join("replacement");
                    fs::write(&next, &bytes).unwrap();
                    fs::rename(next, path(ext)).unwrap();
                } else {
                    fs::write(path(ext), &bytes).unwrap();
                }
            }
            true
        };
        let pass = dir
            .mirror(&[], &reg, &stock, &current, true, (&sync, &mut vec![]))
            .await;
        assert_eq!(fs::read(path(ext))?, bytes.as_bytes(), "seed {seed}");
        let verified = |dir: &Directory| -> io::Result<bool> {
            let (writer, log) = dir
                .local_history("stock-partial", &dir.relay.writer, doc, true)?
                .unwrap();
            let tip = log.head(&writer).unwrap();
            let matches = |name: &str, key: &str| -> io::Result<bool> {
                Ok(!path(name).exists() || log.matches_entry(&tip, key, &fs::read(path(name))?))
            };
            Ok(!path("lock").exists()
                && matches("content", &archive_key("content"))?
                && matches("pagedata", "pagedata")?
                && matches("content.remote", "remote/content")?)
        };
        assert!(
            pass.is_err() || verified(&dir)?,
            "released before capture at seed {seed}"
        );
        if ext == "lock" {
            fs::remove_file(path(ext))?;
        }
        if variant & 2 != 0 {
            drop(dir);
            dir = test_stock(tmp.path(), root)?.0;
        }
        dir.mirror(&[], &reg, &stock, &|| true, true, (&sync, &mut vec![]))
            .await?;
        assert!(verified(&dir)?, "missed retry at seed {seed}");
    }
    if let Some(first) = start {
        eprintln!("checked {count} stopped handoffs, first seed {first}");
    }
    Ok(())
}
