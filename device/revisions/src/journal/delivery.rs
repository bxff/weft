//! A physical install is a private, resumable receipt. It never creates
//! another logical save, even if replay derives different native bytes.
use super::*;
use crate::{catalogue, ink};
use capture::{observation, page};

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Delivery {
    pub committed: bool,
    pub parent: String,
    pub source: String,
    pub keys: Vec<String>,
    pub(super) writer: String,
    pub(super) previous: View,
    pub(super) selection: Selection,
    pub(super) held: BTreeSet<String>,
}

/// Current native and inline files already live in the journal. External
/// objects and historical file spellings are materialized one at a time.
pub enum DeliveryFile {
    Resident(log::FileView),
    Materialized(Vec<u8>),
}

impl DeliveryFile {
    pub fn bytes(&self) -> &[u8] {
        match self {
            Self::Resident(view) => view.bytes(),
            Self::Materialized(data) => data,
        }
    }
}

// Store only the digest of the exact exported bytes, never a normalized
// scene hash. Checking the next selection immediately precedes installation,
// so keep the most recent two checks (the old and the new page).
pub(super) struct CheckedInk {
    pub(super) tag: String,
    pub(super) page: String,
    digest: [u8; 32],
}

#[cfg(test)]
thread_local! {
    static TARGET_DIGEST_HASHES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// The actual .rm installed before an upgrade, bound to one pending delivery.
/// Keep its spelling local so the next capture sends only the new strokes.
pub struct OriginalInk {
    delivery: Delivery,
    key: String,
    bytes: Vec<u8>,
    prior_hash: Option<String>,
    earlier: BTreeSet<String>,
    verified_at: String,
    original: Original,
}

// A rewritten pen save proves the current receipt. It needs a fresh
// observation, but no replacement for the authenticated before-image.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Original {
    Legacy,
    PriorFormat,
    Installed,
}

impl OriginalInk {
    /// Index proofs are local to one page, even in a grouped install.
    pub fn key(&self) -> &str {
        &self.key
    }

    /// The native index may lag the page by more than one interrupted save.
    pub fn index_hashes(&self) -> Vec<String> {
        let mut hashes = self.earlier.clone();
        hashes.extend(self.predecessor_hashes());
        hashes.into_iter().collect()
    }

    /// A first annotation has just the verified installation, no earlier file.
    pub fn predecessor_hashes(&self) -> Vec<String> {
        self.prior_hash
            .iter()
            .cloned()
            .chain(std::iter::once(hex::encode(Sha256::digest(&self.bytes))))
            .collect()
    }
}

// Older receipts could acknowledge a complete selection while retaining
// its old catalogue or paper because the local marker was pending. An
// initial spelling or a formatting-only observation is not such a hold.
fn held_install(writer: &str, view: &View) -> bool {
    ["content", "pdf", "epub"]
        .iter()
        .any(|key| view.files.contains_key(*key))
        && view.id == observation(writer, &view.basis.tag)
        && view.files.values().any(|value| match value {
            Value::Missing | Value::At(_) => true,
            Value::Pinned(s) => s.tag != view.basis.tag,
            Value::Legacy(..) | Value::Exact(_) => false,
        })
}

impl Journal {
    // A partial receipt advanced the selection, but kept each blocked
    // page at its old pin (or missing for a first annotation). A reader
    // upgrade can make that selection installable without another save.
    // Only retry complete held page groups. An unrelated physical spelling
    // or a different lifetime cannot be replaced on this evidence.
    pub(super) fn held_pages(&self, writer: &str, view: &View) -> bool {
        if view.files.is_empty() {
            return false;
        }
        let prior = view.id != observation(writer, &view.basis.tag);
        (!prior || view.id == recovery::prior_held(writer, view))
            && view.files.iter().all(|(key, value)| {
                let previous = match value {
                    Value::Missing => &[][..],
                    Value::Pinned(pin) if pin.tag != view.basis.tag => &pin.have,
                    // Capture already checked the pin through this basis.
                    Value::Exact(_) if prior && key.ends_with("/ink") => &view.basis.have,
                    _ => return false,
                };
                let p = page(key);
                if !catalogue::uuid(p) {
                    return false;
                }
                let ink = format!("{p}/ink");
                view.files.contains_key(&ink) && self.log.same_lifetime(&ink, previous)
            })
    }

    pub fn needs_install(&self, writer: &str) -> bool {
        self.state.copies.get(writer).is_some_and(|copy| {
            copy.pending.is_some()
                || copy.view.basis.tag != self.log.tag()
                || (recovery::correcting(writer, &copy.view)
                    || self.held_pages(writer, &copy.view)
                    || held_install(writer, &copy.view)
                        && self.log.local_markers().values().any(|&valid| valid))
                    && copy.stale.is_empty()
                    && !self.unverified_v2.contains_key(writer)
                    && self.unresolved().is_empty()
        })
    }

    pub(super) fn changes(&self, from: &str, to: &str) -> io::Result<BTreeSet<String>> {
        let prior = self
            .log
            .selection(self.selected(from))
            .map_err(io::Error::other)?;
        let all = self
            .log
            .selection(self.selected(to))
            .map_err(io::Error::other)?;
        let delta = log::missing(&all, &prior).map_err(io::Error::other)?;
        let mut keys = BTreeSet::new();
        for (id, row) in &self.rows {
            if log::includes(&delta, &row.writer, row.seq) {
                keys.extend(self.log.changed(id).map_err(io::Error::other)?);
            }
        }
        Ok(keys)
    }

    fn inspect_file<T>(
        &self,
        tip: &str,
        key: &str,
        check: impl FnOnce(Option<&[u8]>) -> T,
    ) -> io::Result<T> {
        // A physical receipt can select different bytes or a missing file.
        if self.view(tip).is_some() {
            return Ok(check(self.read(tip, key)?.as_deref()));
        }
        self.check_root()?;
        self.log
            .inspect_file(tip, key, |id| self.disk.fetch(id), check)
            .map_err(io::Error::other)
    }

    /// Require the same successful read as a delivery that discards the result.
    pub fn check_file(&self, tip: &str, key: &str) -> io::Result<()> {
        self.inspect_file(tip, key, |_| ())
    }

