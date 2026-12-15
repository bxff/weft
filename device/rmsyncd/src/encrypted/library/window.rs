//! Only the editor's directory feed negotiates availability. A held notebook
//! keeps its ordinary local writer and its original place in the directory.
use super::*;
use std::time::{Instant, SystemTime};
use weft_revisions::relay::window::{
    Action, Check, Item, Proof, Query, Report, State, SCOPE_BATCH,
};

#[derive(Default)]
pub(super) struct Window {
    enabled: Option<bool>,
    checked: Option<Instant>,
    status: BTreeMap<String, Option<State>>,
}

impl Window {
    pub fn known(&self) -> bool {
        self.enabled.is_some()
    }

    pub fn may_defer(&self) -> bool {
        self.enabled != Some(false)
    }

    pub fn connected(&mut self, enabled: bool) {
        if self.enabled.replace(enabled) != Some(enabled) {
            self.checked = None;
        }
    }

    pub fn tablet_only(&self, scope: &str) -> bool {
        self.may_defer() && matches!(self.status.get(scope), Some(Some(State::Tablet)))
    }

    pub fn available(&self, scope: &str) -> bool {
        !self.may_defer() || matches!(self.status.get(scope), Some(None))
    }

    pub fn held(&self, scope: &str) -> bool {
        self.may_defer() && !matches!(self.status.get(scope), Some(None | Some(State::Upload)))
    }

    // A partial survey can only clear a hold on a book in that batch.
    fn record<'a>(&mut self, queried: impl IntoIterator<Item = &'a str>, report: Report) {
        for scope in queried {
            self.status.insert(scope.to_owned(), None);
        }
        self.status
            .extend(report.status.into_iter().map(|(s, v)| (s, Some(v))));
    }

    fn apply(&self, registry: &Registry, local: &folders::Enrollment) {
        for (doc, (scope, signal)) in &*registry.lock().unwrap() {
            if !doc.is_empty() {
                let unpublished = local.books.get(doc).is_some_and(|p| p.library == *scope);
                signal.pause(unpublished || self.held(scope));
            }
        }
    }
}

fn opened(meta: &serde_json::Value) -> u64 {
    meta["lastOpened"]
        .as_str()
        .and_then(|t| t.parse().ok())
        .filter(|t| *t < (1_u64 << 53))
        .unwrap_or(0)
}

fn reading_time(log: &Journal, revision: &str) -> Option<u64> {
    let bytes = log.read(revision, "metadata").ok()??;
    Some(opened(&serde_json::from_slice(&bytes).ok()?))
}

fn pending_visit(log: &Journal, writer: &str, unmerged: &[String], prior: u64) -> Option<u64> {
    let id = log.history().head(writer)?;
    if !unmerged.contains(&id) {
        return None;
    }
    reading_time(log, &id).filter(|&time| time > prior)
}

