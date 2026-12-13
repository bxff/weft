//! Only the editor's directory feed negotiates availability. A held notebook
//! keeps its ordinary local writer and its original place in the directory.
use super::*;
use std::time::{Instant, SystemTime};
use weft_revisions::relay::window::{Action, Check, Item, Proof, Query, Report, State};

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

    pub fn available(&self, scope: &str) -> bool {
        !self.may_defer() || matches!(self.status.get(scope), Some(None))
    }

    pub fn held(&self, scope: &str) -> bool {
        self.may_defer() && !matches!(self.status.get(scope), Some(None | Some(State::Upload)))
    }

    // The server also includes siblings. A partial survey can clear a hold
    // only for an item we actually asked about.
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
                signal.pause(
                    self.held(scope) && (!unpublished || local.deferred.contains_key(scope)),
                );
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
            let Some((_, first)) = log
                .ids()
                .filter_map(|id| log.route(id))
                .find(|(b, _)| *b != scope)
            else {
                continue;
            };
            let h = log.history();
            if !h.live_contains(scope, first) {
                return Err(invalid());
            }
            // A rename, another save or a late photo can arrive before the
            // directory reply. Resume the same writer, even if the first
            // listing no longer matches the files on disk.
            let changed = pending.incomplete.is_some()
                || !h.replica_tips().map_err(io::Error::other)?.is_empty();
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
            for (scope, ..) in batch {
                if !self.relay.window_enabled()
                    || !matches!(self.window.status.get(scope), Some(Some(_)))
                {
                    self.local.deferred.remove(scope);
                    self.dirty = true;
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
        state: &AppState,
        registry: &Registry,
        additions: &mut Vec<Entry>,
        listed: bool,
    ) -> io::Result<()> {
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
            self.survey(head, entries, state, registry, listed).await?;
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
        listed: bool,
    ) -> io::Result<()> {
        let mut missing = vec![];
        let mut survey = vec![];
        let mut books = BTreeMap::new();
        for entry in entries {
            if self.hidden.contains(&entry.document) {
                continue;
            }
            let Some(key) = &entry.book else { continue };
            let seen = Item {
                scope: &key.library,
                anchor: &key.revision,
                opened: 0,
                action: Action::Seen,
                parts: &[],
            };
            let Some(Some(book)) = self.opened.get_mut(&entry.document) else {
                missing.push(seen);
                continue;
            };
            let recording =
                registry
                    .lock()
                    .unwrap()
                    .get(&entry.document)
                    .is_some_and(|(scope, s)| {
                        *scope == key.library
                            && s.recording.load(std::sync::atomic::Ordering::Acquire)
                    });
            let Some(log) = book.journal.try_lock().ok().filter(|_| recording) else {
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
                    let Ok(Some(bytes)) = log.read(&tip, "metadata") else {
                        continue;
                    };
                    let Ok(meta) = serde_json::from_slice(&bytes) else {
                        continue;
                    };
                    let time = opened(&meta);
                    book.last_open = Some((tip.clone(), time));
                    time
                }
            };
            let action = if book.stock_pending || !unmerged.is_empty() {
                Action::Resume
            } else if h.is_confirmed(&tip) && time != 0 {
                Action::Open
            } else {
                Action::Seen
            };
            books.insert(key.library.as_str(), entry);
            survey.push(Item {
                action,
                opened: time,
                ..seen
            });
        }
        if !missing.is_empty() {
            let scopes: Vec<_> = missing.iter().map(|i| i.scope.to_owned()).collect();
            let reply = self.relay.window(head, Query::Status(&scopes)).await?;
            let free = reply.free;
            self.window.record(scopes.iter().map(String::as_str), reply);
            // The relay can restore a retired tablet's archive onto an empty
            // replacement. Only a complete local journal can prove the return.
            survey.extend(
                missing
                    .into_iter()
                    .filter(|i| match self.window.status.get(i.scope) {
                        Some(Some(State::Tablet)) => !free,
                        Some(Some(State::Requested | State::Returning)) => true,
                        _ => false,
                    }),
            );
        }
        for items in survey.chunks(512) {
            let mut reply = self.relay.window(head, Query::Survey(items)).await?;
            let checks = std::mem::take(&mut reply.checks);
            self.window
                .record(items.iter().map(|item| item.scope), reply);
            if !listed {
                continue;
            }
            for check in checks {
                let scope = check.0.clone();
                let Some(&entry) = books.get(scope.as_str()) else {
                    continue;
                };
                let book = self.opened[&entry.document].as_ref().unwrap();
                let Ok(slot) = relay::SCANS.try_acquire() else {
                    break;
                };
                let proof =
                    tokio::task::block_in_place(|| self.prove(entry, book, state, registry, check));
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
            || book.stock_pending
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
        let h = log.history();
        let tip = h.live_head(&key.library).ok_or_else(invalid)?;
        if !h.live_range(
            &key.library,
            &key.revision,
            entry.indexed.as_ref().unwrap_or(&key.revision),
        ) || !h.replica_tips().map_err(io::Error::other)?.is_empty()
        {
            return Err(invalid());
        }
        let meta: serde_json::Value =
            serde_json::from_slice(&log.read(&tip, "metadata")?.ok_or_else(invalid)?)?;
        let parent = weft_revisions::catalogue::document_parent(&meta).ok_or_else(invalid)?;
        if Listing::read(&meta) != Listing::read(&serde_json::from_str(&entry.metadata)?)
            || !state.store.can_apply_parent(doc, parent)
        {
            return Err(invalid());
        }
        verify_member(&log, &tip, doc, Some(&key.kind))?;
        let proof = check.prove(&log)?;
        discover::check_pages(&mut log, &tip)?;
        let verify = |store: &crate::store::Store, stock: bool| -> io::Result<Files> {
            let writer = relay::Relay::book_writer(&self.relay.writer, &key.library, stock);
            if log.history().head(&writer).is_none()
                || log.history().adoption_target(&writer).is_some()
            {
                return Err(invalid());
            }
            let root = &store.xochitl_dir;
            let files = settled(root, doc)?;
            if native_keys(&log, &tip, log.keys(&tip))?
                != files
                    .keys()
                    .map(String::as_str)
                    .chain(["document"])
                    .collect()
            {
                return Err(invalid());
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
fn settled(root: &Path, doc: &str) -> io::Result<Files> {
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
