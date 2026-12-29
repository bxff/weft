//! Only the editor's directory feed negotiates availability. A held notebook
//! keeps its ordinary local writer and its original place in the directory.
use super::*;
use std::borrow::Cow;
use std::time::{Instant, SystemTime};
use weft_revisions::relay::window::{
    Action, Check, Item, Proof, Query, Report, State, SCOPE_BATCH,
};

#[derive(Default)]
pub(super) struct Window {
    enabled: Option<bool>,
    checked: Option<Instant>,
    status: BTreeMap<String, Option<State>>,
    // A disputed v2 reservation is not permission to upload, even if a
    // later status-only request omits it. Retry the actual pin binding.
    disputed: BTreeMap<String, (Instant, usize)>,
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

    // A survey from before registration cannot authorize this new writer.
    // Coalesce a batch into the next ordinary survey, retaining every hold.
    pub(super) fn registered(&mut self, scope: &str) {
        if self.enabled == Some(true) && !self.status.contains_key(scope) {
            self.checked = None;
        }
    }

    pub fn tablet_only(&self, scope: &str) -> bool {
        self.may_defer()
            && !self.disputed.contains_key(scope)
            && matches!(self.status.get(scope), Some(Some(State::Tablet)))
    }

    pub fn available(&self, scope: &str) -> bool {
        !self.may_defer()
            || !self.disputed.contains_key(scope) && matches!(self.status.get(scope), Some(None))
    }

    pub fn held(&self, scope: &str) -> bool {
        self.may_defer()
            && (self.disputed.contains_key(scope)
                || !matches!(self.status.get(scope), Some(None | Some(State::Upload))))
    }

    // The failed transaction doesn't identify the pin. Queue its two halves
    // in order for future surveys. A singleton refusal can wait a minute.
    fn defer_pins(&mut self, pins: &[&str], mut at: Instant) {
        if pins.len() == 1 {
            at += Duration::from_secs(60);
        }
        for (i, scope) in pins.iter().enumerate() {
            let half = usize::from(i >= pins.len().div_ceil(2));
            self.disputed.insert((*scope).to_owned(), (at, half));
        }
    }