    pub fn check_page(&self, tip: &str, page: &str) -> io::Result<()> {
        let key = format!("{page}/ink");
        let overlay = format!("{page}/overlay");
        let current = tip.is_empty() && self.view(tip).is_none();
        let bound = current && self.log.checked_current_overlay(&overlay);
        // Inspect the actual selection even when it was prepared during
        // commit. This checks the root and leaves physical views independent.
        self.inspect_file(tip, &key, |ink| {
            let bytes = ink.unwrap_or_default();
            if !bound
                && !self.inspect_file(tip, &overlay, |sheet| {
                    sheet.is_none_or(|s| {
                        crate::overlay::reconcile_overlay(bytes, bytes, s).as_deref() == Some(s)
                    })
                })?
            {
                return Err(stale());
            }
            let export = current.then(|| self.log.page_export(&key)).flatten();
            let names;
            let images = match &export {
                Some(page) => &page.images,
                None => {
                    names = ink::images(bytes).ok_or_else(stale)?;
                    &names
                }
            };
            self.check_assets(tip, page, images)?;
            if current && ink.is_some() {
                self.remember_ink(page, || match export {
                    Some(page) => page.digest,
                    None => Sha256::digest(bytes).into(),
                });
            }
            Ok(())
        })?
    }

    fn check_assets(&self, tip: &str, page: &str, images: &[String]) -> io::Result<()> {
        for name in images {
            if !catalogue::valid_asset_filename(name)
                || !self.inspect_file(tip, &format!("{page}/{name}"), |data| {
                    data.is_some_and(|data| catalogue::valid_image(name, data))
                })?
            {
                return Err(stale());
            }
        }
        Ok(())
    }

    fn remember_ink(&self, page: &str, digest: impl FnOnce() -> [u8; 32]) {
        let mut recent = self.checked_ink.borrow_mut();
        let tag = self.log.tag();
        if recent
            .back()
            .is_some_and(|row| row.tag == tag && row.page == page)
        {
            return;
        }
        if recent.len() == 2 {
            recent.pop_front();
        }
        recent.push_back(CheckedInk {
            tag,
            page: page.to_owned(),
            digest: digest(),
        });
    }

    /// Read the exact target bytes and their physical delivery digest.
    /// The checked current logical ink already supplied this hash. Use it
    /// only for a fresh install, never a physical view or historical tip.
    pub fn read_with_digest(
        &self,
        tip: &str,
        key: &str,
        fresh: bool,
    ) -> io::Result<Option<(Vec<u8>, String)>> {
        Ok(self.delivery_file(tip, key, fresh)?.map(|(file, target)| {
            let bytes = match file {
                DeliveryFile::Resident(view) => view.bytes().to_vec(),
                DeliveryFile::Materialized(data) => data,
            };
            (bytes, target.into_digest())
        }))
    }

    pub fn delivery_file(
        &self,
        tip: &str,
        key: &str,
        fresh: bool,
    ) -> io::Result<Option<(DeliveryFile, log::FileTarget)>> {
        self.check_root()?;
        let current = if self.view(tip).is_none() {
            self.log.file_view(tip, key).map_err(io::Error::other)?
        } else {
            None
        };
        let file = match current {
            Some(view) => DeliveryFile::Resident(view),
            None => match self.read(tip, key)? {
                Some(data) => DeliveryFile::Materialized(data),
                None => return Ok(None),
            },
        };
        let checked = key
            .strip_suffix("/ink")
            .filter(|_| fresh && self.view(tip).is_none() && tip == self.log.tag())
            .and_then(|page| {
                self.checked_ink
                    .borrow()
                    .iter()
                    .find(|row| row.tag == tip && row.page == page)
                    .map(|row| row.digest)
            });
        let digest = checked.unwrap_or_else(|| {
            #[cfg(test)]
            TARGET_DIGEST_HASHES.set(TARGET_DIGEST_HASHES.get() + 1);
            Sha256::digest(file.bytes()).into()
        });
        let digest = hex::encode(digest);
        let target = match &file {
            DeliveryFile::Resident(view) if fresh && key.ends_with("/ink") => {
                log::FileTarget::for_export(digest, view)
            }
            _ => log::FileTarget::from_digest(digest),
        };
        Ok(Some((file, target)))
    }

    /// Compare against the exact prior file during installation. The journal
    /// may hold a different physical spelling, a missing page, or a pin from
    /// an earlier install. In all those cases use the normal physical read.
    pub fn prior_ink_digest(&self, parent: &str, key: &str) -> io::Result<Option<String>> {
        self.check_root()?;
        if let (Some(view), Some(page)) = (self.view(parent), key.strip_suffix("/ink")) {
            if !view.files.contains_key(key) {
                if let Some(proof) = self
                    .checked_ink
                    .borrow()
                    .iter()
                    .find(|row| row.tag == view.basis.tag && row.page == page)
                {
                    return Ok(Some(hex::encode(proof.digest)));
                }
            }
        }
        Ok(self
            .read(parent, key)?
            .map(|bytes| hex::encode(Sha256::digest(bytes))))
    }

    // A physical receipt can override the file selected by the log. Only
    // stream that exceptional case. Most notes need just two saved digests.
    pub(super) fn same_pdf(&self, before: &str, after: &str) -> bool {
        let digest = |id| {
            if self.view(id).is_some_and(|v| v.files.contains_key("pdf")) {
                let mut hash = Sha256::new();
                self.visit_file(id, "pdf", |part| {
                    hash.update(part);
                    Ok(())
                })
                .ok()?
                .then(|| hex::encode(hash.finalize()))
            } else {
                self.log.file_hash(self.selected(id), "pdf").ok()?
            }
        };
        digest(before).is_some_and(|hash| digest(after).as_ref() == Some(&hash))
    }

    pub fn installation_pages(
        &self,
        d: &Delivery,
        before: &[u8],
        after: &[u8],
    ) -> Option<catalogue::PageChanges> {
        catalogue::check_catalogue(before, after).or_else(|| {
            // A native author can have a different slot after two independent
            // appends. Only the exact, replayed join can authorize this change.
            if !self.verify_entry(&d.parent, "content", before).ok()?
                || !self.verify_entry(&d.source, "content", after).ok()?
            {
                return None;
            }
            catalogue::installed_appends(before, after).or_else(|| {
                let change = catalogue::installed_pdf_notes(before, after)?;
                self.same_pdf(&d.parent, &d.source).then_some(change)
            })
        })
    }

