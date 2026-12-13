//! Folder names and moves share the directory's compare-and-swap. Each
//! native copy needs its own last agreement to distinguish an edit from an echo.
use super::*;

#[derive(Default, serde::Serialize, Deserialize)]
pub(super) struct Enrollment {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    folders: BTreeMap<String, [Option<Seen>; 2]>,
    #[serde(flatten)]
    pub books: BTreeMap<String, discover::Pending>,
}

#[derive(Clone, Deserialize, serde::Serialize, PartialEq)]
struct Seen {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    hidden: bool,
    base: Listing,
    pending: Option<(Until, Listing)>,
}

#[derive(Clone, Deserialize, serde::Serialize, PartialEq)]
enum Until {
    Confirmed(String),
    Replaced(crate::store::Swap),
    Created,
}

impl Enrollment {
    pub(super) fn waiting(&self) -> bool {
        self.folders
            .values()
            .flatten()
            .flatten()
            .any(|m| matches!(m.pending, Some((Until::Confirmed(_), _))))
    }

    pub(super) fn settle(&mut self, journal: &Journal) {
        for mark in self.folders.values_mut().flatten().flatten() {
            if let Some((Until::Confirmed(id), base)) = &mark.pending {
                if journal.history().is_confirmed(id) {
                    mark.base.clone_from(base);
                    mark.hidden = false;
                }
                mark.pending = None;
            }
        }
    }
}

#[derive(Default)]
pub(super) struct Moves {
    parents: BTreeMap<String, String>,
    edits: BTreeMap<String, String>,
    offers: Vec<(String, usize, Listing)>,
}

impl Moves {
    pub(super) fn register(&mut self, entry: &Entry, stock: bool) -> io::Result<()> {
        let value = serde_json::from_str(&entry.metadata)?;
        let base = Listing::read(&value).ok_or_else(invalid)?;
        self.offers
            .push((entry.document.clone(), stock as usize, base));
        Ok(())
    }

    pub(super) fn begin(&mut self, entries: &[Entry]) -> io::Result<()> {
        self.edits.clear();
        self.offers.clear();
        self.parents.clear();
        for entry in entries.iter().filter(|e| e.book.is_none()) {
            let meta: serde_json::Value = serde_json::from_str(&entry.metadata)?;
            if let Some(v) = Listing::read(&meta) {
                self.parents.insert(entry.document.clone(), v.parent);
            }
        }
        Ok(())
    }

    // A parent-first scan may see a child that has moved out, but hasn't
    // published its own move yet. Wait for that move before reversing an edge.
    fn reachable(&self, doc: &str, parent: &str, side: usize, local: &Enrollment) -> Option<bool> {
        let mut node = parent;
        let mut concurrent = false;
        for _ in 0..=self.parents.len() {
            if node.is_empty() {
                return Some(true);
            }
            if node == doc {
                return concurrent.then_some(false);
            }
            let next = self.parents.get(node)?;
            let known = local.folders.get(node).and_then(|s| s[side].as_ref());
            concurrent |=
                !self.edits.contains_key(node) && known.is_some_and(|v| v.base.parent != *next);
            node = next;
        }
        None
    }

    pub(super) fn stage(&mut self, local: &mut Enrollment, id: &str) -> bool {
        let changed = !self.offers.is_empty();
        for (doc, slot, ack) in self.offers.drain(..) {
            let mark = local.folders.entry(doc).or_default()[slot].get_or_insert_with(|| Seen {
                hidden: false,
                base: ack.clone(),
                pending: None,
            });
            mark.pending = Some((Until::Confirmed(id.into()), ack));
        }
        changed
    }

    pub(super) fn apply(&mut self, entries: &mut [Entry]) -> bool {
        let changed = !self.edits.is_empty();
        for e in entries {
            if let Some(value) = self.edits.remove(&e.document) {
                e.metadata = value;
            }
        }
        changed
    }
}

impl Directory {
    pub(super) fn validate_folder(root: &Path, doc: &str) -> io::Result<()> {
        for suffix in ["", ".content", ".pdf", ".epub", ".pagedata"] {
            if !restore::absent(&root.join(format!("{doc}{suffix}")))? {
                return Err(invalid());
            }
        }
        Ok(())
    }

