//! An explicit branch imports a frozen selection without copying its assets.
//! A publication makes the original edits visible in the recipient's History
//! under one new save. Repeating that publication does not mint new marks.
use super::*;
use hmac::{Hmac, Mac};

pub(super) fn attest(
    key: &[u8; 32],
    stream: &str,
    writer: &str,
    seq: u64,
    digest: &[u8; 32],
) -> [u8; 32] {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("fixed length");
    mac.update(b"weft/public-projection/3");
    mac.update(stream.as_bytes());
    mac.update(writer.as_bytes());
    mac.update(&seq.to_be_bytes());
    mac.update(digest);
    mac.finalize().into_bytes().into()
}

impl Log {
    /// An inventory describes coverage only. Archive visibility is a
    /// separate property of a signed historical save. Reuse that save's
    /// commitment for a frozen archive instead of aliasing the Main tag.
    pub fn freeze(&mut self, version: &str) -> R<Fork> {
        let have = self.selection(version)?;
        let tag = if let Some(r) = self
            .receipt(version)
            .ok()
            .filter(|r| r.named_draft.is_some())
        {
            r.id.clone()
        } else {
            self.fingerprint(&have)?
        };
        self.remember(&tag, &have)?;
        Ok(Fork {
            stream: self.scope(),
            tag,
            have,
        })
    }

    pub fn fork(&self, version: &str) -> R<Batch> {
        if self.timeline.is_empty() || self.fork.is_some() {
            return Err(INVALID);
        }
        let have = self.selection(version)?;
        let tag = if let Some(r) = self
            .receipt(version)
            .ok()
            .filter(|r| r.named_draft.is_some())
        {
            r.id.clone()
        } else {
            self.fingerprint(&have)?
        };
        if !self.complete(&have) {
            return Err(MISSING);
        }
        Ok(Batch {
            fork: Some(Fork {
                stream: self.scope(),
                tag,
                have,
            }),
            observed_clock: self.clock,
            ..Batch::default()
        })
    }
    pub fn basis(&self) -> Option<&Fork> {
        self.fork.as_ref().map(|(_, fork)| fork)
    }

    /// Link exactly the inputs named by the fork, including any formerly
    /// missing ranges. A later refresh of Main cannot change this selection.
    pub fn link(&mut self, main: &Self) -> R<()> {
        let basis = self.basis().ok_or(INVALID)?.clone();
        let archive = main
            .receipt(&basis.tag)
            .is_ok_and(|r| r.named_draft.is_some());
        if basis.stream != main.scope()
            || !main.complete(&basis.have)
            || if archive {
                main.selection(&basis.tag)? != basis.have
            } else {
                main.fingerprint(&basis.have)? != basis.tag
            }
        {
            return Err(MISSING);
        }
        if main.prefix.is_some() {
            return Err(HISTORY);
        }
        if self.linked.is_some() {
            return Ok(());
        }
        // The pin includes receipts from archived imports. Their private
        // paper assignments are visible only when the fork names that draft.
        let domain = if archive {
            basis.have.clone()
        } else {
            missing(&basis.have, &main.archived)?
        };
        let visible = main.paper_scope(Some(&domain))?;
        for (name, path) in &main.paths {
            let selection = visible.for_key(name).unwrap_or(&domain);
            // Linked rows lose their Main publication receipts. Check the
            // selected lifetime before dropping that evidence.
            if path
                .values()
                .any(|v| matches!(v.data, Change::ArchiveAppend(..)) && v.visible(Some(selection)))
            {
                main.view(name, Some(&domain))?;
            }
            if path
                .values()
                .any(|v| matches!(v.data, Change::Opaque(..)) && v.visible(Some(selection)))
            {
                if let Ok(delta::Cached::Original(raw, _)) = main.view(name, Some(&domain)) {
                    if ink::retained_page(&raw) {
                        self.linked_retained.insert(name.clone(), raw.into());
                    }
                }
            }
            for (at, entry) in path {
                if entry.archive && !archive || !entry.visible(Some(selection)) {
                    continue;
                }
                let identity = (at.stream.clone(), at.writer.clone(), at.seq);
                let proof = main.origins.get(&identity).ok_or(INVALID)?;
                if self.origins.get(&identity).is_some_and(|r| r != proof) {
                    return Err(REUSE);
                }
                self.origins.insert(identity, proof.clone());
                if let Some(c) = entry.data.chunks() {
                    self.inherited_assets.extend(c.ids.iter().cloned());
                }
                self.paths.entry(name.clone()).or_default().insert(
                    at.clone(),
                    Located {
                        publications: BTreeSet::new(),
                        data: match &entry.data {
                            Change::Fields(f)
                                if name == "content" && visible.layout.contains_key(at) =>
                            {
                                Change::Fields(f.authors_only())
                            }
                            _ => entry.data.clone(),
                        },
                        archive: false,
                        imported: entry.imported.clone(),
                        checked_pen: Default::default(),
                    },
                );
            }
        }
        self.linked = Some(main.vault.clone());
        self.page_order.take();
        self.paper.take();
        self.point_groups = None;
        self.photos.take();
        self.backups.take();
        self.cache.get_mut().clear();
        Ok(())
    }