    pub fn delivery(&self, writer: &str, resume: bool) -> io::Result<Option<Delivery>> {
        self.require_agreement()?;
        let Some(copy) = self.state.copies.get(writer) else {
            return Ok(None);
        };
        if self.unverified_v2.contains_key(writer)
            || copy
                .pending
                .as_ref()
                .is_some_and(|d| !d.committed && d.keys.iter().any(|key| copy.stale.contains(key)))
        {
            // A new delivery must not displace the old physical proof.
            return Ok(None);
        }
        if resume {
            return Ok(copy.pending.clone());
        }
        if copy.pending.is_some() {
            return Err(stale());
        }
        if !self.needs_install(writer) || !self.fully_confirmed() {
            return Ok(None);
        }
        let selection = self.state.receipt.clone().ok_or_else(stale)?;
        let parent = &copy.view.id;
        let source = &selection.tag;
        let mut keys = self.changes(parent, source)?;
        keys.extend(copy.view.files.keys().cloned());
        let mut blocked = self.unresolved();
        let mut held = BTreeSet::new();
        if copy.view.basis.tag == *source && recovery::correcting(writer, &copy.view) {
            // A same-selection correction cannot authorize rewriting an
            // unrelated physical spelling. Recheck each encrypted parent.
            for key in copy.view.files.keys() {
                if self.prior_entry(&copy.view, key)?.is_none() {
                    held.insert(key.clone());
                }
            }
        }
        for (local, valid) in self.log.local_markers() {
            if valid
                && !blocked.contains(local)
                && keys.remove(local)
                && self.log.local_backups().contains_key(local)
            {
                // The two writers can have different signed backups (or
                // none). We don't copy one over the other. Keep the old
                // observation so the next scan doesn't publish it again.
                held.insert(local.to_owned());
            }
        }
        blocked.extend(copy.stale.iter().cloned());
        // A reorder can also change the reading slot derived from the
        // stable page ID. Install both projections in one transaction.
        if keys.contains("content") && !keys.contains("metadata") {
            if blocked.contains("content") || blocked.contains("metadata") {
                keys.insert("metadata".into());
                blocked.insert("metadata".into());
            } else if self.read(parent, "metadata")? != self.read(source, "metadata")? {
                keys.insert("metadata".into());
            }
        }
        let groups = blocked
            .iter()
            .map(|k| page(k))
            .filter(|id| !id.is_empty())
            .collect::<BTreeSet<_>>();
        for key in &keys {
            if blocked.contains(key) || groups.contains(page(key)) {
                held.insert(key.clone());
            }
        }
        // Keep old paper under pending annotations. A changed catalogue
        // cannot expose a new or retired page until the same install carries
        // its complete files. Other existing pages can still arrive.
        if !blocked.is_empty()
            && keys
                .iter()
                .any(|k| matches!(k.as_str(), "pdf" | "epub" | "content"))
        {
            let replaced = keys.contains("pdf") || keys.contains("epub");
            let before = self.read(parent, "content").ok().flatten();
            let after = self.read(source, "content").ok().flatten();
            for key in &keys {
                let p = page(key);
                if matches!(key.as_str(), "content" | "pdf" | "epub" | "pagedata")
                    || catalogue::uuid(p)
                        && (replaced
                            || !before.as_ref().zip(after.as_ref()).is_some_and(|(a, b)| {
                                catalogue::same_background(a, b, std::iter::once(p)).is_ok()
                            }))
                {
                    held.insert(key.clone());
                }
            }
        }
        if held.contains("content") && keys.contains("metadata") {
            held.insert("metadata".into());
        }
        let keys = keys.difference(&held).cloned().collect();
        Ok(Some(Delivery {
            writer: writer.into(),
            committed: false,
            parent: parent.clone(),
            source: source.clone(),
            keys,
            previous: copy.view.clone(),
            selection,
            held,
        }))
    }

    pub fn stage_delivery(&mut self, d: &Delivery) -> io::Result<()> {
        if self.delivery(&d.writer, false)?.as_ref() != Some(d) {
            return Err(stale());
        }
        self.state.copies.get_mut(&d.writer).unwrap().pending = Some(d.clone());
        self.commit()
    }

    fn verify_delivery(&self, d: &Delivery) -> io::Result<()> {
        self.check_root()?;
        let current = self
            .state
            .copies
            .get(&d.writer)
            .and_then(|c| c.pending.as_ref());
        if current != Some(d) {
            return Err(stale());
        }
        Ok(())
    }

    /// Recheck the current log while withdrawing the pending install. The relay
    /// can publish another save during the tablet's asynchronous index checks.
    pub fn cancel_continued_ink(
        &mut self,
        d: &Delivery,
        key: &str,
        after: &[u8],
    ) -> io::Result<()> {
        self.require_agreement()?;
        if self.continued_ink(d, key, after)? {
            return Err(stale());
        }
        self.cancel_delivery(d)
    }

    pub fn cancel_delivery(&mut self, d: &Delivery) -> io::Result<()> {
        self.verify_delivery(d)?;
        if d.committed {
            return Err(stale());
        }
        self.clear_delivery(d)
    }

    fn clear_delivery(&mut self, d: &Delivery) -> io::Result<()> {
        self.state.copies.get_mut(&d.writer).unwrap().pending = None;
        self.commit()
    }

    pub fn finish_delivery(
        &mut self,
        d: &Delivery,
        cleanup: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        self.finish_install(d, None, cleanup)
    }

    /// Consume a verified original only after the tablet's final file checks.
    pub fn finish_install(
        &mut self,
        d: &Delivery,
        original: Option<OriginalInk>,
        cleanup: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        self.finish_installs(d, original.into_iter().collect(), cleanup)
    }

    /// With no displaced files to remove, record the verified view and
    /// retire the resumable intent in the same durable state transition.
    pub fn finish_without_cleanup(&mut self, d: &Delivery) -> io::Result<()> {
        if d.committed {
            return Err(stale());
        }
        self.apply_install(d, Vec::new())?;
        self.clear_delivery(d).inspect_err(|_| {
            // An uncertain journal must reopen. Keep even the advisory
            // head and installation status at the previous boundary.
            let copy = self.state.copies.get_mut(&d.writer).unwrap();
            copy.view = d.previous.clone();
            copy.pending = Some(d.clone());
        })
    }

