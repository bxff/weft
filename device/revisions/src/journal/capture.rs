//! Capture compares only with the local physical copy. Another tablet's
//! receipt or an in-progress download cannot supply the before-image.
use super::*;
use crate::catalogue;
use std::{io::Read, os::unix::fs::MetadataExt};

pub const MAX_SOURCE_BYTES: u64 = 128 << 20;

pub fn source_files(
    key: &str,
    mut file: File,
) -> io::Result<impl Iterator<Item = io::Result<(String, Vec<u8>)>>> {
    let stamp = |m: fs::Metadata| (m.len(), m.ctime(), m.ctime_nsec());
    let before = stamp(file.metadata()?);
    if !matches!(key, "pdf" | "epub") || !(1..=MAX_SOURCE_BYTES).contains(&before.0) {
        return Err(invalid());
    }
    let key = key.to_owned();
    Ok(std::iter::once_with(move || {
        let mut bytes = vec![0; before.0 as usize];
        file.read_exact(&mut bytes)?;
        if before != stamp(file.metadata()?) {
            return Err(stale());
        }
        Ok((key, bytes))
    }))
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum Provenance {
    Editor,
    Stock,
    Import,
}

#[cfg(feature = "relay")]
#[derive(Debug, PartialEq, Eq)]
pub enum SiblingCapture {
    Pending,
    Captured,
    Merged(String),
}

pub(super) fn page(key: &str) -> &str {
    key.split_once('/').map_or("", |(id, _)| id)
}

fn native_ink(key: &str) -> bool {
    key.strip_suffix("/ink").is_some_and(catalogue::uuid)
}

fn photo(key: &str) -> bool {
    key.split_once('/')
        .is_some_and(|(p, n)| catalogue::uuid(p) && catalogue::valid_asset_filename(n))
}

pub(super) fn observation(writer: &str, save: &str) -> String {
    Vault::id(format!("weft/observed/3/{writer}/{save}").as_bytes())
}

impl Journal {
    /// This is a local installation marker. It creates no save and starts
    /// no independent stream, even for a newly paired Connect copy.
    pub fn attach(
        &mut self,
        writer: &str,
        provenance: Provenance,
        observed: Option<&str>,
    ) -> io::Result<()> {
        self.check_root()?;
        if !identifier(writer, 32) || writer == self.log.scope() {
            return Err(invalid());
        }
        if let Some(copy) = self.state.copies.get(writer) {
            if (copy.provenance == provenance
                || copy.provenance == Provenance::Import && provenance == Provenance::Editor)
                && observed.is_none_or(|id| id == copy.origin)
            {
                return Ok(());
            }
            return Err(stale());
        }
        if self.rows.is_empty() && observed.is_none() {
            return Ok(());
        }
        if observed.is_none() && self.state.originator.is_some() {
            return Err(stale());
        }
        let origin = observed
            .or_else(|| self.initial())
            .ok_or_else(stale)?
            .to_owned();
        let basis = if let Some(pin) = observed {
            self.selection(pin)?
        } else {
            Selection {
                tag: self.log.pin(),
                have: self.log.have(),
            }
        };
        self.log
            .remember(&basis.tag, &basis.have)
            .map_err(io::Error::other)?;
        if origin == basis.tag {
            self.state
                .origins
                .insert(origin.clone(), basis.have.clone());
        }
        let mut view = View {
            id: observed.unwrap_or(&basis.tag).to_owned(),
            basis,
            files: BTreeMap::new(),
        };
        if observed.is_none() {
            self.state.originator = Some(writer.to_owned());
            // The first capture precedes attachment. Its physical spelling
            // can differ from replay (for example native author slots).
            if let Some(initial) = self.state.unbound.take() {
                view = initial
            }
        }
        self.state.copies.insert(
            writer.into(),
            CopyState {
                provenance,
                origin,
                view,
                pending: None,
                transferred: None,
                latest: None,
                stale: BTreeSet::new(),
            },
        );
        self.commit()
    }

    pub fn attached(&self, writer: &str) -> Option<&str> {
        self.state.copies.get(writer).map(|c| c.origin.as_str())
    }

    pub fn observed(&self, writer: &str, id: &str) -> bool {
        self.state.copies.get(writer).is_some_and(|c| {
            c.origin == id
                || c.view.id == id
                || self.ids().any(|save| observation(writer, save) == id)
        })
    }

    pub(super) fn selection(&self, id: &str) -> io::Result<Selection> {
        if !self.log.contains(id) {
            return Err(stale());
        }
        let have = self.log.selection(id).map_err(io::Error::other)?;
        let tag = self.log.fingerprint(&have).map_err(io::Error::other)?;
        Ok(Selection { tag, have })
    }

    pub fn pinned_source(&self, pin: &str, key: &str) -> bool {
        matches!(key, "pdf" | "epub") && self.keys(pin).contains(key)
    }

    fn physical(&self, id: &str, key: &str, bytes: &[u8]) -> io::Result<Value> {
        if self
            .materialize(id, key)
            .is_ok_and(|data| data.as_deref() == Some(bytes))
        {
            return Ok(Value::At(id.to_owned()));
        }
        Ok(Value::Exact(self.physical_chunks(key, bytes)?))
    }

    pub(super) fn physical_chunks(&self, key: &str, bytes: &[u8]) -> io::Result<Vec<String>> {
        let mut ids = Vec::new();
        for piece in bytes.chunks(storage::CHUNK - 128) {
            let sealed = self
                .log
                .vault()
                .encrypt(Kind::Data, piece, &format!("physical/3/{key}"))
                .map_err(io::Error::other)?;
            let id = Vault::id(&sealed);
            self.disk.stage(&id, &sealed)?;
            ids.push(id);
        }
        Ok(ids)
    }

    /// A page ID can be reused after an explicit deletion. Native clocks
    /// from an older page cannot supply edits for its replacement.
    pub fn stale_keys(&self, writer: &str) -> BTreeSet<String> {
        let Some(copy) = self.state.copies.get(writer) else {
            return BTreeSet::new();
        };
        let mut stale = copy.stale.clone();
        stale.extend(
            self.unverified_v2
                .get(writer)
                .into_iter()
                .flatten()
                .cloned(),
        );
        if !self.removed.is_empty() && copy.view.basis.tag != self.log.tag() {
            stale.extend(
                self.removed
                    .iter()
                    .filter(|k| native_ink(k) && !self.log.same_lifetime(k, &copy.view.basis.have))
                    .cloned(),
            );
        }
        stale
    }

    /// A missing input is never an erase. Validate the entire iterator
    /// and its final filesystem generation even for a no-op observation.
    pub fn capture(
        &mut self,
        writer: &str,
        files: impl IntoIterator<Item = io::Result<(String, Vec<u8>)>>,
        verify: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        self.capture_observed(writer, files, || Ok(()), verify)
    }

    /// An editor observation can be complete before encryption finishes.
    /// Check its generation as soon as every input is owned. The final
    /// guard protects the physical installation and stopped stock copies.
    pub fn capture_observed(
        &mut self,
        writer: &str,
        files: impl IntoIterator<Item = io::Result<(String, Vec<u8>)>>,
        verify_inputs: impl FnOnce() -> io::Result<()>,
        verify_commit: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        self.check_root()?;
        let copy = self.state.copies.get(writer);
        if writer != self.log.scope() && copy.is_none() || copy.is_some_and(|c| c.pending.is_some())
        {
            return Err(stale());
        }
        let unbound =
            copy.is_none() && self.state.originator.is_none() && self.state.copies.is_empty();
        let mut base = self.head(writer).unwrap_or_default();
        if unbound {
            if let Some(initial) = &self.state.unbound {
                base.clone_from(&initial.id)
            }
        }
        let mut batch = Batch::default();
        let mut seen = BTreeSet::new();
        let mut actual = BTreeMap::new();
        let was_correcting = copy.is_some_and(|c| recovery::correcting(writer, &c.view));
        let mut correcting = false;
        let mut verified_pins = 0;
        let mut bad_source = false;
        let retired = self.stale_keys(writer);
        let mut held = copy.map(|c| c.stale.clone()).unwrap_or_default();
        for input in files {
            let (key, after) = input?;
            let source = matches!(key.as_str(), "pdf" | "epub");
            let limit = if source {
                MAX_SOURCE_BYTES as usize
            } else {
                32 << 20
            };
            if after.len() > limit || !seen.insert(key.clone()) || source && after.is_empty() {
                return Err(invalid());
            }
            if source && copy.is_some() && self.pinned_source(&base, &key) {
                bad_source |= !self.verify_entry(&base, &key, &after)?;
                continue;
            }
            let mut before = if base.is_empty() {
                None
            } else {
                self.read(&base, &key)?
            };
            if before.as_ref() == Some(&after) {
                continue;
            }
            if !retired.is_empty() {
                let p = page(&key);
                let stale_page = catalogue::uuid(p) && retired.contains(&format!("{p}/ink"));
                let stale_listing = key == "content"
                    && retired.iter().filter(|k| native_ink(k)).any(|k| {
                        let id = page(k);
                        !before.as_deref().is_some_and(|old| {
                            let position = |bytes: &[u8]| {
                                catalogue::document_pages(bytes)
                                    .ok()?
                                    .iter()
                                    .position(|p| p == id)
                            };
                            position(old) == position(&after)
                                && catalogue::same_background(old, &after, std::iter::once(id))
                                    .is_ok()
                        })
                    });
                if stale_page || stale_listing || held.contains(&key) {
                    if self
                        .materialize("", &key)
                        .is_ok_and(|bytes| bytes.as_ref() == Some(&after))
                    {
                        held.remove(&key);
                    } else {
                        held.insert(key.clone());
                    }
                    actual.insert(key, after);
                    continue;
                }
            }
            // A pre-upgrade editor can still save and erase by its original
            // identifiers before the first verified installation. Translate
            // both sides of the observation, never the physical receipt.
            let physical = after;
            let receipt = copy.and_then(|c| c.view.files.get(&key));
            if let (Some(copy), Some(projected)) = (copy, before.as_deref()) {
                let pin = match receipt {
                    None => Some(&copy.view.basis.tag),
                    Some(Value::At(id)) => Some(id),
                    Some(Value::Pinned(s)) => Some(&s.tag),
                    _ => None,
                };
                if let Some(old) = pin.filter(|_| native_ink(&key)).and_then(|pin| {
                    self.prior_ink(pin, &key, projected, &physical, Some(projected))
                }) {
                    if old == physical {
                        // Record a physical parent for guarded installation,
                        // without publishing a copy of the omitted command.
                        actual.insert(key, physical);
                        if matches!(receipt, Some(Value::Pinned(s)) if s.tag != copy.view.basis.tag)
                        {
                            verified_pins += 1;
                        } else {
                            correcting = true;
                        }
                        continue;
                    }
                    // The pen extends the spelling that was really installed.
                    before = Some(old);
                } else if was_correcting {
                    // The native editor can finish the correction itself.
                    // Do not sign a deletion for its omitted formatting row.
                    if let Some(page) = self.prior_entry(&copy.view, &key)? {
                        let delivered = page.delivery_bytes();
                        if crate::ink::native_changes(Some(&delivered), &physical)
                            .is_some_and(|edit| edit.is_empty())
                        {
                            before = Some(delivered.into_owned());
                        }
                    }
                }
            }
            let (before, after) = if let Some(Value::Legacy(_, ids)) = receipt {
                let mut encoded = Vec::new();
                self.visit_chunks(&format!("revivals/{key}"), ids, |part| {
                    encoded.extend_from_slice(part);
                    Ok(())
                })?;
                let aliases = postcard::from_bytes(&encoded).map_err(|_| invalid())?;
                let bound = |old: &[u8]| {
                    crate::ink::rebind_physical(old, &physical, &aliases, || {
                        self.installed_ink(writer, &key)
                    })
                    .or_else(|| {
                        // Only the original authenticated installation may
                        // vouch for the covered clocks, never a later local
                        // observation or a browser-generated tombstone.
                        let pin = copy?.latest.as_deref()?;
                        if base != observation(writer, pin)
                            || held.contains(&key)
                            || self.log.legacy_pin(self.commitment(pin)?)? != pin
                        {
                            return None;
                        }
                        let signed = self.installed_ink(writer, &key)?;
                        if self.log.archived_binding_ink(pin, &key).ok()? != signed {
                            return None;
                        }
                        crate::ink::covered_append(old, &physical, &aliases, &signed)
                    })
                };
                let Some((old, new)) = before.as_deref().and_then(bound) else {
                    held.insert(key.clone());
                    actual.insert(key, physical);
                    continue;
                };
                actual.insert(key.clone(), physical);
                (Some(old), new)
            } else {
                (before, physical)
            };
            if copy.is_some() && native_ink(&key) {
                let overlay = format!("{}/overlay", page(&key));
                if let (Some(ink), Some(old)) = (&before, self.read(&base, &overlay)?) {
                    if let Some(updated) =
                        crate::overlay::reconcile_overlay(ink, &after, &old).filter(|v| v != &old)
                    {
                        if !seen.insert(overlay.clone()) {
                            return Err(invalid());
                        }
                        actual.insert(overlay.clone(), updated.clone());
                        batch
                            .put(overlay, Some(old), Some(updated))
                            .map_err(io::Error::other)?;
                    }
                }
            }
            if !source
                && (copy.is_some()
                    || unbound
                        && (matches!(key.as_str(), "content" | "metadata" | "directory")
                            || key.ends_with("/ink")
                            || key.ends_with("/overlay")))
            {
                actual.entry(key.clone()).or_insert_with(|| after.clone());
            }
            batch
                .put(key, before, Some(after))
                .map_err(io::Error::other)?;
        }
        verify_inputs()?;
        if bad_source {
            verify_commit()?;
            // A stopped stock copy can still be between refreshes. A stable
            // local replacement must be archived before any installation.
            let kind = if copy.is_some_and(|c| c.provenance == Provenance::Stock) {
                io::ErrorKind::WouldBlock
            } else {
                io::ErrorKind::InvalidData
            };
            return Err(io::Error::new(
                kind,
                "Tablet source differs from the installed original",
            ));
        }
        let kind = match copy.map(|c| c.provenance) {
            Some(Provenance::Stock) => "stock",
            Some(Provenance::Import) => "import",
            _ => "tablet",
        };
        let observed = match copy {
            Some(copy) => match copy
                .latest
                .as_deref()
                .filter(|id| !self.included(id, &copy.view.basis.have))
            {
                Some(id) => self.log.selection(id).map_err(io::Error::other)?,
                None => copy.view.basis.have.clone(),
            },
            None => self.log.have(),
        };
        if actual.contains_key("metadata")
            && !actual.contains_key("content")
            && copy.is_some_and(|c| c.view.files.contains_key("content"))
        {
            batch.reading_basis = Some(self.read(&base, "content")?.unwrap_or_default());
        }
        let proposed = if batch.is_empty() {
            None
        } else {
            self.log
                .prepare_if_changed_at(self.write_context()?, kind, batch, &observed)
                .map_err(io::Error::other)?
        };
        verify_commit()?;
        if proposed.is_none() && actual.is_empty() {
            return Ok(());
        }
        let authored = proposed.is_some();
        let id = if let Some(package) = proposed {
            self.write(&package.save, &package.objects)?;
            package.save.commitment
        } else {
            self.log.tag()
        };
        if unbound {
            let mut files = self
                .state
                .unbound
                .take()
                .map(|v| v.files)
                .unwrap_or_default();
            for (key, bytes) in &actual {
                let value = self.physical(&id, key, bytes)?;
                if matches!(value, Value::At(_)) {
                    files.remove(key);
                } else {
                    files.insert(key.clone(), value);
                }
            }
            if !files.is_empty() {
                let basis = Selection {
                    tag: self.log.pin(),
                    have: self.log.have(),
                };
                self.state.unbound = Some(View {
                    id: observation(writer, &id),
                    basis,
                    files,
                });
            }
        } else if self.state.copies.contains_key(writer) {
            let view = &self.state.copies[writer].view;
            // Verify the previous selection and lifetime before replacing
            // any old pin with its exact installed spelling. Never infer
            // this authority from a matching file at the newer selection.
            let prior_held = !authored
                && verified_pins > 0
                && verified_pins == actual.len()
                && view.basis.tag == id
                && self.held_pages(writer, view);
            let mut changed = BTreeMap::new();
            for (key, bytes) in &actual {
                if prior_held {
                    changed.insert(key.clone(), Value::Exact(self.physical_chunks(key, bytes)?));
                    continue;
                }
                if let Some(Value::Legacy(_, ids)) = self.state.copies[writer].view.files.get(key) {
                    changed.insert(
                        key.clone(),
                        Value::Legacy(self.physical_chunks(key, bytes)?, ids.clone()),
                    );
                    continue;
                }
                let mut value = self.physical(&id, key, bytes)?;
                if !authored && matches!(value, Value::At(_)) {
                    value = Value::Pinned(Selection {
                        tag: self.log.pin(),
                        have: self.log.have(),
                    });
                }
                changed.insert(key.clone(), value);
            }
            if was_correcting && !correcting && !authored {
                let view = &self.state.copies[writer].view;
                for key in view.files.keys() {
                    if !changed.contains_key(key) && self.prior_entry(view, key)?.is_some() {
                        correcting = true;
                        break;
                    }
                }
            }
            let local = self.state.copies.get_mut(writer).unwrap();
            local.view.files.extend(changed);
            local.stale = held;
            local.view.id = if prior_held {
                recovery::prior_held(writer, &local.view)
            } else if correcting && !authored && local.view.basis.tag == id {
                recovery::prior_observation(writer, &id)
            } else {
                observation(writer, &id)
            };
            if authored {
                local.latest = Some(id);
            }
        }
        self.commit()
    }

    pub fn independent_file(&self, pin: &str, key: &str, bytes: &[u8]) -> io::Result<bool> {
        let Some(before) = self.read(pin, key)? else {
            return Ok(false);
        };
        Ok(match key {
            "metadata" => catalogue::matching_listing(&before, bytes) == Some(true),
            "content" => catalogue::same_catalogue(&before, bytes),
            _ => native_ink(key) && crate::ink::framed(bytes) && crate::ink::framed(&before),
        })
    }

    pub fn initialized_file(&self, pin: &str, key: &str, bytes: &[u8]) -> io::Result<bool> {
        if !matches!(key, "content" | "pagedata") {
            return Ok(false);
        }
        let Some(old) = self.read(pin, key)? else {
            return Ok(false);
        };
        if key == "content" {
            return Ok(catalogue::initialized_view(&old, bytes).is_some());
        }
        let blanks = |v: &[u8]| {
            std::str::from_utf8(v)
                .ok()
                .filter(|s| s.ends_with('\n') && s.lines().all(|l| matches!(l, "" | "Blank")))
                .map(|s| s.lines().count())
        };
        Ok(
            blanks(&old).is_some_and(|n| Some(n) == blanks(bytes))
                && self.pinned_source(pin, "pdf"),
        )
    }

    // Earlier companions may have captured more than one tablet-local
    // sidecar. Only inspect the exact names from this observation.
    pub(super) fn local_metadata_keys(&self, id: &str) -> io::Result<BTreeSet<&str>> {
        let mut result = BTreeSet::new();
        if !self.keys.iter().any(|k| k.starts_with("native/")) {
            return Ok(result);
        }
        let Some(raw) = self.read(id, "document")? else {
            return Ok(result);
        };
        let Ok(doc) = std::str::from_utf8(&raw) else {
            return Ok(result);
        };
        if !catalogue::uuid(doc) {
            return Ok(result);
        }
        let has_epub = self.keys.contains("epub") && self.keys(id).contains("epub");
        for name in catalogue::local_keys(doc) {
            if let Some(key) = self.keys.get(&name) {
                if self
                    .read(id, key)?
                    .is_some_and(|data| catalogue::local_metadata(key, &data, doc, has_epub))
                {
                    result.insert(key.as_str());
                }
            }
        }
        Ok(result)
    }

    fn enrollment_keys(&self, id: &str) -> io::Result<BTreeSet<&str>> {
        let mut keys = self.keys(id);
        for local in self.local_metadata_keys(id)? {
            keys.remove(local);
        }
        Ok(keys)
    }

    /// Locate one complete prior observation. Never mix files from separate
    /// historical snapshots to authorize a destructive replacement.
    pub fn enrollment_point(
        &self,
        first: &str,
        tip: &str,
        inputs: impl Iterator<Item = io::Result<(String, Vec<u8>)>>,
    ) -> io::Result<Option<&str>> {
        if !self.live_range(&self.log.scope(), first, tip) || !self.is_confirmed(tip) {
            return Err(stale());
        }
        let mut wanted = BTreeMap::new();
        let mut extensions = BTreeMap::<String, BTreeSet<String>>::new();
        let mut listing = BTreeMap::new();
        for file in inputs {
            let (k, v) = file?;
            // A Connect copy can have a new pen tail on an older revision.
            // Keep only hashes of proven predecessors, never a book's worth
            // of page bytes. One signed save must still fit the entire copy.
            if native_ink(&k) && !self.verify_entry(tip, &k, &v)? {
                for id in self.file_saves_since(tip, "new", &k) {
                    if let Some(prior) = self.read(&id, &k)? {
                        if crate::ink::appended_to(None, &prior, &v).is_some() {
                            extensions
                                .entry(k.clone())
                                .or_default()
                                .insert(Vault::id(&prior));
                        }
                    }
                }
            }
            let hash = Vault::id(&v);
            if matches!(k.as_str(), "metadata" | "content" | "pagedata") {
                listing.insert(k.clone(), v);
            }
            if wanted.insert(k, hash).is_some() {
                return Err(invalid());
            }
        }
        let mut signed_hash = self.log.enrollment_hashes(|id| self.disk.fetch(id));
        let mut best = None;
        let mut fallback = None;
        let mut catalogue = None;
        for id in self.log.versions().into_iter().rev() {
            if !self.live_range(&self.log.scope(), first, &id)
                || !self.live_range(&self.log.scope(), &id, tip)
            {
                continue;
            }
            let id = self.rows.get_key_value(&id).ok_or_else(invalid)?.0.as_str();
            let keys = self.enrollment_keys(id)?;
            if keys.iter().any(|k| {
                !catalogue::private_file(k) && !wanted.contains_key(*k) && !self.local_backup(id, k)
            }) || wanted.keys().any(|k| {
                !keys.contains(k.as_str()) && !self.file_saves_since(tip, "new", k).is_empty()
            }) {
                continue;
            }
            fallback.get_or_insert(id);
            let mut exact = true;
            let mut same_native = true;
            let mut extended = true;
            let mut same_catalogue = true;
            let mut same_listing = true;
            for (key, hash) in &wanted {
                let digest = if self.view(id).is_some() {
                    self.read(id, key)?.as_deref().map(Vault::id)
                } else {
                    self.check_root()?;
                    signed_hash(id, key).map_err(io::Error::other)?
                };
                if digest.as_ref() == Some(hash) {
                    if key == "content" {
                        catalogue.get_or_insert(id);
                    }
                    continue;
                }
                exact = false;
                match key.as_str() {
                    "metadata" => {
                        same_listing = self.independent_file(id, key, &listing[key])?;
                    }
                    "content" | "pagedata" => {
                        same_catalogue &= self.independent_file(id, key, &listing[key])?
                            || self.initialized_file(id, key, &listing[key])?;
                    }
                    _ => {
                        same_native = false;
                        extended &= digest
                            .is_some_and(|h| extensions.get(key).is_some_and(|v| v.contains(&h)));
                    }
                }
            }
            if exact {
                return Ok(Some(id));
            }
            // Newer saves can keep all the sheets but change their order or
            // rename the document. Break ties using the observed catalogue
            // and listing, allowing the same view changes as capture.
            if extended {
                let rank = (same_native, same_catalogue, same_listing);
                if best.is_none_or(|(prior, _)| rank > prior) {
                    best = Some((rank, id));
                }
            }
        }
        Ok(best.map(|(_, id)| id).or(catalogue).or(fallback))
    }

    pub fn enrollment_metadata(&self, pin: &str, bytes: &[u8]) -> io::Result<bool> {
        let Some(prior) = self.read(pin, "metadata")? else {
            return Ok(false);
        };
        if catalogue::metadata_parent(&prior, bytes).is_none() {
            return Ok(false);
        }
        let changed = |old: &[u8]| catalogue::changed_fields(old, bytes).map_err(io::Error::other);
        let edits = changed(&prior)?;
        for id in self.file_saves_since(pin, "new", "metadata") {
            if let Some(old) = self.read(&id, "metadata")? {
                if changed(&old)? & edits != edits {
                    return Ok(false);
                }
            }
        }
        Ok(edits != 0)
    }

    pub fn retired_originals(
        &self,
        library: &str,
        local: &serde_json::Value,
    ) -> io::Result<BTreeSet<String>> {
        fn deleted(content: &serde_json::Value) -> BTreeSet<String> {
            content["cPages"]["pages"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|row| {
                    content["formatVersion"] == 2 && catalogue::deleted(row) == Some(true)
                })
                .filter_map(|row| row["id"].as_str().map(str::to_owned))
                .collect()
        }
        let mut ids = deleted(local);
        let Some(head) = self.live_head(library) else {
            return Ok(BTreeSet::new());
        };
        if ids.is_empty() {
            return Ok(ids);
        }
        let first = self.file_saves_since(&head, "new", "content").pop();
        for id in first.into_iter().chain([head]) {
            let bytes = self.read(&id, "content")?.ok_or_else(invalid)?;
            let content = serde_json::from_slice(&bytes)?;
            catalogue::document_order(&content).ok_or_else(invalid)?;
            let retired = deleted(&content);
            ids.retain(|id| retired.contains(id));
        }
        for key in &self.keys {
            ids.remove(page(key));
        }
        Ok(ids)
    }

    fn sparse(&self, pin: &str, key: &str) -> bool {
        native_ink(key)
            && ["pdf", "epub"].iter().any(|k| self.pinned_source(pin, k))
            && self.file_saves_since(pin, "new", key).is_empty()
    }

    /// First enrollment can extend a verified snapshot, never remove files.
    /// Accept added pages, first annotations and their bound images.
    /// A stopped stock inventory can also prove an independent page order.
    /// A missing page (NotFound) or photo on a listed sheet can be in
    /// transit. WouldBlock still requires verification of every present file.
    pub fn enrollment_additions(
        &self,
        pin: &str,
        stock_base: Option<&str>,
        added: &BTreeSet<&str>,
        read: impl Fn(&str) -> io::Result<Vec<u8>>,
    ) -> io::Result<bool> {
        // An earlier pin may match after a remote rename. A file already
        // saved or retired since that pin cannot count as a new addition.
        if added.iter().any(|key| self.keys.contains(*key)) {
            return Ok(false);
        }
        self.check_additions(pin, stock_base, added, read)
    }

    fn check_additions(
        &self,
        pin: &str,
        stock_base: Option<&str>,
        added: &BTreeSet<&str>,
        read: impl Fn(&str) -> io::Result<Vec<u8>>,
    ) -> io::Result<bool> {
        let old = self.read(pin, "content")?.ok_or_else(invalid)?;
        let content = read("content")?;
        let pages = crate::catalogue::document_pages(&content).map_err(io::Error::other)?;
        let mut pending = false;
        let inserted = if old == content
            || crate::catalogue::same_catalogue(&old, &content)
            || crate::catalogue::initialized_view(&old, &content).is_some()
        {
            std::collections::HashSet::new()
        } else {
            let changes = match crate::catalogue::check_catalogue(&old, &content) {
                Some(changes) => changes,
                None if stock_base.is_some() => {
                    // A legacy page list can identify the incoming files,
                    // but cannot prove an edit. Keep the entire set private.
                    pending = true;
                    let before: BTreeSet<_> = crate::catalogue::document_pages(&old)
                        .map_err(io::Error::other)?
                        .into_iter()
                        .collect();
                    crate::catalogue::PageChanges {
                        added: pages
                            .iter()
                            .filter(|id| !before.contains(*id))
                            .cloned()
                            .collect(),
                        ..Default::default()
                    }
                }
                None => return Ok(false),
            };
            if changes
                .added
                .iter()
                .any(|p| !added.contains(format!("{p}/ink").as_str()))
            {
                if stock_base.is_none() {
                    return Ok(false);
                }
                // Stock can list a new sheet before its ink arrives. Continue
                // validating present files, but never enroll a guessed blank.
                pending = true;
            }
            // An independent order or cover needs the registered catalogue.
            // A later pin can still anchor extra sheets in their existing order.
            if let Some(base) = stock_base {
                pending |= !changes.retired.is_empty();
                if !self.matches_entry(base, "content", &old) {
                    let before =
                        crate::catalogue::document_pages(&old).map_err(io::Error::other)?;
                    let retained = pages.iter().filter(|id| !changes.added.contains(*id));
                    pending |= retained.ne(before.iter());
                    if changes.added.is_empty() {
                        // A forward template pick belongs to the latest catalogue.
                        // Never rebase older ink or a restored file along with it.
                        let tip = self.live_head(&self.log.scope());
                        let forward = changes.templates_only
                            && added.is_empty()
                            && tip.as_deref() == Some(pin)
                            && self.is_confirmed(pin)
                            && self.live_range(&self.log.scope(), base, pin)
                            && !self.saw(pin, "content", &content)
                            && self.stock_template_payload(base, pin, &pages, &read)?;
                        pending |= !forward;
                    }
                }
            } else if !changes.retired.is_empty() || changes.added.is_empty() {
                return Ok(false);
            }
            changes.added
        };
        let mut extra = added.clone();
        if stock_base.is_some() && extra.remove("pagedata") {
            pending = true;
        }
        let mut missing_ink = BTreeSet::new();
        let mut missing_image = false;
        let affected: BTreeSet<_> = added.iter().map(|key| page(key)).collect();
        for page in pages.iter().filter(|p| affected.contains(p.as_str())) {
            let ink = format!("{page}/ink");
            if extra.remove(ink.as_str()) && !inserted.contains(page) && !self.sparse(pin, &ink) {
                return Ok(false);
            }
            let bytes = match read(&ink) {
                Err(e)
                    if e.kind() == io::ErrorKind::NotFound
                        && e.raw_os_error().is_none()
                        && !added.contains(ink.as_str()) =>
                {
                    missing_ink.insert(page.as_str());
                    continue;
                }
                result => result?,
            };
            let Some(images) = crate::ink::images(&bytes) else {
                return Ok(false);
            };
            for name in images {
                let asset = format!("{page}/{name}");
                if !photo(&asset) {
                    return Ok(false);
                }
                if !extra.remove(asset.as_str()) && !self.keys(pin).contains(asset.as_str()) {
                    missing_image = true;
                }
            }
        }
        if extra
            .iter()
            .any(|key| !photo(key) || !missing_ink.contains(page(key)))
        {
            return Ok(false);
        }
        if pending || missing_image || !missing_ink.is_empty() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        Ok(true)
    }

    fn stock_template_payload(
        &self,
        base: &str,
        pin: &str,
        pages: &[String],
        read: &impl Fn(&str) -> io::Result<Vec<u8>>,
    ) -> io::Result<bool> {
        let changed = self.changes(base, pin)?;
        for key in changed {
            if matches!(key.as_str(), "metadata" | "content") {
                continue;
            }
            if !native_ink(&key) || !pages.iter().any(|p| p == page(&key)) {
                return Ok(false);
            }
            match read(&key) {
                Ok(bytes) if self.verify_entry(pin, &key, &bytes)? => (),
                Ok(_) => return Ok(false),
                Err(e) if e.kind() == io::ErrorKind::NotFound && e.raw_os_error().is_none() => {
                    return Ok(false)
                }
                Err(e) => return Err(e),
            }
        }
        Ok(true)
    }

    // A delayed desktop page list can predate several note insertions.
    // A direct A -> C comparison alone cannot protect a note first seen at B.
    #[cfg(feature = "relay")]
    fn previous_pdf_list(
        &self,
        primary: &str,
        main: &str,
        sibling: &[u8],
        current: &[u8],
        published: &[u8],
    ) -> bool {
        if catalogue::installed_pdf_notes(sibling, published).is_none()
            || !self.same_pdf(primary, main)
        {
            return false;
        }
        if current == sibling {
            return true;
        }
        let installed = if current == published {
            main
        } else {
            if catalogue::installed_pdf_notes(sibling, current).is_none()
                || catalogue::installed_pdf_notes(current, published).is_none()
            {
                return false;
            }
            // Only search the history behind the installed page list.
            // As in visit_file, stock can pin this file independently.
            let basis = match self.view(primary).and_then(|v| v.files.get("content")) {
                None => self.selected(primary),
                Some(Value::At(save)) => save,
                Some(Value::Pinned(s)) => &s.tag,
                Some(_) => return false,
            };
            if !self.same_pdf(basis, main) {
                return false;
            }
            basis
        };
        self.file_saves_since(installed, "new", "content")
            .iter()
            .any(|id| self.matches_entry(id, "content", sibling) && self.same_pdf(id, main))
    }

    /// A stock sidecar is a second native observation. It can be removed
    /// only after durable publication and verification of all its resources.
    #[cfg(feature = "relay")]
    pub fn capture_siblings<'a>(
        &mut self,
        stock: &str,
        keys: impl Iterator<Item = &'a str> + Clone,
        present: impl Fn(&str) -> bool,
        read: impl Fn(&str) -> io::Result<Vec<u8>>,
        verify: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<SiblingCapture> {
        use SiblingCapture::*;
        let writer = crate::relay::Relay::sibling_writer(stock);
        let main = self.log.tag();
        let primary = self.head(stock).ok_or_else(stale)?;
        if self.state.copies[stock].provenance != Provenance::Stock {
            return Err(stale());
        }
        let current = self.read(&primary, "content")?.ok_or_else(stale)?;
        let published = self.read(&main, "content")?.ok_or_else(stale)?;
        let pages = catalogue::document_pages(&current).map_err(io::Error::other)?;
        let mut changes = BTreeMap::new();
        let mut incomplete = false;
        let mut conflict = false;
        let mut affected = BTreeSet::new();
        let old = self.head(&writer).unwrap_or_else(|| main.clone());
        for key in keys {
            let bytes = read(key)?;
            if native_ink(key) {
                let id = page(key);
                if !crate::ink::framed(&bytes) {
                    return Err(invalid());
                }
                if !pages.iter().any(|p| p == id)
                    || catalogue::same_background(&current, &published, std::iter::once(id))
                        .is_err()
                    || !present(key)
                        && (!self.sparse(&primary, key)
                            || self.head(&writer).is_none() && !self.sparse(&main, key))
                {
                    conflict = true
                }
                affected.insert(id);
                for image in crate::ink::images(&bytes).ok_or_else(invalid)? {
                    if !catalogue::valid_asset_filename(&image) {
                        return Err(invalid());
                    }
                    let asset = format!("{id}/{image}");
                    match self.read(&main, &asset)? {
                        Some(saved) if present(&asset) && saved == read(&asset)? => (),
                        None if present(&asset) => {
                            let bytes = read(&asset)?;
                            if !catalogue::valid_image(&image, &bytes) {
                                return Err(invalid());
                            }
                            changes.insert(asset, bytes);
                        }
                        _ => incomplete = true,
                    }
                }
            } else if key == "metadata" {
                let prior = self.read(&main, key)?.ok_or_else(invalid)?;
                conflict |= !catalogue::matching_listing(&prior, &bytes).ok_or_else(invalid)?;
            } else if key == "content" {
                if !catalogue::same_catalogue(&published, &bytes) {
                    // Stock may leave its pre-upgrade page list beside the
                    // new one, including after a crash between install and
                    // cleanup. Never publish that echo as a second edit.
                    if self.previous_pdf_list(&primary, &main, &bytes, &current, &published) {
                        continue;
                    }
                    let delta =
                        catalogue::check_catalogue(&published, &bytes).ok_or_else(invalid)?;
                    conflict |= current != published
                        || !delta.added.is_empty()
                        || !delta.retired.is_empty();
                }
            } else {
                return Err(invalid());
            }
            if !self.verify_entry(&old, key, &bytes)? && !self.verify_entry(&main, key, &bytes)? {
                changes.insert(key.to_owned(), bytes);
            }
        }
        if conflict {
            verify()?;
            return Ok(Pending);
        }
        if !changes.is_empty() {
            if self.head(&writer).is_none() {
                if !self.fully_confirmed() {
                    return Ok(Pending);
                }
                self.attach(&writer, Provenance::Stock, Some(&main))?
            }
            self.capture(&writer, changes.into_iter().map(Ok), verify)?;
            return Ok(Captured);
        }
        verify()?;
        if incomplete
            || !self.fully_confirmed()
            || affected
                .iter()
                .any(|page| self.check_page(&main, page).is_err())
            || !self.pending_keys().is_empty()
        {
            return Ok(Captured);
        }
        Ok(Merged(main))
    }

    /// Two offline devices may register the same document under independent
    /// keys. Match the full initial inventory and carry every later local
    /// observation across once, even after an interrupted transfer.
    pub fn enroll_from(
        &mut self,
        writer: &str,
        pin: &str,
        listed: &str,
        prior: &Self,
        old: &str,
    ) -> io::Result<()> {
        self.check_root()?;
        prior.check_root()?;
        let source = prior.state.copies.get(old).ok_or_else(stale)?;
        if source.pending.is_some()
            || prior.state.copies.len() != 1
            || !self.live_range(&self.log.scope(), pin, listed)
            || !self.is_confirmed(listed)
            || prior.log.scope() == self.log.scope()
        {
            return Err(stale());
        }
        let first = prior.initial().ok_or_else(stale)?;
        let original = prior.enrollment_keys(first)?;
        let read = |id: &str, key: &str| prior.read(id, key)?.ok_or_else(stale);
        let selected = match self.attached(writer) {
            Some(pin) => pin.to_owned(),
            None => self
                .enrollment_point(
                    pin,
                    listed,
                    original
                        .iter()
                        .map(|k| Ok((k.to_string(), read(first, k)?))),
                )?
                .unwrap_or(pin)
                .to_owned(),
        };
        if !self.live_range(&self.log.scope(), pin, &selected)
            || !self.live_range(&self.log.scope(), &selected, listed)
        {
            return Err(stale());
        }
        let mut target = self.enrollment_keys(&selected)?;
        target.retain(|key| {
            !catalogue::private_file(key)
                && (original.contains(key) || !self.local_backup(&selected, key))
        });
        if ["document", "metadata", "content"]
            .iter()
            .any(|k| !target.contains(k))
        {
            return Err(stale());
        }
        let added: BTreeSet<_> = original.difference(&target).copied().collect();
        if !added.is_empty()
            && !self.check_additions(&selected, None, &added, |k| read(first, k))?
        {
            return Err(stale());
        }
        let mut missing: BTreeSet<_> = target
            .difference(&original)
            .map(|k| k.to_string())
            .collect();
        let mut independent = BTreeSet::new();
        for key in &original {
            let bytes = read(first, key)?;
            if self.verify_entry(&selected, key, &bytes)? {
                continue;
            }
            let valid = if added.contains(key) {
                match key.split_once('/') {
                    Some((_, "ink")) => crate::ink::framed(&bytes),
                    Some((_, name)) => catalogue::valid_image(name, &bytes),
                    None => false,
                }
            } else {
                (*key == "content" && !added.is_empty())
                    || self.independent_file(&selected, key, &bytes)?
            };
            if !valid {
                return Err(stale());
            }
            independent.insert(key.to_string());
        }
        let mut saves = vec![(first, independent)];
        if !missing.is_empty() {
            let absent = missing.iter().map(String::as_str).collect();
            if !prior.check_additions(first, None, &absent, |k| {
                self.read(&selected, k)?.ok_or_else(stale)
            })? {
                return Err(stale());
            }
        }
        let filling: BTreeSet<_> = missing.iter().map(|k| page(k).to_owned()).collect();
        if saves[0].1.iter().any(|k| filling.contains(page(k))) {
            return Err(stale());
        }
        for id in prior.ids().skip(1) {
            let mut changes = BTreeSet::new();
            for k in prior.log.changed(id).map_err(io::Error::other)? {
                if k.starts_with("native/") && prior.local_metadata_keys(id)?.contains(k.as_str()) {
                    continue;
                }
                let bytes = read(id, &k)?;
                if missing.remove(&k) {
                    if !self.verify_entry(&selected, &k, &bytes)? {
                        return Err(stale());
                    }
                } else {
                    if !missing.is_empty()
                        && (filling.contains(page(&k))
                            || !prior.independent_file(first, &k, &bytes)? && !photo(&k))
                    {
                        return Err(stale());
                    }
                    changes.insert(k);
                }
            }
            saves.push((id.as_str(), changes));
        }
        if !missing.is_empty() {
            return Err(stale());
        }
        let mode = if source.provenance == Provenance::Stock {
            Provenance::Stock
        } else {
            Provenance::Import
        };
        self.attach(writer, mode, Some(&selected))?;
        let start = match &self.state.copies[writer].transferred {
            Some((scope, last)) if *scope == prior.log.scope() => {
                saves
                    .iter()
                    .position(|(id, _)| *id == last)
                    .ok_or_else(stale)?
                    + 1
            }
            Some(_) => return Err(stale()),
            None => 0,
        };
        for (id, changes) in saves.into_iter().skip(start) {
            let input = changes.into_iter().map(|k| Ok((k.clone(), read(id, &k)?)));
            self.capture(writer, input, || prior.check_root())?;
            self.state.copies.get_mut(writer).unwrap().transferred =
                Some((prior.log.scope(), id.into()));
            self.commit()?;
        }
        Ok(())
    }
}

#[test]
fn enrollment_reads_each_unchanged_source_and_photo_once_per_search() -> io::Result<()> {
    let home = tempfile::tempdir()?;
    let open = || Journal::open(home.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
    let mut log = open()?;
    let photo = "00000000-0000-4000-8000-000000000001/image.png";
    let inputs = || {
        [
            ("pdf", vec![9; 256 << 10]),
            (photo, vec![8; 96 << 10]),
            ("api/version", vec![0]),
        ]
    };
    let mut initial = Batch::default();
    for (k, v) in inputs() {
        initial.put(k.to_owned(), None, Some(v)).unwrap();
    }
    let first = log.publish("edit", initial)?;
    let (packet, objects) = log.package(&first)?;
    let expected = (objects.len(), objects.values().map(Vec::len).sum::<usize>());
    assert_eq!(expected, (2, 360_530));
    let mut tip = first.clone();
    for n in 1..12 {
        let mut change = Batch::default();
        change
            .put("api/version".into(), Some(vec![n - 1]), Some(vec![n]))
            .unwrap();
        tip = log.publish("edit", change)?;
    }
    let find = |journal: &Journal| {
        journal
            .enrollment_point(
                &first,
                &tip,
                inputs().into_iter().map(|(k, v)| Ok((k.into(), v))),
            )
            .map(|pin| pin.map(str::to_owned))
    };
    assert!(find(&log).is_err(), "unconfirmed tips cannot enroll");
    log.confirm(&log.inventory())?;
    drop(log);
    let reopened = open()?;
    for _ in 0..2 {
        storage::FETCHES.set((0, 0));
        assert_eq!(find(&reopened)?.as_ref(), Some(&first));
        let (reads, bytes) = storage::FETCHES.get();
        eprintln!("12-version enrollment read {reads} encrypted objects, {bytes} bytes");
        assert_eq!((reads, bytes), expected);
    }
    for id in packet.objects {
        let file = home.path().join(format!("object-{id}"));
        let mut broken = objects[&id].clone();
        broken[41] ^= 1;
        fs::write(&file, broken)?;
        assert!(find(&reopened).is_err());
        fs::remove_file(&file)?;
        assert!(find(&reopened).is_err());
        fs::write(&file, &objects[&id])?;
        assert_eq!(find(&reopened)?.as_ref(), Some(&first));
    }
    Ok(())
}

#[test]
fn enrollment_selects_a_whole_signed_observation_when_external_files_change() -> io::Result<()> {
    let home = tempfile::tempdir()?;
    let mut log = Journal::open(home.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let file = |byte| vec![byte; 64 << 10];
    let mut initial = Batch::default();
    initial.put("api/a".into(), None, Some(file(1))).unwrap();
    initial.put("api/b".into(), None, Some(file(2))).unwrap();
    let first = log.publish("edit", initial)?;
    let mut change = |key: &str, old, new| {
        let mut batch = Batch::default();
        batch
            .put(key.into(), Some(file(old)), Some(file(new)))
            .unwrap();
        log.publish("edit", batch)
    };
    let middle = change("api/b", 2, 3)?;
    let tip = change("api/a", 1, 4)?;
    log.confirm(&log.inventory())?;
    let find = |a, b| {
        log.enrollment_point(
            &first,
            &tip,
            [("api/a", a), ("api/b", b)]
                .into_iter()
                .map(|(key, byte)| Ok((key.to_owned(), file(byte)))),
        )
    };
    assert_eq!(find(1, 2)?, Some(first.as_str()));
    assert_eq!(find(1, 3)?, Some(middle.as_str()));
    assert_eq!(find(4, 3)?, Some(tip.as_str()));
    // A2 and B1 never coexisted. Search all three candidates, then keep
    // the existing newest fallback and its actual B2 for reconciliation.
    storage::FETCHES.set((0, 0));
    let fallback = find(4, 2)?.unwrap();
    assert_eq!(storage::FETCHES.get().0, 4);
    assert_eq!(fallback, tip);
    assert_eq!(log.read(fallback, "api/b")?, Some(file(3)));
    Ok(())
}