    fn remember(&mut self, doc: &str, side: usize, mark: Seen) -> io::Result<()> {
        let prior = self.local.folders.entry(doc.into()).or_default()[side].replace(mark);
        self.dirty = true;
        self.persist_enrollment().inspect_err(|_| {
            self.local.folders.get_mut(doc).unwrap()[side] = prior;
        })
    }

    // A swap leaves the previous file at the staging name. This still proves
    // which revision reached the editor after a crash and a later rename.
    fn finish_folder(
        &mut self,
        store: &crate::store::Store,
        doc: &str,
        side: usize,
    ) -> io::Result<bool> {
        let Some(Seen {
            hidden,
            base,
            pending: Some((Until::Replaced(swap), next)),
        }) = self
            .local
            .folders
            .get(doc)
            .and_then(|copies| copies[side].clone())
        else {
            return Ok(false);
        };
        let installed = store.swap_installed(&swap).ok_or_else(invalid)?;
        self.remember(
            doc,
            side,
            Seen {
                hidden: hidden && !installed,
                base: if installed { next } else { base },
                pending: None,
            },
        )?;
        store.remove_swap(&swap);
        Ok(installed)
    }

    // Stock may remove a whole subtree between scans. A missing child keeps
    // its last parent as evidence for a later move out of Trash.
    #[cfg(any(test, target_os = "linux"))]
    pub(super) fn archive_folders(
        &mut self,
        store: &crate::store::Store,
        inactive: &BTreeSet<String>,
        missing: impl Fn(&str) -> bool,
    ) -> io::Result<()> {
        if inactive.is_empty() {
            return Ok(());
        }
        for doc in inactive {
            self.finish_folder(store, doc, 1)?;
        }
        let mut children: BTreeMap<_, Vec<_>> = BTreeMap::new();
        for (doc, copies) in &mut self.local.folders {
            let Some(mark) = &mut copies[1] else { continue };
            if inactive.contains(doc) {
                self.dirty |= !mark.hidden;
                mark.hidden = true;
            } else if missing(doc) {
                children
                    .entry(&mark.base.parent)
                    .or_default()
                    .push((doc, &mut mark.hidden));
            }
        }
        let mut stack: Vec<_> = inactive.iter().collect();
        while let Some(parent) = stack.pop() {
            for (doc, hidden) in children.remove(parent).unwrap_or_default() {
                self.dirty |= !*hidden;
                *hidden = true;
                stack.push(doc);
            }
        }
        Ok(())
    }

