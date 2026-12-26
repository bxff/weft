//! Folder names and moves share the directory's compare-and-swap. Each
//! native copy needs its own last agreement to distinguish an edit from an echo.
use super::*;

#[derive(Default, serde::Serialize, Deserialize)]
pub(super) struct Enrollment {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    folders: BTreeMap<String, [Option<Seen>; 2]>,
    // Originating tablet only, until the first complete save is confirmed.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub deferred: BTreeMap<String, u64>,
    #[serde(flatten)]
    pub books: BTreeMap<String, discover::Pending>,
}

#[derive(Clone, Deserialize, serde::Serialize, PartialEq)]
struct Seen {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    hidden: bool,
    base: Listing,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    parent_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    replaced: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    offered: Option<String>,
    pending: Option<(Until, Listing)>,
}

#[derive(Clone, Deserialize, serde::Serialize, PartialEq)]
enum Until {
    Confirmed(String),
    Replaced {
        #[serde(flatten)]
        swap: crate::store::Swap,
        #[serde(default)]
        head: Option<String>,
        #[serde(default)]
        captured: Option<String>,
    },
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
                let offered = mark.offered.take();
                if journal.is_confirmed(id) {
                    if mark.base.parent != base.parent || mark.parent_at.is_none() {
                        mark.parent_at = Some(id.clone());
                    }
                    if let Some(id) = offered {
                        mark.replaced = Some(id);
                    }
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
    offers: Vec<(String, usize, Listing, Option<String>)>,
}

impl Moves {
    pub(super) fn register(&mut self, entry: &Entry, stock: Option<String>) -> io::Result<()> {
        let value = serde_json::from_str(&entry.metadata)?;
        let base = Listing::read(&value).ok_or_else(invalid)?;
        self.offers.push((
            entry.document.clone(),
            usize::from(stock.is_some()),
            base,
            stock,
        ));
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

    pub(super) fn stage(&mut self, local: &mut Enrollment, id: &str) -> bool {
        let changed = !self.offers.is_empty();
        for (doc, slot, ack, offered) in self.offers.drain(..) {
            let mark = local.folders.entry(doc).or_default()[slot].get_or_insert_with(|| Seen {
                hidden: false,
                base: ack.clone(),
                parent_at: None,
                replaced: None,
                offered: None,
                pending: None,
            });
            mark.pending = Some((Until::Confirmed(id.into()), ack));
            mark.offered = offered;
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
    // Both installation and registration establish the first agreed file.
    // Keep the exact bytes before the next stock pass can replace them.
    pub(super) fn stock_folder_base(&self, entry: &Entry) -> io::Result<String> {
        let writer = relay::Relay::book_writer(&self.relay.writer, &self.library, true);
        let (branch, mut log) = self
            .local_history("folder", &writer, &entry.document, true)?
            .ok_or_else(invalid)?;
        log.capture(
            &branch,
            [Ok(("installed".into(), entry.metadata.as_bytes().to_vec()))],
            || Ok(()),
        )?;
        log.ids().last().cloned().ok_or_else(invalid)
    }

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
            parent_at,
            replaced,
            offered: _,
            pending:
                Some((
                    Until::Replaced {
                        swap,
                        head,
                        captured,
                    },
                    next,
                )),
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
                parent_at: if installed {
                    head.or(parent_at)
                } else {
                    parent_at
                },
                offered: None,
                replaced: if installed {
                    captured.or(replaced)
                } else {
                    replaced
                },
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
        sibling: Option<&(PathBuf, FileStamp)>,
        mut proof: Option<&mut Files>,
    ) -> io::Result<bool> {
        let doc = &entry.document;
        let store = &state.store;
        let stock = store.stock_owns_index;
        let path = store.xochitl_dir.join(format!("{doc}.metadata"));
        let validate = || {
            if !current() {
                return Err(invalid());
            }
            store.check_local_lock(doc)?;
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
        let head = self.journal.lock().unwrap().head(&self.library);
        let mut mark = Seen {
            parent_at: head.clone(),
            replaced: known.and_then(|m| m.replaced.clone()),
            offered: None,
            hidden: false,
            base: live.clone(),
            pending: None,
        };
        if restore::absent(&path)? {
            if !deliver
                || known.is_some_and(|m| !matches!(m.pending, Some((Until::Created, _))))
                || !restore::destination_ready(store, doc, &live.parent)?
            {
                return Ok(installed);
            }
            if stock {
                mark.replaced = Some(self.stock_folder_base(entry)?);
            }
            self.remember(
                doc,
                side,
                Seen {
                    pending: Some((Until::Created, live.clone())),
                    ..mark.clone()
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
            if let Some(files) = proof {
                record_file(files, "metadata", &path, entry.metadata.as_bytes())?;
            }
            return Ok(true);
        }
        let bytes = discover::read(&path)?;
        if let Some(files) = proof.as_deref_mut() {
            record_file(files, "metadata", &path, &bytes)?;
        }
        let meta: serde_json::Value = serde_json::from_slice(&bytes)?;
        let local = Listing::read(&meta).ok_or_else(invalid)?;
        use crate::store::Ancestor;
        let mut cyclic = match store.ancestor(doc, &local.parent) {
            Some(Ancestor::Live) => false,
            Some(Ancestor::Cycle) => true,
            _ => return Err(invalid()),
        };
        if meta["type"] != "CollectionType" {
            return Err(invalid());
        }
        // The first matching stock file may later return as a stale sibling.
        let agreement = stock && known.is_none_or(|m| m.replaced.is_none() || m.base != local);
        if local != live || sibling.is_some() || agreement {
            let remote = sibling.map(|(p, s)| read_stamped(p, s)).transpose()?;
            let verify = || {
                validate()?;
                if discover::read(&path)? != bytes
                    || sibling.map(|(p, s)| read_stamped(p, s)).transpose()? != remote
                {
                    return Err(invalid());
                }
                Ok(())
            };
            let writer = relay::Relay::book_writer(&self.relay.writer, &self.library, stock);
            let (branch, mut log) = self
                .local_history("folder", &writer, doc, true)?
                .ok_or_else(invalid)?;
            let raw = archive_key("metadata");
            let files = std::iter::once(Ok((raw.clone(), bytes.clone()))).chain(
                remote
                    .iter()
                    .map(|data| Ok(("remote/metadata".into(), data.clone()))),
            );
            log.capture(&branch, files, verify)?;
            let incoming = if let Some(data) = &remote {
                let v: serde_json::Value = serde_json::from_slice(data)?;
                if v["type"] != "CollectionType" {
                    return Err(invalid());
                }
                let listing = Listing::read(&v).ok_or_else(invalid)?;
                Some((listing, data))
            } else {
                None
            };
            if self.moves.edits.contains_key(doc)
                || !deliver
                || known.is_some_and(|m| matches!(m.pending, Some((Until::Confirmed(_), _))))
            {
                return Ok(installed);
            }
            let old = |id: &str, data: &[u8]| {
                log.saw(id, &raw, data)
                    || log.saw(id, "metadata", data)
                    || stock
                        && (log.saw(id, "remote/metadata", data) || log.saw(id, "installed", data))
            };
            let mut first;
            let base = match known {
                // Only the prefix covered by a completed agreement is superseded.
                // An interrupted offer still needs to be retried.
                Some(mark) if mark.replaced.as_ref().is_some_and(|id| old(id, &bytes)) => &local,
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
                        let Some(data) = log.read(id, &raw)?.or(log.read(id, "metadata")?) else {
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
            let mut primary = local.rebase(base, &live);
            let mut proposal = primary.clone();
            // The primary wins ties. Either file may return in the other role
            // after a stock retry. Only suppress a superseded observation.
            if let Some((other, data)) = incoming {
                // A missing receipt cannot establish that the incoming name
                // was superseded. Use the last agreed listing to rebase it.
                let mark = known.unwrap_or(&mark);
                if !mark.hidden && mark.replaced.as_ref().is_none_or(|id| !old(id, data)) {
                    let mut next = other.rebase(&mark.base, &proposal);
                    if next.parent != proposal.parent {
                        match store.ancestor(doc, &next.parent) {
                            Some(Ancestor::Cycle) => cyclic = true,
                            Some(Ancestor::Live) => cyclic = false,
                            Some(Ancestor::Trash | Ancestor::Excluded) => {
                                next.parent.clone_from(&proposal.parent)
                            }
                            Some(Ancestor::Missing) | None => return Ok(installed),
                        }
                    }
                    proposal = next;
                }
            }
            if proposal.parent != live.parent
                && (cyclic && !stock || self.parent_moved(doc, &live.parent, known)?)
            {
                proposal.parent.clone_from(&live.parent);
            }
            let cycle = (cyclic && stock).then_some(store.xochitl_dir.as_path());
            match self.reachable(doc, &proposal.parent, side, cycle)? {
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
                let captured = if stock {
                    log.ids().last().cloned()
                } else {
                    None
                };
                if primary.parent != proposal.parent {
                    primary.parent.clone_from(&live.parent);
                }
                self.moves
                    .offers
                    .push((doc.clone(), side, primary.rebase(&live, base), captured));
                return Ok(installed);
            }
            if local == live {
                let mut mark = mark;
                mark.replaced = log.ids().last().cloned();
                if let Some((p, stamp)) = sibling {
                    self.remember(doc, side, mark)?;
                    remove_sibling(p, stamp, verify)?;
                    if let Some(files) = proof {
                        files.remove("remote/metadata");
                    }
                    return Ok(true);
                }
                self.local.folders.entry(doc.clone()).or_default()[side] = Some(mark);
                self.dirty = true;
                return Ok(installed);
            }
            // The primary and any sibling are safe in the folder journal.
            // Wait for stock to fetch the parent before staging a swap.
            if !restore::destination_ready(store, doc, &live.parent)? {
                return Ok(installed);
            }
            let value = live
                .apply(meta, crate::store::now_ms())
                .ok_or_else(invalid)?;
            #[cfg(target_os = "linux")]
            let locks = store.lock_editor_page(doc)?;
            if stock {
                // The installed file carries native-only fields absent from the directory.
                log.capture(
                    &branch,
                    [Ok(("installed".into(), value.as_bytes().to_vec()))],
                    verify,
                )?;
            }
            let swap = store.stage_swap(&bytes, value.as_bytes())?;
            let mut prior = known.cloned().unwrap_or(Seen {
                base: local,
                ..mark
            });
            prior.pending = Some((
                Until::Replaced {
                    swap: swap.clone(),
                    head,
                    captured: log.ids().last().cloned(),
                },
                live.clone(),
            ));
            self.remember(doc, side, prior)?;
            #[cfg(target_os = "linux")]
            if let Some(lock) = &locks {
                lock.verify()?;
            }
            if !store.can_apply_parent(doc, &live.parent) {
                return Err(invalid());
            }
            verify()?;
            store.exchange(&swap, path.file_name().ok_or_else(invalid)?)?;
            let installed = self.finish_folder(store, doc, side)?;
            if let Some(files) = proof {
                record_file(files, "metadata", &path, value.as_bytes())?;
            }
            return Ok(installed);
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

    // Reversing two edges can take two directory writes. Defer the parent
    // until the child moves out, unless that move already lost on the relay.
    fn reachable(
        &self,
        doc: &str,
        parent: &str,
        side: usize,
        stock_cycle: Option<&Path>,
    ) -> io::Result<Option<bool>> {
        let agreement = |child: &str| self.local.folders.get(child).and_then(|s| s[side].as_ref());
        let mut node = parent;
        let mut path: Vec<(&str, &str)> = Vec::new();
        while path.len() <= self.moves.parents.len() {
            if node.is_empty() {
                // A confirmed move out may still await projection to the primary.
                if stock_cycle.is_some()
                    && path.iter().any(|&(child, next)| {
                        agreement(child).is_some_and(|v| v.base.parent != next)
                    })
                {
                    return Ok(None);
                }
                return Ok(Some(stock_cycle.is_none()));
            }
            if node == doc {
                let mut waiting = stock_cycle.is_none();
                for (child, next) in path {
                    waiting |= self.moves.edits.contains_key(child);
                    if let Some(root) = stock_cycle {
                        waiting |=
                            !restore::absent(&root.join(format!("{child}.metadata.remote")))?;
                    }
                    let known = agreement(child);
                    if !self.moves.edits.contains_key(child)
                        && (known.is_none_or(|v| v.base.parent != next)
                            || self.parent_moved(child, next, known)?)
                    {
                        return Ok(Some(false));
                    }
                }
                return Ok(if waiting { None } else { Some(false) });
            }
            let Some(next) = self.moves.parents.get(node) else {
                return Ok(None);
            };
            path.push((node, next.as_str()));
            node = next;
        }
        Ok(None)
    }

    // A different parent can come and go between scans. Inspect intervening
    // directory edits only when a native move would otherwise be published.
    fn parent_moved(&self, doc: &str, parent: &str, known: Option<&Seen>) -> io::Result<bool> {
        let Some(base) = known.and_then(|m| m.parent_at.as_deref()) else {
            return Ok(false);
        };
        let log = self.journal.lock().unwrap();
        let h = &*log;
        let head = h.head(&self.library).ok_or_else(invalid)?;
        for id in h
            .file_versions(&head, base, "directory")
            .map_err(io::Error::other)?
        {
            if id == head {
                continue;
            }
            let entries = decode(
                &log.read(&id, "directory")?.ok_or_else(invalid)?,
                &self.library,
            )
            .map_err(io::Error::other)?;
            let Some(e) = entries
                .iter()
                .find(|e| e.document == doc && e.book.is_none())
            else {
                return Ok(true);
            };
            if serde_json::from_str::<serde_json::Value>(&e.metadata)?["parent"] != parent {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub(super) fn local_history(
        &self,
        kind: &str,
        writer: &str,
        doc: &str,
        changed: bool,
    ) -> io::Result<Option<(String, Journal)>> {
        private_log(
            &self.home,
            self.path.join(format!("{kind}-{doc}")),
            self.journal.lock().unwrap().local_copy(writer, doc)?,
            changed,
        )
    }
}

// Tie the stamp used at handoff to the bytes actually read or installed.
pub(super) fn record_file(
    files: &mut Files,
    key: &str,
    path: &Path,
    bytes: &[u8],
) -> io::Result<()> {
    add(files, key.into(), path.to_owned())?;
    if read_stamped(path, &files[key].1)? != bytes {
        return Err(invalid());
    }
    Ok(())
}

pub(super) fn remove_sibling(
    path: &Path,
    stamp: &FileStamp,
    verify: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    let dir = crate::native_capture::directory(path.parent().ok_or_else(invalid)?)?;
    let name = path.file_name().ok_or_else(invalid)?;
    // The check can re-read the primary and its agreement. Resolve the
    // sidecar by name *after* that work, just before consuming it.
    verify()?;
    let current = regular_file(&dir, name, MAX_PAGE_BYTES)?;
    if FileStamp::from_metadata(&current.metadata()?).as_ref() != Some(stamp) {
        return Err(invalid());
    }
    crate::native_capture::remove_at(&dir, name, 0)?;
    dir.sync_all()
}

#[test]
fn a_replacement_sidecar_is_never_unlinked() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let path = tmp.path().canonicalize()?.join("page.rm.remote");
    let replacement = tmp.path().join("next");
    fs::write(&path, b"old")?;
    let stamp = FileStamp::from_metadata(&path.symlink_metadata()?).unwrap();
    fs::write(&replacement, b"new")?;
    let result = remove_sibling(&path, &stamp, || fs::rename(&replacement, &path));
    assert!(result.is_err());
    assert_eq!(fs::read(&path)?, b"new");
    Ok(())
}