    /// Record the new view before removing any displaced original. A
    /// restart after this commit resumes cleanup, never the file install.
    pub fn finish_installs(
        &mut self,
        d: &Delivery,
        originals: Vec<OriginalInk>,
        cleanup: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        self.apply_install(d, originals)?;
        if !d.committed {
            self.commit()?;
        }
        cleanup()?;
        self.check_root()?;
        self.clear_delivery(d)
    }

    /// After whole-install filesystem verification, retain just the old
    /// spellings proven independently for this delivery and generation.
    fn apply_install(&mut self, d: &Delivery, originals: Vec<OriginalInk>) -> io::Result<()> {
        self.require_agreement()?;
        self.verify_delivery(d)?;
        if !originals.is_empty() {
            if d.committed || !self.fully_confirmed() {
                return Err(stale());
            }
            let tag = self.log.tag();
            let mut seen = BTreeSet::new();
            for proof in &originals {
                if proof.delivery != *d || tag != proof.verified_at {
                    return Err(stale());
                }
                if !seen.insert(proof.key())
                    || originals.len() > 1 && proof.original != Original::PriorFormat
                {
                    return Err(invalid());
                }
            }
        }
        if !d.committed {
            let mut files = BTreeMap::new();
            let original = originals.first().map(|p| p.original);
            for proof in originals {
                if proof.original == Original::Installed {
                    continue;
                }
                let chunks = self.physical_chunks(&proof.key, &proof.bytes)?;
                files.insert(proof.key, Value::Exact(chunks));
            }
            let keys = self.keys(&d.parent);
            for key in &d.held {
                let value = d.previous.files.get(key).cloned().unwrap_or_else(|| {
                    if keys.contains(key.as_str()) {
                        Value::Pinned(d.previous.basis.clone())
                    } else {
                        Value::Missing
                    }
                });
                files.insert(key.clone(), value);
            }
            let copy = self.state.copies.get_mut(&d.writer).unwrap();
            let id = if original == Some(Original::PriorFormat) {
                recovery::prior_observation(&d.writer, &d.source)
            } else if files.is_empty() {
                d.source.clone()
            } else {
                observation(&d.writer, &d.source)
            };
            if original == Some(Original::Legacy) {
                // A resumed v2 install pins the authenticated save. A v3
                // selection tag is not a durable save ID once this view
                // advances. Preserve the last included writer save instead.
                copy.latest = Some(d.source.clone());
            }
            copy.view = View {
                id,
                basis: d.selection.clone(),
                files,
            };
            copy.pending.as_mut().unwrap().committed = true;
        }
        Ok(())
    }

    /// Check a stale editor index only after every file is already installed.
    /// The sealed local observation and its confirmed signed selection must
    /// independently describe the same page, in the same generation.
    pub fn matches_earlier_index(
        &self,
        d: &Delivery,
        document: &str,
        key: &str,
        digest: &[u8],
        size: u64,
    ) -> bool {
        self.verify_earlier_index(d, document, key, digest, size)
            .is_some()
    }

    fn verify_earlier_index(
        &self,
        d: &Delivery,
        document: &str,
        key: &str,
        digest: &[u8],
        size: u64,
    ) -> Option<()> {
        self.verify_continuation(d, key).ok()?;
        let copy = self.state.copies.get(&d.writer)?;
        let latest = copy.latest.as_deref()?;
        let prior = &d.previous.basis;
        let page = page(key);
        let unrelated = |k: &str| {
            let other = capture::page(k);
            other != page && catalogue::uuid(other)
        };
        if self.install_blocked()
            || !self.fully_confirmed()
            || self.state.receipt.as_ref() != Some(&d.selection)
            || d.source != d.selection.tag
            || copy.provenance != Provenance::Editor
            || copy.view != d.previous
            || copy.view.id != d.parent
            || !matches!(copy.view.files.get(key), Some(Value::Exact(_)))
            || d.parent != observation(&d.writer, latest)
            || self.log.kind(latest) != Some("tablet")
            || !self.included(latest, &d.selection.have)
            || !self.included(&prior.tag, &self.log.selection(latest).ok()?)
            || self.log.selection(&prior.tag).ok()? != prior.have
            || !self.log.same_lifetime(key, &prior.have)
            // A separate held page retains its exact local view. Any
            // uncertainty on this page or the document still blocks it.
            || self.pending_keys().iter().any(|k| !unrelated(k))
            || d.held.iter().any(|k| !unrelated(k)
                && self.log.local_markers().get(k.as_str()) != Some(&true))
        {
            return None;
        }
        let content = self.read(&d.source, "content").ok()??;
        let catalogue = serde_json::from_slice(&content).ok()?;
        if catalogue::document_kind(&catalogue)? != "notebook"
            || !catalogue::document_order(&catalogue)?
                .iter()
                .any(|id| id == page)
        {
            return None;
        }
        for pin in [&d.parent[..], latest, &d.source, &prior.tag] {
            if self.read(pin, "document").ok()?? != document.as_bytes() {
                return None;
            }
            let pinned = self.read(pin, "content").ok()??;
            // The editor can record a new size or scroll position after
            // installing the basis. Require the same structural registers
            // on that earlier catalogue and exact current catalogues.
            if pinned != content
                && (pin != prior.tag
                    || pin == latest
                    || pin == d.parent
                    || !catalogue::same_catalogue(&pinned, &content))
            {
                return None;
            }
        }
        // The physical tablet save may differ from the confirmed rendering it
        // was based on. The index can still identify that exact rendering.
        // Existing installs update only the digest, leaving the editor's old
        // size and load time intact. Never search arbitrary older versions.
        let base = self.log.archived_ink(&prior.tag, key).ok()?;
        if base.matches_delivery_digest(digest) {
            return Some(());
        }
        // Reconstructing a pre-orientation file needs a stronger proof.
        if !self.log.changed(latest).ok()?.iter().any(|k| k == key)
            || !self.log.same_lifetime(key, &[])
            || self
                .file_saves_since(&d.source, "new", key)
                .iter()
                .any(|id| self.log.kind(id) == Some("restore"))
        {
            return None;
        }
        let signed = self.log.archived_ink(&d.source, key).ok()?;
        if signed != base || self.log.archived_ink(latest, key).ok()? != signed {
            return None;
        }
        let overlay = format!("{page}/overlay");
        for pin in [&d.parent[..], latest, &d.source] {
            let shapes = self.read(pin, &overlay).ok()?;
            let drawing = crate::overlay::Overlay::read(shapes.as_deref())?;
            if !drawing.shapes.is_empty() || !drawing.tombstones.is_empty() {
                return None;
            }
        }
        let physical = self.read(&d.parent, key).ok()??;
        signed.earlier_index(&physical, digest, size)
    }