#[test]
fn only_a_newer_editor_open_can_promote_a_refused_upload() -> io::Result<()> {
    let home = tempfile::tempdir()?;
    let mut log = Journal::open(home.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let scope = "01".repeat(16);
    let writer = "02".repeat(16);
    let save = |log: &mut Journal, branch: &str, stamp: u64| -> io::Result<()> {
        let bytes = serde_json::to_vec(&serde_json::json!({"lastOpened": stamp.to_string()}))?;
        log.capture(branch, [Ok(("metadata".into(), bytes))], || Ok(()))?;
        Ok(())
    };
    save(&mut log, &scope, 1)?;
    log.fork_writer(&writer, None)?;
    save(&mut log, &writer, 2)?;
    let pending = log.history().replica_tips().map_err(io::Error::other)?;
    assert_eq!(pending_visit(&log, &writer, &pending, 1), Some(2));
    assert_eq!(pending_visit(&log, &writer, &pending, 2), None);
    assert_eq!(pending_visit(&log, &writer, &[], 1), None);
    assert_eq!(pending_visit(&log, &"03".repeat(16), &pending, 1), None);
    Ok(())
}

pub(super) fn old(meta: &serde_json::Value) -> Option<u64> {
    let last = opened(meta);
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .ok()?
        .as_millis();
    (last > 0 && now.saturating_sub(last.into()) >= 50 * 86_400_000).then_some(last)
}

impl Directory {
    // Reserve the original first save before advertising an older local book.
    // Until the reservation and directory commit both succeed, enrollment stays
    // in the sealed local journal exactly as for any other interrupted import.
    async fn reserve(&mut self, head: &str, additions: &mut Vec<Entry>) -> io::Result<()> {
        let mut waiting = BTreeSet::new();
        let mut rows = Vec::new();
        for (doc, pending) in &self.local.books {
            if self.hidden.contains(doc) {
                continue;
            }
            let scope = &pending.library;
            let Some(&time) = self.local.deferred.get(scope) else {
                continue;
            };
            if pending.target.is_some() || self.opened.contains_key(doc) {
                continue;
            }
            let Some(log) = pending.log.as_ref().and_then(|l| l.try_lock().ok()) else {
                waiting.insert(scope.clone());
                continue;
            };
            let Some((first, tip)) = pending.initial(&log)? else {
                continue;
            };
            let changed = log.history().needs_merge(&tip).map_err(io::Error::other)?;
            if !changed && !additions.iter().any(|e| &e.document == doc) {
                continue;
            }
            let parts = if changed {
                vec![]
            } else {
                log.ids().take_while(|id| **id != first).cloned().collect()
            };
            rows.push((scope.clone(), first.to_owned(), time, changed, parts));
        }
        for batch in rows.chunks(48) {
            if self.relay.window_enabled() {
                let items = batch
                    .iter()
                    .map(|(scope, anchor, time, changed, parts)| Item {
                        scope,
                        anchor,
                        opened: *time,
                        action: if *changed {
                            Action::Resume
                        } else {
                            Action::Defer
                        },
                        parts,
                    })
                    .collect::<Vec<_>>();
                let reply = self.relay.window(head, Query::Survey(&items)).await?;
                self.window.record(items.iter().map(|i| i.scope), reply);
            }
            for (scope, _, _, changed, _) in batch {
                if !self.relay.window_enabled() || !self.window.held(scope) {
                    self.local.deferred.remove(scope);
                    self.dirty = true;
                    waiting.insert(scope.clone());
                } else if *changed {
                    // A reservation covers only the original capture. Never
                    // index an unpublished merge while Resume awaits a slot.
                    waiting.insert(scope.clone());
                }
            }
        }
        additions.retain(|e| {
            e.book
                .as_ref()
                .is_none_or(|key| !waiting.contains(&key.library))
        });
        Ok(())
    }

    pub(super) async fn sync_window(
        &mut self,
        head: &str,
        entries: &[Entry],
        clients: (&AppState, &Registry),
        sync: &relay::Connection,
        additions: &mut Vec<Entry>,
        listed: bool,
    ) -> io::Result<()> {
        let (state, registry) = clients;
        self.reserve(head, additions).await?;
        if self.dirty {
            self.persist_enrollment()?;
        }
        if self.relay.window_enabled()
            && self
                .window
                .checked
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(8))
        {
            self.survey(head, entries, state, registry, sync, listed)
                .await?;
            self.window.checked = Some(Instant::now());
        }
        self.window.apply(registry, &self.local);
        Ok(())
    }

    async fn survey(
        &mut self,
        head: &str,
        entries: &[Entry],
        state: &AppState,
        registry: &Registry,
        sync: &relay::Connection,
        listed: bool,
    ) -> io::Result<()> {
        let mut missing = vec![];
        let mut survey = vec![];
        let mut books = BTreeMap::new();
        let mut archived = BTreeSet::new();
        for entry in entries {
            let Some(key) = &entry.book else { continue };
            let seen = Item {
                scope: &key.library,
                anchor: &key.revision,
                opened: 0,
                action: Action::Seen,
                parts: &[],
            };
            if self.hidden.contains(&entry.document) {
                // Only a listed Trash item may recall its last synced copy.
                // Never install it or send a local save, open or offload proof.
                if self.no_install.contains(&entry.document)
                    && !state.store.excluded(&entry.document)
                    && !self.local.deferred.contains_key(&key.library)
                    && !self.local.books.contains_key(&entry.document)
                {
                    archived.insert(key.library.as_str());
                    books.insert(key.library.as_str(), entry);
                    missing.push(seen);
                }
                continue;
            }
            let Some(Some(book)) = self.opened.get_mut(&entry.document) else {
                missing.push(seen);
                continue;
            };
            let signal = registry
                .lock()
                .unwrap()
                .get(&entry.document)
                .filter(|(scope, s)| {
                    *scope == key.library && s.recording.load(std::sync::atomic::Ordering::Acquire)
                })
                .map(|(_, signal)| signal.clone());
            let Some((signal, log)) = signal.zip(book.journal.try_lock().ok()) else {
                missing.push(seen);
                continue;
            };
            let h = log.history();
            let Some(tip) = h
                .live_head(&key.library)
                .filter(|_| h.live_contains(&key.library, &key.revision))
            else {
                missing.push(seen);
                continue;
            };
            if h.is_confirmed(&key.revision) && self.local.deferred.remove(&key.library).is_some() {
                self.dirty = true;
            }
            let Ok(unmerged) = h.replica_tips() else {
                continue;
            };
            let time = match &book.last_open {
                Some((prior, time)) if prior == &tip => *time,
                _ => {
                    let Some(time) = reading_time(&log, &tip) else {
                        continue;
                    };
                    book.last_open = Some((tip.clone(), time));
                    time
                }
            };
            // A quota refusal can prevent a real tablet open from reaching
            // the merged head. Report only a newer editor timestamp, never
            // a stock refresh or the time of an upload attempt.
            let visit = if !unmerged.is_empty()
                && matches!(
                    *signal.refused.lock().unwrap(),
                    Some(relay::StorageLimit::Quota)
                )
                && h.is_confirmed(&tip)
                && self.window.available(&key.library)
            {
                let writer = relay::Relay::book_writer(&self.relay.writer, &key.library, false);
                pending_visit(&log, &writer, &unmerged, time)
            } else {
                None
            };
            let action = if visit.is_some() {
                Action::Open
            } else if book.stock_state == StockState::Unresolved || !unmerged.is_empty() {
                Action::Resume
            } else if h.is_confirmed(&tip) && time != 0 {
                Action::Open
            } else {
                Action::Seen
            };
            books.insert(key.library.as_str(), entry);
            survey.push(Item {
                action,
                opened: visit.unwrap_or(time),
                ..seen
            });
        }
        for batch in missing.chunks(SCOPE_BATCH) {
            let scopes: Vec<_> = batch.iter().map(|i| i.scope.to_owned()).collect();
            let reply = self.relay.window(head, Query::Status(&scopes)).await?;
            let free = reply.free;
            self.window.record(scopes.iter().map(String::as_str), reply);
            // The relay can restore a retired tablet's archive onto an empty
            // replacement. Only a complete local journal can prove the return.
            survey.extend(batch.iter().copied().filter(
                |i| match self.window.status.get(i.scope) {
                    Some(Some(State::Tablet)) => !free,
                    Some(Some(State::Requested | State::Returning)) => true,
                    Some(Some(State::Upload)) => archived.contains(i.scope),
                    _ => false,
                },
            ));
        }
        if !listed {
            // A refused directory write may itself need space. Keep proofs
            // for books still listed exactly as they are on the relay.
            let (confirmed, accepted) = self.entries(head)?;
            if confirmed != head {
                return Err(invalid());
            }
            let pending = unsettled(&accepted, entries)?;
            books.retain(|_, entry| !pending.contains(&entry.document));
        }
        for items in survey.chunks(512) {
            let mut reply = self.relay.window(head, Query::Survey(items)).await?;
            let checks = std::mem::take(&mut reply.checks);
            self.window
                .record(items.iter().map(|item| item.scope), reply);
            for check in checks {
                let scope = check.0.clone();
                let Some(&entry) = books.get(scope.as_str()) else {
                    continue;
                };
                let Ok(slot) = relay::SCANS.try_acquire() else {
                    break;
                };
                let proof = if archived.contains(scope.as_str()) {
                    // A hidden book may only confirm an assigned return. It
                    // must never prove that a live copy is safe to offload.
                    if !self.recalling(entry, &state.store) {
                        continue;
                    }
                    self.recall(entry, sync, check).await
                } else {
                    let book = self.opened[&entry.document].as_ref().unwrap();
                    tokio::task::block_in_place(|| self.prove(entry, book, state, registry, check))
                };
                drop(slot);
                let Ok(proof) = proof else { continue };
                // Nothing, including an editor or stock lock, spans this request.
                if let Ok(reply) = self.relay.window(head, Query::Confirm(proof)).await {
                    self.window.record([scope.as_str()], reply);
                }
            }
        }
        Ok(())
    }
}