    pub(super) fn folder(
        &mut self,
        entry: &Entry,
        state: &AppState,
        current: &(dyn Fn() -> bool + Sync),
        deliver: bool,
    ) -> io::Result<bool> {
        let doc = &entry.document;
        let store = &state.store;
        let stock = store.stock_owns_index;
        let path = store.xochitl_dir.join(format!("{doc}.metadata"));
        let validate = || {
            if !current() {
                return Err(invalid());
            }
            Self::validate_folder(&store.xochitl_dir, doc)
        };
        let published: serde_json::Value = serde_json::from_str(&entry.metadata)?;
        let live = Listing::read(&published).ok_or_else(invalid)?;
        validate()?;
        let side = stock as usize;
        let installed = self.finish_folder(store, doc, side)?;
        let known = self
            .local
            .folders
            .get(doc)
            .and_then(|copies| copies[side].as_ref());
        let mark = Seen {
            hidden: false,
            base: live.clone(),
            pending: None,
        };
        if restore::absent(&path)? {
            if !deliver || known.is_some_and(|m| !matches!(m.pending, Some((Until::Created, _)))) {
                return Ok(installed);
            }
            self.remember(
                doc,
                side,
                Seen {
                    hidden: false,
                    base: live.clone(),
                    pending: Some((Until::Created, live.clone())),
                },
            )?;
            store.publish_document_metadata(
                doc,
                &live.parent,
                entry.metadata.as_bytes(),
                0o666,
                validate,
            )?;
            self.remember(doc, side, mark)?;
            return Ok(true);
        }
        let bytes = discover::read(&path)?;
        let meta: serde_json::Value = serde_json::from_slice(&bytes)?;
        let local = Listing::read(&meta).ok_or_else(invalid)?;
        if meta["type"] != "CollectionType" || !store.can_apply_parent(doc, &local.parent) {
            return Err(invalid());
        }
        if local != live {
            let writer = relay::Relay::book_writer(&self.relay.writer, &self.library, stock);
            let (branch, mut log) = self
                .local_history("folder", &writer, doc, true)?
                .ok_or_else(invalid)?;
            log.capture(&branch, [Ok(("metadata".into(), bytes.clone()))], || {
                validate()?;
                if discover::read(&path)? != bytes {
                    return Err(invalid());
                }
                Ok(())
            })?;
            if self.moves.edits.contains_key(doc)
                || !deliver
                || known.is_some_and(|m| matches!(m.pending, Some((Until::Confirmed(_), _))))
            {
                return Ok(installed);
            }
            let mut first;
            let base = match known {
                Some(mark)
                    if stock
                        && local.parent != mark.base.parent
                        && store.parent_trashed(doc, &mark.base.parent) == Some(true) =>
                {
                    // An independent move may also carry a new rename. Only suppress
                    // the prior metadata when it matches apart from the move itself.
                    let mut previous = meta.clone();
                    previous["parent"] = mark.base.parent.clone().into();
                    first = mark.base.clone();
                    for id in log.ids() {
                        let Some(data) = log.read(id, "metadata")? else {
                            continue;
                        };
                        if serde_json::from_slice::<serde_json::Value>(&data)? == previous {
                            first = local.clone();
                            first.parent.clone_from(&mark.base.parent);
                            break;
                        }
                    }
                    &first
                }
                Some(mark) if mark.hidden => &local,
                Some(mark) => &mark.base,
                None => &local,
            };
            let mut proposal = local.rebase(base, &live);
            match self
                .moves
                .reachable(doc, &proposal.parent, side, &self.local)
            {
                Some(true) => (),
                Some(false) => proposal.parent.clone_from(&live.parent),
                None => return Ok(installed),
            }
            if proposal != live {
                let value = proposal
                    .apply(published, crate::store::now_ms())
                    .ok_or_else(invalid)?;
                self.moves
                    .parents
                    .insert(doc.clone(), proposal.parent.clone());
                self.moves.edits.insert(doc.clone(), value);
                // Only fields this file contributed can become its
                // acknowledged base. Other fields still need delivery.
                self.moves
                    .offers
                    .push((doc.clone(), side, proposal.rebase(&live, base)));
                return Ok(installed);
            }
            let value = live
                .apply(meta, crate::store::now_ms())
                .ok_or_else(invalid)?;
            #[cfg(target_os = "linux")]
            let locks = store.lock_editor_page(doc)?;
            let swap = store.stage_swap(&bytes, value.as_bytes())?;
            self.remember(
                doc,
                side,
                Seen {
                    hidden: known.is_some_and(|m| m.hidden),
                    base: base.clone(),
                    pending: Some((Until::Replaced(swap.clone()), live.clone())),
                },
            )?;
            validate()?;
            #[cfg(target_os = "linux")]
            if let Some(lock) = &locks {
                lock.verify()?;
            }
            if !store.can_apply_parent(doc, &live.parent) || discover::read(&path)? != bytes {
                return Err(invalid());
            }
            store.exchange(&swap, path.file_name().ok_or_else(invalid)?)?;
            return self.finish_folder(store, doc, side);
        }
        if known.is_some_and(|m| matches!(m.pending, Some((Until::Confirmed(_), _)))) {
            return Ok(installed);
        }
        if known != Some(&mark) {
            self.local.folders.entry(doc.clone()).or_default()[side] = Some(mark);
            self.dirty = true;
        }
        Ok(installed)
    }

    pub(super) fn local_history(
        &self,
        kind: &str,
        writer: &str,
        doc: &str,
        changed: bool,
    ) -> io::Result<Option<(String, Journal)>> {
        let path = self.path.join(format!("{kind}-{doc}"));
        let parent = Home::Library(&self.home).prepare(&path)?;
        let (branch, vault) = self.journal.lock().unwrap().local_copy(writer, doc)?;
        let slot = path.join(&branch);
        let existing = !restore::absent(&slot)?;
        Home::Library(&parent).prepare(&slot)?;
        if existing && !changed {
            return Ok(None);
        }
        Ok(Some((branch, Journal::open(&slot, vault)?)))
    }
}