    // Keep the oldest due group separate from the ordinary survey. An
    // accepted return may still be waiting for a slot. Retrying it beside
    // the refused pin would put it back on hold every other turn.
    fn batches<'a, 'b>(&self, items: &'a [Item<'b>], now: Instant) -> [Cow<'a, [Item<'b>]>; 2] {
        if self.disputed.is_empty() {
            return [Cow::Borrowed(items), Cow::Borrowed(&[])];
        }
        // A busy journal can only offer Seen. The server deliberately
        // skips pin validation for such probes, so wait for its real pin.
        let group = items
            .iter()
            .filter(|item| item.legacy.is_some())
            .filter_map(|item| self.disputed.get(item.scope))
            .min()
            .filter(|(at, _)| *at <= now);
        let mut regular = Vec::new();
        let mut retry = Vec::new();
        for item in items {
            match self.disputed.get(item.scope) {
                None => regular.push(*item),
                Some(g) if item.legacy.is_some() && Some(g) == group => retry.push(*item),
                _ => (),
            }
        }
        [Cow::Owned(regular), Cow::Owned(retry)]
    }

    async fn check_items(
        &mut self,
        relay: &relay::Relay,
        head: &str,
        items: &[Item<'_>],
    ) -> io::Result<Vec<Check>> {
        let mut checks = Vec::new();
        for mut due in self.batches(items, Instant::now()) {
            if due.is_empty() {
                continue;
            }
            let mut report = match relay.window(head, Query::Survey(&due)).await {
                Err(e)
                    if e.kind() == io::ErrorKind::AlreadyExists
                        && due.iter().any(|item| item.legacy.is_some()) =>
                {
                    // The relay rejects the entire transaction for either a stale
                    // directory or an incompatible legacy pin. Validate the same
                    // head again without those pins before isolating anything.
                    let pins: Vec<_> = due
                        .iter()
                        .filter_map(|item| item.legacy.map(|_| item.scope))
                        .collect();
                    due.to_mut().retain(|item| item.legacy.is_none());
                    let query = if due.is_empty() {
                        Query::Status(&[])
                    } else {
                        Query::Survey(&due)
                    };
                    let report = relay.window(head, query).await?;
                    self.defer_pins(&pins, Instant::now());
                    eprintln!("Encrypted legacy reservation pending: pin binding refused");
                    report
                }
                result => result?,
            };
            for item in due.iter() {
                self.disputed.remove(item.scope);
            }
            checks.append(&mut report.checks);
            self.record(due.iter().map(|item| item.scope), report);
        }
        Ok(checks)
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

#[cfg(test)]
mod tests;

#[test]
fn registration_expires_only_an_unknown_scope_without_granting_access() {
    let mut window = Window::default();
    let now = Instant::now();
    window.connected(true);
    window.checked = Some(now);
    window.status.insert("held".into(), Some(State::Tablet));
    window.status.insert("online".into(), None);
    for scope in ["held", "online"] {
        window.registered(scope);
        assert_eq!(window.checked, Some(now));
    }
    window.registered("first");
    window.registered("second");
    assert_eq!(window.checked, None);
    assert!(window.held("held") && window.held("first") && window.held("second"));
    assert!(window.available("online"));
    // A partial reply cannot release other writers or force a second
    // survey for a known hold.
    window.record(
        ["first"],
        Report {
            free: true,
            limit: 0,
            paused: false,
            capacity: false,
            status: vec![],
            checks: vec![],
        },
    );
    window.checked = Some(now);
    window.registered("first");
    assert!(window.available("first") && window.held("second") && window.held("held"));
    assert_eq!(window.checked, Some(now));
    window.connected(false);
    window.checked = Some(now);
    window.registered("third");
    assert_eq!(window.checked, Some(now));
}

pub(super) fn opened(meta: &serde_json::Value) -> u64 {
    meta["lastOpened"]
        .as_str()
        .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|t| t.parse().ok())
        .filter(|t| *t < (1_u64 << 53))
        .unwrap_or(0)
}

fn reading_time(log: &Journal, revision: &str) -> Option<u64> {
    let bytes = log.read(revision, "metadata").ok()??;
    Some(opened(&serde_json::from_slice(&bytes).ok()?))
}

fn pending_visit(log: &Journal, writer: &str, prior: u64) -> Option<u64> {
    if !log.unpublished(writer) {
        return None;
    }
    let id = log.head(writer)?;
    reading_time(log, &id).filter(|&time| time > prior)
}

// A v2 tablet wrote an empty replica marker immediately after the first
// capture. Importing that marker alone is not an edit or a new open.
fn changed_since_capture(log: &Journal) -> bool {
    log.ids()
        .skip(1)
        .any(|id| !log.log().changed(id).is_ok_and(|keys| keys.is_empty()))
}

#[test]
fn an_old_free_reservation_waits_for_real_work_and_keeps_its_pin() -> io::Result<()> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    // cfc14857, synthetic first save followed by fork_writer. There is no
    // further v2 writer in the app. Reopen the actual on-disk format.
    let home = tempfile::tempdir()?;
    let mut pin = String::new();
    for (i, packet) in [
        "AX0oDED/Rd7A8y//dBrhsTWu0ETlAAozhXmMXcWv7qRH+ybaheS9321BUAnIomNfB2N6stjOwqPSTfiShTKi0Dx9ySn2Iqvm7seJs0/lBfMWCxTZvWdvpzrzAOtqb7ZHLsD1TfKz9fXdlZyCvhpVCZHLC6HJ1H5R/iGjKWDejY8I",
        "ATjlmkFtpII36W9Zg9vYqiYN61pR4v0uQ9OnyayNikwyBn7j5RKCNDpm+uzxov5VlAsFOcrtln3a33QTplGn+5PLIKi/J4zLKP/3LPAWL6dUVscmL2A2n4rhxHGAUOlLFNTYZB0EmSO4SVJ72dkdlPLs7eShxKKhT7HRuwUmucm7JPWnEa2yDu/+vxuA7w==",
    ].iter().enumerate() {
        let bytes = STANDARD.decode(packet).unwrap();
        let id = Vault::id(&bytes);
        fs::write(home.path().join(format!("{i:016x}.{id}")), bytes)?;
        if i == 0 {
            pin = id;
        }
    }
    let open = || Journal::open(home.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
    let mut log = open()?;
    assert_eq!(log.ids().len(), 2);
    assert!(!changed_since_capture(&log));
    let anchor = log.commitment(&pin).unwrap();
    assert!(anchor != pin);
    assert!(log.initial() == Some(anchor));
    assert!(log.log().legacy_pin(anchor) == Some(pin.as_str()));
    log.capture(
        &"02".repeat(16),
        [Ok(("title".into(), b"updated".to_vec()))],
        || Ok(()),
    )?;
    drop(log);
    let reopened = open()?;
    assert!(changed_since_capture(&reopened));
    assert_eq!(reopened.ids().len(), 3);
    Ok(())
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
    log.attach(&writer, Provenance::Editor, None)?;
    save(&mut log, &writer, 2)?;
    assert_eq!(pending_visit(&log, &writer, 1), Some(2));
    assert_eq!(pending_visit(&log, &writer, 2), None);
    assert_eq!(pending_visit(&log, &"03".repeat(16), 1), None);
    log.confirm(&log.inventory())?;
    assert_eq!(pending_visit(&log, &writer, 1), None);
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
            // A failed local commit can invalidate a candidate after
            // discovery. Keep its reservation until the journal reopens.
            let Ok(Some((first, _))) = pending.initial(&log) else {
                waiting.insert(scope.clone());
                continue;
            };
            let changed = changed_since_capture(&log);
            if !changed && !additions.iter().any(|e| &e.document == doc) {
                continue;
            }
            let legacy = log
                .log()
                .legacy_pin(first)
                .filter(|_| changed)
                .map(str::to_owned);
            rows.push((scope.clone(), first.to_owned(), time, changed, legacy));
        }
        for batch in rows.chunks(48) {
            if self.relay.window_enabled() {
                let items = batch
                    .iter()
                    .map(|(scope, anchor, time, changed, legacy)| Item {
                        scope,
                        anchor,
                        legacy: legacy.as_deref(),
                        opened: *time,
                        action: if *changed {
                            Action::Resume
                        } else {
                            Action::Defer
                        },
                    })
                    .collect::<Vec<_>>();
                self.window.check_items(&self.relay, head, &items).await?;
            }
            for (scope, _, _, changed, _) in batch {
                if !self.relay.window_enabled() || !self.window.held(scope) {
                    self.local.deferred.remove(scope);
                    self.dirty = true;
                    waiting.insert(scope.clone());
                } else if *changed {
                    // A reservation covers only the original capture. Never
                    // index an unpublished change while Resume awaits a slot.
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
        let mut reports = vec![];
        let mut books = BTreeMap::new();
        let mut archived = BTreeSet::new();
        for entry in entries {
            let Some(key) = &entry.book else { continue };
            let seen = Item {
                scope: &key.library,
                anchor: &key.revision,
                legacy: None,
                opened: 0,
                action: Action::Seen,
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
            let h = &*log;
            let Some(tip) = h
                .live_head(&key.library)
                .filter(|_| h.live_contains(&key.library, &key.revision))
            else {
                missing.push(seen);
                continue;
            };
            let Some(anchor) = h.commitment(&key.revision) else {
                missing.push(seen);
                continue;
            };
            if h.is_confirmed(&key.revision) && self.local.deferred.remove(&key.library).is_some() {
                // Another returned copy can independently confirm the
                // original save. Require a fresh survey for its new state.
                if self.window.disputed.remove(&key.library).is_some() {
                    self.window.status.remove(&key.library);
                }
                self.dirty = true;
            }
            let deferred = self.local.deferred.contains_key(&key.library);
            let pending = if deferred {
                h.initial() != Some(anchor) || changed_since_capture(h)
            } else {
                !h.fully_confirmed() || !h.pending_keys().is_empty()
            };
            let known = h.confirmed_head();
            let prior = known.as_ref().unwrap_or(&tip);
            let time = match &book.last_open {
                Some((id, time)) if id == prior => *time,
                _ => {
                    let Some(time) = reading_time(&log, prior) else {
                        continue;
                    };
                    book.last_open = Some((prior.clone(), time));
                    time
                }
            };
            // A quota refusal can prevent a real tablet open from reaching
            // the merged head. Report only a newer editor timestamp, never
            // a stock refresh or the time of an upload attempt.
            let visit = if pending
                && matches!(
                    *signal.refused.lock().unwrap(),
                    Some(relay::StorageLimit::Quota)
                )
                && known.is_some()
                && self.window.available(&key.library)
            {
                let writer = relay::Relay::book_writer(&self.relay.writer, &key.library, false);
                pending_visit(&log, &writer, time)
            } else {
                None
            };
            let action = if visit.is_some() {
                Action::Open
            } else if pending {
                Action::Resume
            } else if h.is_confirmed(&tip) && time != 0 {
                // An unresolved stock projection can be a failed read or
                // install. It still blocks proof, but cannot request a return.
                Action::Open
            } else {
                Action::Seen
            };
            books.insert(key.library.as_str(), entry);
            let legacy = h.log().legacy_pin(anchor).filter(|_| deferred);
            reports.push((
                Item {
                    action,
                    opened: visit.unwrap_or(time),
                    ..seen
                },
                anchor.to_owned(),
                legacy.map(str::to_owned),
            ));
        }
        let mut survey = Vec::new();
        let mut deferred = Vec::new();
        for (report, anchor, legacy) in &reports {
            // The directory can still contain an old pin after migration.
            // The relay recognizes only the matching save commitment.
            let mut item = Item {
                anchor,
                legacy: legacy.as_deref(),
                ..*report
            };
            if legacy.is_some() {
                item.action = Action::Resume;
                if report.action == Action::Seen {
                    deferred.push(item);
                    continue;
                }
            }
            survey.push(item);
        }
        // A cold reservation must stay on the tablet until requested. If
        // the account has requested a return or upgraded, bind its old pin
        // before granting the first upload, including after a lost reply.
        for batch in deferred.chunks(SCOPE_BATCH) {
            let scopes: Vec<_> = batch.iter().map(|i| i.scope.to_owned()).collect();
            let reply = self.relay.window(head, Query::Status(&scopes)).await?;
            let free = reply.free;
            self.window.record(scopes.iter().map(String::as_str), reply);
            survey.extend(batch.iter().copied().filter(|i| {
                !free
                    || matches!(
                        self.window.status.get(i.scope),
                        Some(Some(State::Requested | State::Returning | State::Upload))
                    )
            }));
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
            let checks = self.window.check_items(&self.relay, head, items).await?;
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
        let path = self.path.join(&key.library);
        let prior = if ready {
            // A completed transfer is explicit new input.
            None
        } else {
            FailedOpen::prior(self.failed_open.get(doc), Some(key), &path)?
        };
        self.failed_open.remove(doc);
        let (mut log, remote) = tokio::task::block_in_place(|| {
            enrollment.journal(&self.path, Home::Library(&self.home), Some(sync))
        })
        .inspect_err(|error| {
            if let Some(failed) = FailedOpen::new(Some(key), &path, error, prior) {
                self.failed_open.insert(doc.clone(), failed);
            }
        })?;
        if !ready {
            return Err(self.bootstrap_book(
                entry,
                log,
                remote.ok_or_else(invalid)?,
                &key.revision,
            ));
        }
        verify(self, &mut log)
    }

    fn verified_tip(&self, entry: &Entry, log: &mut Journal) -> io::Result<String> {
        let key = entry.book.as_ref().ok_or_else(invalid)?;
        let h = &*log;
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
        if !log.fully_confirmed() || !log.pending_keys().is_empty() {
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
            if log.head(&writer).is_none() || log.needs_install(&writer) {
                return Err(invalid());
            }
            let root = &store.xochitl_dir;
            let files = settled(store, doc)?;
            let mut expected = native_keys(&log, &tip, log.keys(&tip))?;
            if !expected.remove("document")
                || files.keys().any(|key| !expected.remove(key.as_str()))
            {
                return Err(invalid());
            }
            // Both the verified journal and the editor must retain the entire
            // asset set. Only the secondary stock copy can omit an unused file.
            for key in expected {
                if !log.local_backup(&tip, key)
                    && (!stock || !unreferenced_photo(&log, &tip, key, &files)?)
                {
                    return Err(invalid());
                }
            }
            for next in changed_files(root, &files, &Files::new()) {
                let (path, bytes) = next?;
                if !log.matches_entry(&tip, &path, &bytes)
                    && !log.matches_local_backup(&tip, &path, &bytes)
                {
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
            if copy != settled(&stock.store, doc)? || !guard.admission.current() {
                return Err(invalid());
            }
        }
        #[cfg(target_os = "linux")]
        let locks = state.store.lock_editor_page(doc)?;
        if settled(&state.store, doc)? != files {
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
pub(super) fn settled(store: &crate::store::Store, doc: &str) -> io::Result<Files> {
    let root = &store.xochitl_dir;
    let files = inventory(store, doc)?;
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
    store.check_local_lock(doc)?;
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