impl Directory {
    pub(super) fn recalling(&self, entry: &Entry, store: &crate::store::Store) -> bool {
        self.no_install.contains(&entry.document)
            && self.hidden.contains(&entry.document)
            && !store.excluded(&entry.document)
            && entry
                .book
                .as_ref()
                .is_some_and(|b| self.window.status.get(&b.library) == Some(&Some(State::Upload)))
    }

    // Verify a previously uploaded book without installing it, reading
    // private native edits or starting a writer.
    async fn recall(
        &mut self,
        entry: &Entry,
        sync: &relay::Connection,
        check: Check,
    ) -> io::Result<Proof> {
        let key = entry.book.as_ref().ok_or_else(invalid)?;
        let doc = &entry.document;
        let verify = |dir: &Self, log: &mut Journal| {
            tokio::task::block_in_place(|| {
                dir.verified_tip(entry, log)?;
                check.prove_return(log)
            })
        };
        if let Some(Some(book)) = self.opened.get(doc) {
            let mut log = book
                .journal
                .try_lock()
                .map_err(|_| io::ErrorKind::WouldBlock)?;
            return verify(self, &mut log);
        }
        let ready = self.renewed(entry).await?;
        let enrollment = Enrollment {
            document: doc.clone(),
            library: key.library.clone(),
            key: key.key.clone(),
            from: Some(key.revision.clone()),
        };
        let (mut log, remote) = tokio::task::block_in_place(|| {
            enrollment.journal(&self.path, Home::Library(&self.home), Some(sync))
        })?;
        if !ready {
            return Err(self.bootstrap_book(doc, log, remote.ok_or_else(invalid)?, &key.revision));
        }
        verify(self, &mut log)
    }