    /// A pen save can race a partially installed page. Determine which
    /// exact physical predecessor it extends before completing or cancelling.
    pub fn continued_ink(&self, d: &Delivery, key: &str, after: &[u8]) -> io::Result<bool> {
        self.verify_continuation(d, key)?;
        let parent = self.read(&d.parent, key)?;
        let installed = self.read(&d.source, key)?.ok_or_else(invalid)?;
        let overlay = format!("{}/overlay", page(key));
        let shapes = self.read(&d.source, &overlay)?;
        if ink::appended_to(parent.as_deref(), &installed, after).is_none() {
            let prior = parent.as_deref().ok_or_else(invalid)?;
            if ink::erased_new(prior, &installed, after).is_none() {
                if shapes.is_some() || self.read(&d.parent, &overlay)?.is_some() {
                    return Err(invalid());
                }
                if ink::extended_parent(prior, &installed, after).is_none() {
                    self.coalesced_parent(d, key, prior, &installed, after)
                        .ok_or_else(invalid)?;
                }
                return Ok(false);
            }
        }
        if let Some(shapes) = shapes {
            crate::overlay::reconcile_overlay(&installed, after, &shapes).ok_or_else(invalid)?;
        }
        Ok(true)
    }

    // A local observation can be ahead of the copy's installed basis.
    // Cancel only when normal capture on that exact observation preserves
    // the complete coalesced save both at its own pin and on Main.
    fn coalesced_parent(
        &self,
        d: &Delivery,
        key: &str,
        prior: &[u8],
        installed: &[u8],
        after: &[u8],
    ) -> Option<()> {
        let copy = self.state.copies.get(&d.writer)?;
        let latest = copy.latest.as_deref()?;
        if prior == installed
            || !self.fully_confirmed()
            || self.log.kind(latest) != Some("tablet")
            || !self.log.changed(latest).ok()?.iter().any(|k| k == key)
            || copy.provenance != Provenance::Editor
            || copy.view != d.previous
            || copy.view.id != d.parent
            || d.parent != observation(&d.writer, latest)
            || !matches!(copy.view.files.get(key), Some(Value::Exact(_)))
            || !d.held.is_empty()
            || d.keys != [key]
            || self.state.receipt.as_ref() != Some(&d.selection)
            || d.selection.tag != d.source
            || !self.stale_keys(&d.writer).is_empty()
            || !self.log.same_lifetime(key, &copy.view.basis.have)
            || self.included(latest, &copy.view.basis.have)
        {
            return None;
        }
        let observed = self.log.selection(latest).ok()?;
        let signed = self.log.archived_ink(latest, key).ok()?;
        if observed != d.selection.have
            || !self.log.same_lifetime(key, &observed)
            || signed.page() != installed
            || self
                .read(latest, &format!("{}/overlay", page(key)))
                .ok()?
                .is_some()
        {
            return None;
        }
        let expected = signed.coalesced_parent(prior, after)?;
        self.preview_pen_capture(key, prior, after, &observed, &expected, &expected)
            .ok()
    }

    fn preview_pen_capture(
        &self,
        key: &str,
        before: &[u8],
        after: &[u8],
        observed: &[Have],
        saved: &ink::NativeCheckpoint,
        merged: &ink::NativeCheckpoint,
    ) -> io::Result<()> {
        // Exercise the same projection used by capture. A historical
        // binding can retire a pen even when today's overlay omits it.
        let mut batch = Batch::default();
        batch
            .put(key.into(), Some(before.to_vec()), Some(after.to_vec()))
            .map_err(io::Error::other)?;
        let edit = self.prepare_at("tablet", batch, observed)?;
        let mut preview = self.log.clone();
        preview
            .receive(&edit.save, &edit.objects)
            .map_err(io::Error::other)?;
        let id = &edit.save.commitment;
        if preview.changed(id).map_err(io::Error::other)? != [key]
            || preview.archived_ink(id, key).map_err(io::Error::other)? != *saved
            || preview.archived_ink("", key).map_err(io::Error::other)? != *merged
        {
            return Err(invalid());
        }
        Ok(())
    }

    fn verify_continuation(&self, d: &Delivery, key: &str) -> io::Result<()> {
        self.verify_delivery(d)?;
        key.strip_suffix("/ink").ok_or_else(invalid)?;
        if d.committed
            || !d.keys.iter().any(|k| k == key)
            || self
                .file_saves_since(&d.source, &d.parent, key)
                .iter()
                .any(|id| self.log.kind(id) == Some("restore"))
        {
            return Err(invalid());
        }
        Ok(())
    }

    // The confirmed head can advance between the physical rename and its
    // acknowledgement. Prove the original selection is still present and
    // that no intervening save touched this page, its paper or any assets.
    fn verify_prior_selection(&self, d: &Delivery, key: &str, overlay: &str) -> io::Result<()> {
        let current = self.state.receipt.as_ref().ok_or_else(stale)?;
        if *current == d.selection {
            return Ok(());
        }
        if self.selection(&d.source)? != d.selection
            || !log::missing(&d.selection.have, &current.have)
                .map_err(io::Error::other)?
                .is_empty()
            || !self.log.same_lifetime(key, &d.selection.have)
        {
            return Err(invalid());
        }
        let later = log::missing(&current.have, &d.selection.have).map_err(io::Error::other)?;
        for (id, row) in &self.rows {
            if !log::includes(&later, &row.writer, row.seq) {
                continue;
            }
            if self.log.kind(id).ok_or_else(invalid)? == "restore" {
                return Err(invalid());
            }
            for name in self.log.changed(id).map_err(io::Error::other)? {
                let other_page = name.split_once('/').is_some_and(|(p, file)| {
                    p != page(key) && catalogue::uuid(p) && matches!(file, "ink" | "overlay")
                });
                if name == "content" && self.log.kind(id) == Some("stock") {
                    // A stock open updates the reading position. Check each
                    // intervening catalogue, even if the head now matches.
                    let bytes = self.read(id, "content")?.ok_or_else(invalid)?;
                    if self.independent_file(&d.source, "content", &bytes)? {
                        continue;
                    }
                }
                if name != "metadata" && !other_page {
                    return Err(invalid());
                }
            }
        }
        // A matching render alone does not prove the hidden native history.
        let signed = |pin| self.log.archived_ink(pin, key).map_err(io::Error::other);
        if signed(&d.source)? != signed("")?
            || self.read(&d.source, overlay)? != self.read("", overlay)?
        {
            return Err(invalid());
        }
        Ok(())
    }