    pub(super) fn complete(&self, have: &[Have]) -> bool {
        missing(have, &self.index.have).is_ok_and(|gaps| gaps.is_empty())
            && self.timeline.iter().all(|(at, event)| {
                !at.in_set(have) || missing(&event.seen, have).is_ok_and(|gaps| gaps.is_empty())
            })
    }

    /// Mark an owner's public state projection. A reader possessing only
    /// the public link cannot manufacture this attribution.
    pub fn mark_projection(&self, batch: &mut Batch) -> R<()> {
        batch.observed_clock = batch.observed_clock.max(self.clock);
        // The owner publishes the visible shapes in this audience. Never
        // infer or include private tombstones to explain an omitted shape.
        batch.force.extend(
            batch
                .entries
                .keys()
                .filter(|key| key.ends_with("/overlay"))
                .cloned(),
        );
        batch.owner = Some((self.vault.keys[0].check, self.projection_digest()?));
        Ok(())
    }

    pub(super) fn projected_by(&self, source: &Self, at: &Rank) -> bool {
        source.timeline.get(at).is_some_and(|receipt| {
            receipt.kind == "project"
                && receipt.owner.is_some_and(|(proof, digest)| {
                    proof
                        == attest(
                            &self.vault.keys[0].check,
                            &at.stream,
                            &at.writer,
                            at.seq,
                            &digest,
                        )
                })
        })
    }

    fn inclusion_scope(
        &self,
        source: &Self,
        have: &[Have],
        guest: bool,
    ) -> R<(Vec<Have>, std::sync::Arc<paper::Scope>)> {
        let domain = missing(have, &source.archived)?;
        if guest {
            return Ok((guest::matching(self, source, &domain)?, Default::default()));
        }
        let visible = source.paper_scope(Some(&domain))?;
        Ok((domain, visible))
    }