    fn verified_tip(&self, entry: &Entry, log: &mut Journal) -> io::Result<String> {
        let key = entry.book.as_ref().ok_or_else(invalid)?;
        let h = log.history();
        let tip = h.live_head(&key.library).ok_or_else(invalid)?;
        if !h.live_range(
            &key.library,
            &key.revision,
            entry.indexed.as_ref().unwrap_or(&key.revision),
        ) || self
            .pins
            .as_ref()
            .is_some_and(|pins| !h.has_pin_packets(pins))
        {
            return Err(invalid());
        }
        verify_member(log, &tip, &entry.document, Some(&key.kind))?;
        discover::check_pages(log, &tip)?;
        Ok(tip)
    }

    fn prove(
        &self,
        entry: &Entry,
        book: &OpenBook,
        state: &AppState,
        registry: &Registry,
        check: Check,
    ) -> io::Result<Proof> {
        use std::sync::atomic::Ordering::Acquire;
        let doc = &entry.document;
        let key = &book.key;
        let signal = registry
            .lock()
            .unwrap()
            .get(doc)
            .filter(|(scope, _)| *scope == key.library)
            .map(|(_, s)| s.clone())
            .ok_or_else(invalid)?;
        if signal.hidden()
            || book.stock_state != StockState::Clear
            || !signal.recording.load(Acquire)
            || signal.held.load(Acquire)
            || self.local.waiting()
        {
            return Err(invalid());
        }
        let mut log = book
            .journal
            .try_lock()
            .map_err(|_| io::ErrorKind::WouldBlock)?;
        if !log
            .history()
            .replica_tips()
            .map_err(io::Error::other)?
            .is_empty()
        {
            return Err(invalid());
        }
        let tip = self.verified_tip(entry, &mut log)?;
        let proof = check.prove(&log)?;
        let meta: serde_json::Value =
            serde_json::from_slice(&log.read(&tip, "metadata")?.ok_or_else(invalid)?)?;
        let parent = weft_revisions::catalogue::document_parent(&meta).ok_or_else(invalid)?;
        if Listing::read(&meta) != Listing::read(&serde_json::from_str(&entry.metadata)?)
            || !state.store.can_apply_parent(doc, parent)
        {
            return Err(invalid());
        }
        let verify = |store: &crate::store::Store, stock: bool| -> io::Result<Files> {
            let writer = relay::Relay::book_writer(&self.relay.writer, &key.library, stock);
            if log.history().head(&writer).is_none()
                || log.history().adoption_target(&writer).is_some()
            {
                return Err(invalid());
            }
            let root = &store.xochitl_dir;
            let files = settled(root, doc)?;
            let mut expected = native_keys(&log, &tip, log.keys(&tip))?;
            if !expected.remove("document")
                || files.keys().any(|key| !expected.remove(key.as_str()))
            {
                return Err(invalid());
            }
            // Both the verified journal and the editor must retain the entire
            // asset set. Only the secondary stock copy can omit an unused file.
            for key in expected {
                if !stock || !unreferenced_photo(&log, &tip, key, &files)? {
                    return Err(invalid());
                }
            }
            for next in changed_files(&files, &Files::new()) {
                let (path, bytes) = next?;
                if !log.matches_entry(&tip, &path, &bytes) {
                    return Err(invalid());
                }
            }
            Ok(files)
        };
        let files = verify(&state.store, false)?;
        #[cfg(target_os = "linux")]
        if let Some((peer, stock)) = &self.paired {
            let guard = peer.project()?;
            if !guard.has_baseline() {
                return Err(invalid());
            }
            let copy = verify(&stock.store, true)?;
            if copy != settled(&stock.store.xochitl_dir, doc)? || !guard.admission.current() {
                return Err(invalid());
            }
        }
        #[cfg(target_os = "linux")]
        let locks = state.store.lock_editor_page(doc)?;
        if settled(&state.store.xochitl_dir, doc)? != files {
            return Err(invalid());
        }
        #[cfg(target_os = "linux")]
        if let Some(locks) = locks {
            locks.verify()?;
        }
        Ok(proof)
    }
}