    // A v3 install may have completed its rename under the prior native
    // reader, before the local delivery could be acknowledged.
    fn verified_install(
        &self,
        d: &Delivery,
        key: &str,
        after: &[u8],
        overlay: &str,
        copy: &CopyState,
    ) -> io::Result<OriginalInk> {
        if !self.fully_confirmed()
            || self.install_blocked()
            || !matches!(copy.provenance, Provenance::Editor | Provenance::Stock)
            || copy.view != d.previous
            || d.parent != copy.view.id
            || copy
                .latest
                .as_deref()
                .is_some_and(|id| !self.included(id, &d.selection.have))
            || !d.held.is_empty()
            || matches!(copy.view.files.get(key), Some(Value::Legacy(..)))
            || !self.pending_keys().is_empty()
            || !self.log.same_lifetime(key, &copy.view.basis.have)
        {
            return Err(invalid());
        }
        self.verify_prior_selection(d, key, overlay)?;
        let parent = self.read(&d.parent, key)?;
        // Only a verified absence at the actual selection proves a blank page.
        // A local override can instead mean a held or missing dependency.
        if parent.is_none() && copy.view.files.contains_key(key) {
            return Err(invalid());
        }
        let projected = self.read(&d.source, key)?.ok_or_else(invalid)?;
        let (bytes, original) =
            match self.prior_ink(&d.source, key, &projected, after, parent.as_deref()) {
                Some(bytes) => (bytes, Original::PriorFormat),
                None => (projected, Original::Installed),
            };
        // Only a single editor page can prove a continuation. Grouped
        // installs accept exact old files and verified targets exclusively.
        if parent.as_ref() == Some(&bytes)
            || original == Original::Installed && bytes == after
            || bytes != after
                && (copy.provenance == Provenance::Stock
                    || d.keys.iter().any(|k| k != key && k != overlay))
        {
            return Err(invalid());
        }
        if let Some(shapes) = self.read(&d.source, overlay)? {
            if crate::overlay::reconcile_overlay(&bytes, after, &shapes).as_ref() != Some(&shapes) {
                return Err(invalid());
            }
        }
        if bytes != after {
            let parent = parent.as_deref().ok_or_else(invalid)?;
            // Do not consume the pending receipt unless the next editor
            // capture preserves the pen and the hidden formatting witness.
            let signed = self
                .log
                .archived_ink(&d.source, key)
                .map_err(io::Error::other)?;
            let expected = if original == Original::Installed {
                // The editor can rewrite counters and old erasures on save.
                // Require the actual signed page as the capture baseline.
                if signed.page() != bytes {
                    return Err(invalid());
                }
                let old = self.read(&d.parent, overlay)?;
                let new = self.read(&d.source, overlay)?;
                signed
                    .rewritten_pens(parent, after, old.as_deref(), new.as_deref())
                    .ok_or_else(invalid)?
            } else {
                let edit = ink::native_changes(Some(&bytes), after).ok_or_else(invalid)?;
                ink::native_apply(Some(&signed), &[edit]).ok_or_else(invalid)?
            };
            self.preview_pen_capture(key, &bytes, after, &d.selection.have, &expected, &expected)?;
        }
        Ok(OriginalInk {
            delivery: d.clone(),
            key: key.into(),
            bytes,
            prior_hash: parent.map(|p| hex::encode(Sha256::digest(p))),
            earlier: BTreeSet::new(),
            verified_at: self.log.tag(),
            original,
        })
    }

    /// Authenticate the exact on-disk predecessor separately from today's
    /// rendering. Never use a matching picture to infer a completed write.
    pub fn original_ink(&self, d: &Delivery, key: &str, after: &[u8]) -> io::Result<OriginalInk> {
        self.verify_continuation(d, key)?;
        let overlay = format!("{}/overlay", page(key));
        let copy = self.state.copies.get(&d.writer).ok_or_else(invalid)?;
        if d.source == d.selection.tag {
            return self.verified_install(d, key, after, &overlay, copy);
        }
        if !self.fully_confirmed()
            || copy.provenance != Provenance::Editor
            || copy.latest.as_ref() != Some(&d.parent)
            || copy.view.basis != d.previous.basis
            || copy.view.files.keys().any(|k| k != key)
            || d.previous.id != d.parent
            || !d.held.is_empty()
            || d.keys.iter().any(|k| k != key && k != &overlay)
            || !self.stale_keys(&d.writer).is_empty()
            || !self.log.same_lifetime(key, &d.selection.have)
            || [&d.parent, &d.source].iter().any(|pin| {
                self.commitment(pin).and_then(|c| self.log.legacy_pin(c)) != Some(pin.as_str())
            })
            || self.selection(&d.source)? != d.selection
            || self.selection(&d.parent)? != d.previous.basis
        {
            return Err(invalid());
        }
        let observed = self.read(&copy.view.id, key)?.ok_or_else(invalid)?;
        let (bytes, earlier) =
            crate::legacy::disk::installed_before_upgrade(self, &d.writer, d, key, &observed)?;
        let signed = self
            .log
            .archived_ink(&d.source, key)
            .map_err(io::Error::other)?;
        let current = self.log.archived_ink("", key).map_err(io::Error::other)?;
        let prior = self.read(&d.parent, key)?.ok_or_else(invalid)?;
        let tail = ink::installed_tail(&bytes, after, &signed, &current, [&observed, &prior])
            .ok_or_else(invalid)?;
        for version in [&d.parent[..], &d.source, ""] {
            let shapes = self.read(version, &overlay)?;
            crate::overlay::excludes_pens(shapes.as_deref(), &tail.ids, None, None)
                .ok_or_else(invalid)?;
            if version == d.source {
                if let Some(binding) = shapes {
                    for prior in [&bytes[..], signed.page()] {
                        if crate::overlay::reconcile_overlay(prior, after, &binding).as_ref()
                            != Some(&binding)
                        {
                            return Err(invalid());
                        }
                    }
                }
            }
        }
        self.preview_pen_capture(
            key,
            &bytes,
            after,
            &d.selection.have,
            &tail.saved,
            &tail.merged,
        )?;
        Ok(OriginalInk {
            delivery: d.clone(),
            key: key.into(),
            bytes,
            prior_hash: Some(hex::encode(Sha256::digest(&observed))),
            earlier,
            verified_at: self.log.tag(),
            original: Original::Legacy,
        })
    }
}