    /// Collect the smallest independent set of edits needed to update the
    /// target. Flatten previous publications, preserving each original rank.
    pub fn include(
        &self,
        batch: &mut Batch,
        source: &Self,
        version: &str,
        guest: bool,
        mut fetch: impl FnMut(&str) -> R<Vec<u8>>,
    ) -> R<()> {
        batch.check_destination(&self.vault)?;
        if self.scope() == source.scope() || self.prefix.is_some() || source.prefix.is_some() {
            return Err(HISTORY);
        }
        if !guest
            && self.basis().is_none_or(|f| f.stream != source.scope())
            && source.basis().is_none_or(|f| f.stream != self.scope())
        {
            return Err(INVALID);
        }
        let have = source.selection(version)?;
        if !source.complete(&have) {
            return Err(MISSING);
        }
        let public = if guest {
            let content = self.read("", "content", |_| Err(MISSING))?.ok_or(MISSING)?;
            Some(
                crate::catalogue::document_pages(&content)?
                    .into_iter()
                    .collect::<BTreeSet<_>>(),
            )
        } else {
            None
        };
        let mut forwarded: BTreeMap<Rank, Contribution> = BTreeMap::new();
        // An interrupted include must not leave unreferenced objects in the batch.
        let mut transferred = BTreeMap::new();
        let mut layout = batch.layout_authors.clone();
        let mut staged = delta::Assets {
            known: batch.staged.known.clone(),
            objects: Objects::new(),
        };
        let (domain, visible) = self.inclusion_scope(source, &have, guest)?;
        let recipient = (!guest).then(|| self.paper_scope(None)).transpose()?;
        let mut checked = BTreeSet::new();
        for (name, path) in &source.paths {
            let selection = visible.for_key(name).unwrap_or(&domain);
            for (at, v) in path {
                if v.archive || v.publications.is_empty() || at.stream == self.scope() {
                    continue;
                }
                if !v.visible(Some(selection)) {
                    // This fork may have inherited the old marks before a
                    // late retirement separated them on the source. Omitting
                    // them now does not retract that earlier publication.
                    if v.visible(Some(&domain))
                        && self.paths.get(name).is_some_and(|p| p.contains_key(at))
                    {
                        return Err("Review the previously published page layout");
                    }
                    continue;
                }
                if name == "content" && visible.layout.contains_key(at) {
                    let Change::Fields(f) = &v.data else {
                        return Err(INVALID);
                    };
                    if guest {
                        return Err(INVALID);
                    }
                    // An earlier review may already have published this
                    // decision. Do not turn a new layout into its consent.
                    if self
                        .paths
                        .get(name)
                        .and_then(|p| p.get(at))
                        .is_some_and(|v| v.data == Change::Fields(f.clone()))
                    {
                        return Err("Review the previously published page layout");
                    }
                    match &mut layout {
                        Some(known) => known.use_authors(f),
                        None => layout = Some(f.authors_only()),
                    }
                    continue;
                }
                let identity = (at.stream.clone(), at.writer.clone(), at.seq);
                let (clock, commitment) = source.origins.get(&identity).ok_or(INVALID)?;
                if let Some(prior) = self.origins.get(&identity) {
                    if *clock != prior.0 || *commitment != prior.1 {
                        return Err(REUSE);
                    }
                    continue;
                }
                // A new fork must link the original import receipt directly.
                if matches!(v.data, Change::ArchiveAppend(..)) {
                    return Err(RESTORED_PAGE);
                }
                // Every annotation uses its ink lifetime. A linked draft
                // can have a reset which is hidden on Main, or vice versa.
                if let (Some(target), Some(page)) = (&recipient, paper::annotation(name)) {
                    if checked.insert(page) {
                        let ink = format!("{page}/ink");
                        let here = target.for_key(&ink);
                        let there = Some(selection);
                        if self.unshared_restart(&ink, here, source, there)
                            || source.unshared_restart(&ink, there, self, here)
                        {
                            return Err(RESTORED_PAGE);
                        }
                    }
                }
                if let Some(pages) = public.as_ref() {
                    if self.projected_by(source, at) {
                        continue;
                    }
                    if at.stream != source.scope()
                        || v.publications.len() != 1
                        || !v.publications.contains(at)
                    {
                        return Err(INVALID);
                    }
                    let receipt = source.timeline.get(at).ok_or(INVALID)?;
                    if !matches!(receipt.kind.as_str(), "edit" | "undo" | "redo") {
                        return Err("Unrecognized public edit");
                    }
                    let (page, file) = name.split_once('/').ok_or(INVALID)?;
                    if !pages.contains(page) {
                        return Err("The shared page is no longer available");
                    }
                    match (file, &v.data) {
                        ("ink", Change::Native(_))
                        | ("overlay", Change::Shapes(_) | Change::Remove) => (),
                        (_, Change::File(_)) if crate::catalogue::valid_asset_filename(file) => {
                            let raw = source.read(&receipt.id, name, &mut fetch)?.ok_or(INVALID)?;
                            if !crate::catalogue::valid_image(file, &raw) {
                                return Err(INVALID);
                            }
                        }
                        _ => return Err("Public edits must belong to an existing page"),
                    }
                } else if !shareable(name) {
                    continue;
                }
                let entry = forwarded.entry(at.clone()).or_insert_with(|| Contribution {
                    at: at.clone(),
                    commitment: commitment.clone(),
                    edits: Edits::new(),
                });
                let checked;
                let change = if guest {
                    checked = guest::checked(self, source, name, at, &v.data)?;
                    &checked
                } else {
                    &v.data
                };
                let data =
                    change.rewrap(source, self, &mut staged, &mut transferred, &mut fetch)?;
                entry.edits.insert(name.clone(), data);
            }
        }
        batch.observed_clock = batch.observed_clock.max(source.clock);
        if !forwarded.is_empty() {
            batch.destination = Some(self.vault.keys.last().unwrap().id);
        }
        batch.layout_authors = layout;
        batch.staged.known = staged.known;
        batch.staged.objects.extend(staged.objects);
        batch.inherited.extend(forwarded.into_values());
        Ok(())
    }