// Inventory deliberately ignores work in progress. For offload there must be
// no outstanding installation, stock sidecar or deletion in either copy.
pub(super) fn settled(root: &Path, doc: &str) -> io::Result<Files> {
    let files = inventory(root, doc)?;
    for entry in fs::read_dir(root)? {
        let file = entry?;
        let name = file.file_name();
        let name = name.to_str().ok_or_else(invalid)?;
        if name.starts_with(".weft-install-") && name.ends_with(doc)
            || name.strip_prefix(doc).is_some_and(|ext| {
                matches!(ext, ".tombstone" | ".cloudarchive") || ext.ends_with(".remote")
            })
        {
            return Err(invalid());
        }
    }
    let path = root.join(doc);
    if !restore::absent(&path)? {
        for entry in fs::read_dir(path)? {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_str().ok_or_else(invalid)?;
            if name.starts_with(".weft-enroll-") || name.ends_with(".remote") {
                return Err(invalid());
            }
            if uuid(name) {
                for image in fs::read_dir(entry.path())? {
                    if image?.file_name().to_string_lossy().ends_with(".remote") {
                        return Err(invalid());
                    }
                }
            }
        }
    }
    Ok(files)
}

// decode visits parents before children. Compare the proposed entries in
// place, before additions or sorting. A new name on a folder is harmless,
// but changing its parent, Trash or exclusion invalidates its whole subtree.
fn unsettled(accepted: &[Entry], proposed: &[Entry]) -> io::Result<BTreeSet<String>> {
    if accepted.len() != proposed.len() {
        return Err(invalid());
    }
    let mut pending = BTreeSet::new();
    for (old, new) in accepted.iter().zip(proposed) {
        if old.document != new.document {
            return Err(invalid());
        }
        let before: serde_json::Value = serde_json::from_str(&old.metadata)?;
        let parent = before["parent"].as_str().ok_or_else(invalid)?;
        let moved = if old.metadata == new.metadata {
            false
        } else {
            let after: serde_json::Value = serde_json::from_str(&new.metadata)?;
            before["parent"] != after["parent"] || before["deleted"] != after["deleted"]
        };
        if pending.contains(parent)
            || moved
            || old.excluded != new.excluded
            || old.trashed_by != new.trashed_by
            || (old.book.is_some() || new.book.is_some()) && old != new
        {
            pending.insert(old.document.clone());
        }
    }
    Ok(pending)
}

#[test]
fn a_directory_edit_can_free_space_using_an_unrelated_proof() -> io::Result<()> {
    let row = |document: &str, parent: &str, book: bool| Entry {
        document: document.into(),
        metadata: serde_json::json!({"visibleName":"Old","parent":parent}).to_string(),
        excluded: false,
        trashed_by: BTreeSet::new(),
        indexed: None,
        book: book.then(|| Book {
            library: document.into(),
            key: "k".into(),
            revision: "r".into(),
            kind: "notebook".into(),
        }),
    };
    let accepted = [
        row("folder", "", false),
        row("other", "", true),
        row("child", "folder", false),
        row("inside", "child", true),
    ];
    let mut next = accepted.clone();
    next[0].metadata = serde_json::json!({"visibleName":"New","parent":""}).to_string();
    assert!(unsettled(&accepted, &next)?.is_empty());
    for n in 0..3 {
        let mut next = accepted.clone();
        match n {
            0 => next[0].excluded = true,
            1 => {
                next[0].trashed_by.insert("tablet".into());
            }
            _ => next[0] = row("folder", "elsewhere", false),
        }
        let pending = unsettled(&accepted, &next)?;
        assert!(pending.contains("inside"));
        assert!(!pending.contains("other"));
    }
    next[1].indexed = Some("new".into());
    assert!(unsettled(&accepted, &next)?.contains("other"));
    Ok(())
}