#[test]
fn local_format_marker_retry_requires_a_held_install() {
    let writer = "editor";
    let mut view = View {
        id: observation(writer, "selected"),
        basis: Selection {
            tag: "selected".into(),
            have: vec![],
        },
        files: BTreeMap::new(),
    };
    let mut prior = view.basis.clone();
    prior.tag = "prior".into();
    view.files.insert("content".into(), Value::Exact(vec![]));
    view.files
        .insert("page/ink".into(), Value::Legacy(vec![], vec![]));
    assert!(!held_install(writer, &view));
    view.files
        .insert("metadata".into(), Value::Pinned(view.basis.clone()));
    assert!(!held_install(writer, &view));
    view.files.insert("metadata".into(), Value::Pinned(prior));
    assert!(held_install(writer, &view));
    assert!(!held_install("another", &view));
    view.files.remove("content");
    assert!(!held_install(writer, &view));
    view.files.insert("pdf".into(), Value::Missing);
    assert!(held_install(writer, &view));
}

#[test]
fn checking_a_private_file_preserves_physical_overrides_and_root_errors() -> io::Result<()> {
    let key = "api/text";
    let writer = "02".repeat(16);
    let root = tempfile::tempdir()?;
    let mut journal = Journal::open(root.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let mut changes = Batch::default();
    changes
        .put(key.into(), None, Some(b"private".to_vec()))
        .unwrap();
    journal.publish("edit", changes)?;
    journal.confirm(&journal.inventory())?;
    let tip = journal.inventory().tag;
    journal.attach(&writer, Provenance::Editor, Some(&tip))?;
    assert_eq!(journal.read("", key)?.unwrap(), b"private");
    journal.check_file("", key)?;
    journal.check_file(&tip, key)?;

    let view = &mut journal.state.copies.get_mut(&writer).unwrap().view;
    view.files.insert(key.into(), Value::Missing);
    assert!(journal.inspect_file(&tip, key, |data| data.is_none())?);
    journal.check_file(&tip, key)?;
    let view = &mut journal.state.copies.get_mut(&writer).unwrap().view;
    view.files
        .insert(key.into(), Value::Exact(vec!["af".repeat(32)]));
    assert!(journal.read(&tip, key).is_err());
    assert!(journal.check_file(&tip, key).is_err());
    journal.check_file("", key)?;

    journal.uncertain = true;
    assert!(journal.read("", key).is_err());
    assert!(journal.check_file("", key).is_err());
    Ok(())
}

#[test]
fn checked_ink_is_bound_to_the_exact_selection_and_physical_copy() -> io::Result<()> {
    const PAGE: &str = "00000000-0000-4000-8000-000000000001";
    let writer = "02".repeat(16);
    let key = format!("{PAGE}/ink");
    let dir = tempfile::tempdir()?;
    let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
    let mut log = open()?;
    let raw = include_bytes!("../../../../fixtures/ferrari-poc-append-history.rm");
    let edit = |log: &mut Journal, bytes: &[u8]| -> io::Result<()> {
        let mut b = Batch::default();
        b.put(key.clone(), log.read("", &key)?, Some(bytes.to_vec()))
            .unwrap();
        log.publish("edit", b)?;
        log.confirm(&log.inventory())
    };
    edit(&mut log, &raw[..2450])?;
    let before = log.inventory().tag;
    log.attach(&writer, Provenance::Editor, Some(&before))?;
    let hash = |bytes: Vec<u8>| hex::encode(Sha256::digest(bytes));
    let original = log.read(&before, &key)?.map(hash);
    assert!(original.is_some());
    assert!(log.pending_keys().is_empty());
    edit(&mut log, &raw[..3437])?;
    let next = log.delivery(&writer, false)?.unwrap();
    assert_eq!(next.parent, before);
    assert_ne!(log.read(&next.source, &key)?.map(hash), original);
    assert_eq!(log.checked_ink.borrow().len(), 2);
    assert_eq!(log.prior_ink_digest(&before, &key)?, original);
    assert_eq!(log.prior_ink_digest(&before, "another/ink")?, None);

    // A held (absent) physical page overrides even a matching logical digest.
    let view = &mut log.state.copies.get_mut(&writer).unwrap().view;
    view.files.insert(key.clone(), Value::Missing);
    assert_eq!(log.prior_ink_digest(&before, &key)?, None);
    log.state
        .copies
        .get_mut(&writer)
        .unwrap()
        .view
        .files
        .remove(&key);
    log.stage_delivery(&next)?;
    drop(log);
    let log = open()?;
    assert!(log.checked_ink.borrow().is_empty());
    assert_eq!(log.prior_ink_digest(&before, &key)?, original);
    Ok(())
}

#[test]
fn target_digest_uses_only_the_checked_current_logical_projection() -> io::Result<()> {
    const PAGE: &str = "00000000-0000-4000-8000-000000000001";
    let key = format!("{PAGE}/ink");
    let writer = "02".repeat(16);
    let dir = tempfile::tempdir()?;
    let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
    let mut log = open()?;
    let raw = include_bytes!("../../../../fixtures/ferrari-poc-append-history.rm");
    let edit = |log: &mut Journal, bytes: &[u8]| -> io::Result<()> {
        let mut b = Batch::default();
        b.put(key.clone(), log.read("", &key)?, Some(bytes.to_vec()))
            .unwrap();
        log.publish("edit", b)?;
        log.confirm(&log.inventory())
    };
    let check =
        |log: &Journal, tip: &str, key: &str, fresh: bool, hashes: usize| -> io::Result<()> {
            let actual = log.read(tip, key)?.map(|bytes| {
                let digest = hex::encode(Sha256::digest(&bytes));
                (bytes, digest)
            });
            TARGET_DIGEST_HASHES.set(0);
            assert_eq!(log.read_with_digest(tip, key, fresh)?, actual);
            assert_eq!(TARGET_DIGEST_HASHES.get(), hashes);
            Ok(())
        };

    edit(&mut log, &raw[..2450])?;
    let before = log.inventory().tag;
    assert!(log.pending_keys().is_empty());
    log.attach(&writer, Provenance::Editor, Some(&before))?;
    edit(&mut log, &raw[..3437])?;
    let next = log.delivery(&writer, false)?.unwrap();
    let source = &next.source;
    assert_eq!(source, &log.log.tag());
    assert!(log.view(source).is_none());
    check(&log, source, &key, true, 0)?;
    check(&log, source, &key, true, 0)?;
    check(&log, source, &key, false, 1)?; // resumed path, even if warm
    check(&log, &before, &key, true, 1)?; // historical/physical
    check(&log, "", &key, true, 1)?; // no explicit selection tag
    check(&log, source, "another/ink", true, 0)?; // missing

    // A physical view aliasing the current tag overrides even a warm
    // proof: this page has a different physical selection or is absent.
    let view = &mut log.state.copies.get_mut(&writer).unwrap().view;
    view.id.clone_from(source);
    view.files.insert(key.clone(), Value::At(before.clone()));
    check(&log, source, &key, true, 1)?;
    let view = &mut log.state.copies.get_mut(&writer).unwrap().view;
    view.files.insert(key.clone(), Value::Missing);
    check(&log, source, &key, true, 0)?;
    let view = &mut log.state.copies.get_mut(&writer).unwrap().view;
    view.id.clone_from(&before);
    view.files.remove(&key);

    log.stage_delivery(&next)?;
    drop(log);
    let log = open()?;
    let resumed = log.delivery(&writer, true)?.unwrap();
    assert_eq!(&resumed.source, source);
    check(&log, source, &key, false, 1)?;
    check(&log, source, &key, true, 1)?; // cold
    assert!(log.pending_keys().is_empty());
    check(&log, source, &key, true, 0)?; // new validation
    check(&log, source, &key, false, 1)?;
    Ok(())
}

#[test]
fn a_split_rechecks_only_the_affected_page_and_a_rename_rechecks_neither() -> io::Result<()> {
    const PAGE: &str = "00000000-0000-4000-8000-000000000001";
    const OTHER: &str = "00000000-0000-4000-8000-000000000002";
    let ink = format!("{PAGE}/ink");
    let raw = include_bytes!("../../../../fixtures/ferrari-poc-append-history.rm");
    let edit = |j: &Journal, writer: u8, changes: &[(&str, &[u8])]| -> io::Result<Package> {
        let mut batch = Batch::default();
        for &(key, bytes) in changes {
            batch
                .put(key.into(), j.read("", key)?, Some(bytes.to_vec()))
                .unwrap();
        }
        let seed = [writer; 32];
        let ctx = log::WriteContext::new(&seed, 1, (0, 0), writer.into(), 0);
        j.log()
            .prepare(ctx, "edit", batch)
            .map_err(io::Error::other)
    };
    let map = |pages: [&str; 2], sheets: [i32; 2]| {
        serde_json::json!({"fileType":"pdf", "pages":pages, "redirectionPageMap":sheets})
            .to_string()
    };
    let first = map([PAGE, OTHER], [0, 1]);
    let moved = map([OTHER, PAGE], [1, 0]);
    let remap = map([PAGE, OTHER], [2, 1]);
    for (file, old, next, split) in [
        ("pdf", "A", "B", true),
        ("epub", "A", "B", true),
        ("content", &first, &moved, false),
        ("content", &first, &remap, true),
    ] {
        let dir = tempfile::tempdir()?;
        let mut j = Journal::open(dir.path(), Vault::new(&[6; 16], &[2; 32]).unwrap())?;
        let seed = edit(
            &j,
            1,
            &[
                (file, old.as_bytes()),
                (&ink, &raw[..2450]),
                (&format!("{OTHER}/ink"), &raw[..2450]),
            ],
        )?;
        j.receive(&seed.save, &seed.objects)?;
        let replacement = edit(&j, 3, &[(file, next.as_bytes())])?;
        let offline = edit(&j, 2, &[(&ink, &raw[..3437])])?;
        j.receive(&offline.save, &offline.objects)?;
        assert!(j.pending_keys().is_empty());
        assert_eq!(j.checked_ink.borrow().len(), 2);
        // Clear just the digests recorded on a successful physical check.
        // Keep the actual page-validation results warm.
        j.checked_ink.borrow_mut().clear();
        let rename = edit(&j, 4, &[("metadata", br#"{"visibleName":"Notes"}"#)])?;
        j.receive(&rename.save, &rename.objects)?;
        assert!(j.pending_keys().is_empty());
        assert!(j.checked_ink.borrow().is_empty());

        j.receive(&replacement.save, &replacement.objects)?;
        assert_eq!(
            j.log().separate_page(&offline.save.commitment, PAGE),
            Ok(split)
        );
        assert!(j.pending_keys().is_empty());
        let checked = j.checked_ink.borrow();
        if !split {
            assert!(checked.is_empty());
            continue;
        }
        assert_eq!(checked.len(), 1);
        assert_eq!(checked[0].page, PAGE);
        assert_eq!(checked[0].tag, j.log().tag());
        drop(checked);
        j.checked_ink.borrow_mut().clear();
        let rename = edit(&j, 5, &[("metadata", br#"{"visibleName":"Renamed"}"#)])?;
        j.receive(&rename.save, &rename.objects)?;
        assert!(j.pending_keys().is_empty());
        assert!(j.checked_ink.borrow().is_empty());
    }
    Ok(())
}