    // A recovery depends on its exact signed predecessor. Never turn an
    // opaque or unverified page into a public picture.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub(crate) fn preview_ink(&self, version: &str, key: &str) -> R<Vec<u8>> {
        let have = self.selected(version)?;
        let delta::Cached::Original(raw, digest) = self.view(key, have.as_deref())? else {
            return Err(UNREADABLE);
        };
        let last = self
            .paths
            .get(key)
            .and_then(|path| path.values().rev().find(|v| v.visible(have.as_deref())));
        if !matches!(last.map(|v| &v.data), Some(Change::Pending(p)) if p.after == digest) {
            return Err(UNREADABLE);
        }
        ink::recovered_preview(&raw).ok_or(UNREADABLE)
    }

    pub fn read_objects(&self, version: &str, key: &str) -> R<Vec<String>> {
        let have = self.selected(version)?;
        match self.view(key, have.as_deref())? {
            delta::Cached::File(delta::File::External(c))
            | delta::Cached::Opaque(delta::File::External(c)) => Ok(c.ids),
            _ => Ok(vec![]),
        }
    }
    pub fn file_hash(&self, version: &str, key: &str) -> R<Option<String>> {
        let selected = self.selected(version)?;
        let value = self.view(key, selected.as_deref())?;
        if !value.present() {
            return Ok(None);
        }
        Ok(Some(hex::encode(value.hash()?)))
    }

    pub fn forwarded(&self, source: &Self, version: &str, guest: bool) -> R<Vec<String>> {
        let have = source.selection(version)?;
        let mut ids = BTreeSet::new();
        let (domain, visible) = self.inclusion_scope(source, &have, guest)?;
        for (name, path) in &source.paths {
            let selection = visible.for_key(name).unwrap_or(&domain);
            if !shareable(name) {
                continue;
            }
            for (rank, v) in path {
                if !v.visible(Some(selection))
                    || v.archive
                    || v.publications.is_empty()
                    || self.origins.contains_key(&(
                        rank.stream.clone(),
                        rank.writer.clone(),
                        rank.seq,
                    ))
                    || guest && self.projected_by(source, rank)
                {
                    continue;
                }
                ids.extend(v.data.refs().iter().cloned());
            }
        }
        Ok(ids.into_iter().collect())
    }
}

fn shareable(name: &str) -> bool {
    matches!(name, "pdf" | "epub" | "content" | "templates" | "pagedata")
        || crate::catalogue::named_page(name).is_some()
        || name.split_once('/').is_some_and(|(id, n)| {
            crate::catalogue::uuid(id)
                && (matches!(n, "ink" | "overlay") || crate::catalogue::valid_asset_filename(n))
        })
}
