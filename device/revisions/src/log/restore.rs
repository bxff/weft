use super::*;
#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = performance, js_name = mark)]
    fn lab_fresh_append_mark(name: &str);
}


#[cfg(test)]
thread_local! {
    static FRESH_APPEND_RECONCILES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static CHECKED_APPEND_RECONCILES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static RAW_PREFIX_RECONCILES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

impl Log {
    // A sparse native delta cannot follow a held file. Match the exact
    // signed file the editor observed, never a later incoming tip.
    fn held_source(&self, key: &str, observed: &[Have], before: &[u8]) -> Option<(HeldInk, bool)> {
        let path = self.paths.get(key)?;
        let have = Some(observed);
        if !path.values().rev().any(|v| {
            v.visible(have)
                && match &v.data {
                    Change::Opaque(..) | Change::Pending(..) => true,
                    Change::Native(edit) => edit.may_split(before),
                    Change::Converted(_, edit) => edit.original() == Some(before),
                    _ => false,
                }
        }) {
            return None;
        }
        let scope = self.paper_scope(have).ok()?;
        let active = scope.for_key(key).or(have);
        let mut selected = path.values().rev().filter(|v| v.visible(active));
        let latest = selected.next()?;
        let digest: [u8; 32] = Sha256::digest(before).into();
        let held = match &latest.data {
            // The observed bytes may be the union of several signed pens,
            // so the last assignment alone need not have their digest.
            Change::Opaque(..) if ink::retained_page(before) => HeldInk::Retained,
            Change::Native(edit)
                if edit.original() == Some(before) && edit.split_original().is_some() =>
            {
                HeldInk::Retained
            }
            Change::Converted(_, edit)
                if edit.original() == Some(before) && ink::held_replacement(before) =>
            {
                HeldInk::Replacement
            }
            Change::Pending(patch) if patch.after == digest => HeldInk::Replacement,
            Change::Opaque(_, file) if file.digest() == digest => {
                let mut repeated = true;
                let mut retained = false;
                let prior = selected.find(|v| {
                    if let Change::Opaque(_, file) = &v.data {
                        retained |= file.retained(self).is_some_and(ink::retained_page);
                        repeated &= file.digest() == digest;
                        v.imported.is_some() || matches!(v.data, Change::Opaque(None, _))
                    } else {
                        true
                    }
                });
                if repeated
                    && matches!(prior.map(|v| &v.data), Some(Change::Pending(patch)) if patch.after == digest)
                {
                    HeldInk::Replacement
                } else if retained
                    || matches!(
                        prior.map(|v| &v.data),
                        Some(Change::Native(edit)) if edit.split_original().is_some()
                    )
                {
                    HeldInk::Retained
                } else if ink::unattached_ink(before) {
                    HeldInk::Orphan
                } else {
                    return None;
                }
            }
            _ => return None,
        };
        match self.view(key, have).ok()? {
            delta::Cached::Opaque(f) if f.digest() == digest => Some((held, false)),
            // A witnessed occupied layer is displayable but still needs
            // exact replacement semantics for every subsequent edit.
            delta::Cached::Original(raw, _)
                if (matches!(latest.data, Change::Pending(_))
                    || matches!(held, HeldInk::Retained))
                    && raw == before =>
            {
                // Previously held stock returns keep their original bytes
                // for old checkpoints. The next save can use a native delta.
                if matches!(latest.data, Change::Opaque(Some(_), _))
                    && !ink::retired_erasures(before)
                    && path
                        .values()
                        .rev()
                        .filter(|v| v.visible(active))
                        .skip(1)
                        .take_while(|v| matches!(v.data, Change::Opaque(..)))
                        .any(|v| {
                            matches!(&v.data, Change::Opaque(_, f)
                            if f.retained(self).is_some_and(ink::retired_erasures))
                        })
                {
                    return None;
                }
                Some((held, matches!(held, HeldInk::Retained)))
            }
            _ => None,
        }
    }

    /// Derive editable label/shape consequences from the same native page
    /// the user edited. Never infer an erasure from a missing raw record.
    pub(super) fn follow_lines(&self, batch: &mut Batch, observed: &[Have]) -> R<BTreeMap<String, shapes::Update>> {
        // An import receipt records that we have the archived draft. Its
        // bindings are absent from the Main page the editor actually saw.
        let main = (!self.archived.is_empty())
            .then(|| missing(observed, &self.archived))
            .transpose()?;
        let observed = main.as_deref().unwrap_or(observed);
        // Only the complete current view may reuse the cached bindings.
        // An earlier pin from another tab still needs its own selection.
        let current_view = batch.named_draft.is_none()
            && main.is_none()
            && self.waiting.is_empty()
            && observed == self.index.have;
        let mut shapes = vec![];
        let mut prepared = BTreeMap::new();
        for (key, (prior, next)) in &batch.entries {
            let (Some(page), Some(before), Some(after)) = (key.strip_suffix("/ink"), prior, next)
            else {
                continue;
            };
            let mut retired = None;
            if let Some((held, original)) = self.held_source(key, observed, before) {
                if original {
                    retired = ink::retired_edit(before, after);
                    if let Some(full) = retired.as_mut().and_then(|edit| edit.conversion.take()) {
                        // The signed replacement contains the exact new tablet file;
                        // only its separately proven predecessor had retired rows.
                        batch.captured_ink.insert(
                            key.clone(),
                            Change::Converted(Sha256::digest(before).into(), full),
                        );
                    }
                }
                batch.held_ink.insert(key.clone(), held);
            }
            let overlay = format!("{page}/overlay");
            if batch.force.contains(&overlay) || !self.paths.contains_key(&overlay) {
                continue;
            }
            // A multi-selection can erase native strokes and remove another
            // browser object in the same gesture. Reconcile the inherited
            // bindings in that edit, leaving fresh browser renders alone.
            let edited = match batch.entries.get(&overlay) {
                Some((_, None)) => continue,
                Some((_, Some(value))) => Some(value.as_slice()),
                None => None,
            };
            let Some(current) = self
                .view(&overlay, (!current_view).then_some(observed))?
                .bytes(self, |_| Err(MISSING))?
            else {
                continue;
            };
            let ordinary;
            let (before, merged) = if let Some(checked) = &retired {
                (checked.before.as_slice(), &checked.next)
            } else {
                let Some(old) = ink::native_changes(None, before) else {
                    continue;
                };
                let Some(edit) = ink::native_changes(Some(before), after) else {
                    continue;
                };
                if edit.is_empty() {
                    continue;
                }
                let Some(merged) = ink::apply_borrowed(None, &[&old, &edit]) else {
                    continue;
                };
                if !batch.held_ink.contains_key(key) {
                    batch.captured_ink.insert(key.clone(), Change::Native(edit));
                }
                ordinary = merged;
                (before.as_slice(), &ordinary)
            };
            let fresh_append = (|| {
                let edited = edited?;
                // Keep mixed/forced edits, held originals and old selections
                // on the full native reconciliation path.
                if !current_view
                    || retired.is_some()
                    || batch.held_ink.contains_key(key)
                    || !batch.force.is_empty()
                    || batch.entries.len() != 2
                    || batch.entries.get(&overlay).and_then(|(old, _)| old.as_deref())
                        != Some(current.as_slice())
                {
                    return None;
                }
                let (old_run, next_run) = {
                    let cache = self.cache.borrow();
                    let row = cache.get(key)?;
                    let delta::Cached::Page(page) = &row.value else {
                        return None;
                    };
                    if page.page() != before {
                        return None;
                    }
                    let run = row.pen_run?;
                    let next = merged.extended_pen_run(before, run);
                    (run, next?)
                };
                // Resolve the exact paper selection before locking the
                // drawing cache. Never populate a certificate here.
                if let Some(checked) = self.paper_scope(None).ok().and_then(|paper| {
                    self.drawing.checked_fresh_append(
                        &overlay, self.paths.get(&overlay)?, paper.for_key(&overlay),
                        &current, edited, old_run, next_run,
                    )
                }) {
                    #[cfg(test)]
                    CHECKED_APPEND_RECONCILES.set(CHECKED_APPEND_RECONCILES.get() + 1);
                    #[cfg(target_arch = "wasm32")]
                    lab_fresh_append_mark("weft-lab:overlay-checked-prior");
                    if checked.used_raw_prefix() {
                        #[cfg(test)]
                        RAW_PREFIX_RECONCILES.set(RAW_PREFIX_RECONCILES.get() + 1);
                        #[cfg(target_arch = "wasm32")]
                        lab_fresh_append_mark("weft-lab:overlay-raw-prefix");
                    }
                    return Some(checked);
                }
                let result = crate::overlay::reconcile_fresh_append(&current, edited, old_run, next_run);
                result
            })();
            #[cfg(target_arch = "wasm32")]
            if fresh_append.is_some() {
                lab_fresh_append_mark("weft-lab:overlay-fresh-append");
            }
            if let Some(fast) = fresh_append {
                #[cfg(test)]
                {
                    FRESH_APPEND_RECONCILES.set(FRESH_APPEND_RECONCILES.get() + 1);
                    let (old, next) = fast.parsed();
                    let (reference, parsed) =
                        crate::overlay::reconcile_edit_with_validated(before, merged.page(), &current, edited)
                            .expect("fresh append must pass full reconciliation");
                    let (old_ref, next_ref) = parsed.expect("full reconciliation must preserve explicit sheet");
                    assert_eq!(reference, edited.expect("explicit fresh append"));
                    assert_eq!(serde_json::to_vec(old).unwrap(), serde_json::to_vec(&old_ref).unwrap());
                    assert_eq!(serde_json::to_vec(next).unwrap(), serde_json::to_vec(&next_ref).unwrap());
                }
                let update = shapes::Update::capture_fresh_append(fast)?;
                #[cfg(test)]
                assert!(update == shapes::Update::capture(Some(&current), edited.expect("explicit fresh append"), false)?);
                prepared.insert(overlay, update);
                continue;
            }
            if let Some((adjusted, validated)) =
                crate::overlay::reconcile_edit_with_validated(before, merged.page(), &current, edited)
            {
                if adjusted != edited.unwrap_or(&current) {
                    shapes.push((overlay, current, adjusted));
                } else if let Some((old, new)) = validated {
                    // The observed signed sheet and the explicit Batch old
                    // bytes must be identical. A stale pin gets the normal path.
                    if batch.entries.get(&overlay).and_then(|(old, _)| old.as_deref()) == Some(current.as_slice()) {
                        let update=shapes::Update::capture_validated(old,new)?;
                        #[cfg(test)]
                        assert!(update == shapes::Update::capture(Some(&current),&adjusted,false)?);
                        prepared.insert(overlay,update);
                    }
                }
            } else if edited.is_some() {
                return Err(INVALID);
            }
        }
        for key in batch.captured_ink.keys() {
            batch.entries.remove(key);
        }
        for (key, before, after) in shapes {
            batch.entries.remove(&key);
            batch.put(key, Some(before), Some(after))?;
        }
        Ok(prepared)
    }

    // A restore allocates fresh IDs and leaves erasures in the file. Equal
    // bytes cannot identify a repeat. Use its exact target, then check for
    // other work on this page, including earlier-dated offline arrivals.
    pub fn already_restored(&self, current: &str, version: &str, page: &str) -> R<bool> {
        if !crate::catalogue::uuid(page) {
            return Err(INVALID);
        }
        let have = self.selection(current)?;
        let target = self.selection(version)?;
        let mut edits = self.timeline.iter().rev().filter(|(rank, entry)| {
            rank.in_set(&have)
                && entry.named_draft.is_none()
                && entry
                    .changed
                    .iter()
                    .any(|name| name.split_once('/').is_some_and(|(id, _)| id == page))
        });
        let Some((_, entry)) = edits.next() else {
            return Ok(false);
        };
        let Some(Intent::Restore(at)) = &entry.intent else {
            return Ok(false);
        };
        // A Main pin and a migrated draft can cover the same receipts.
        // Only the latter displays the archived edits. Its legacy alias
        // and signed commitment are equivalent.
        let archive = |id: &str| {
            self.receipt(id)
                .ok()
                .filter(|r| r.named_draft.is_some())
                .map(|r| &r.id)
        };
        Ok(at.have == target
            && archive(&at.tag) == archive(version)
            && edits.all(|(rank, _)| rank.in_set(&entry.seen)))
    }

    // History compares the same two in-memory pages as restore. A reader
    // can drop retired erase rows without changing the visible page. This
    // comparison is never a checkpoint, peer agreement or identity proof.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub fn matching_ink(&self, current: &str, version: &str, page: &str) -> R<bool> {
        if !crate::catalogue::uuid(page) {
            return Err(INVALID);
        }
        let key = format!("{page}/ink");
        let a = self.view(&key, self.selected(current)?.as_deref())?;
        let b = self.view(&key, self.selected(version)?.as_deref())?;
        if !a.present() || !b.present() {
            return Ok(a.present() == b.present());
        }
        if a.hash()? == b.hash()? {
            return Ok(true);
        }
        use delta::Cached::{Original, Page};
        let same = match (&a, &b) {
            (Original(raw, _), Page(clean)) | (Page(clean), Original(raw, _)) => {
                ink::import_retired_erases(raw).as_deref() == Some(clean.page())
            }
            (Original(a, _), Original(b, _)) => {
                let left = ink::import_retired_erases(a);
                let right = ink::import_retired_erases(b);
                left.as_deref().unwrap_or(a) == right.as_deref().unwrap_or(b)
            }
            _ => false,
        };
        Ok(same)
    }

    /// Restore one page by adding erasures and fresh records. Never move
    /// the notebook cursor backwards or clear unsent edits on unrelated pages.
    pub fn restore(
        &self,
        version: &str,
        page: &str,
        mut fetch: impl FnMut(&str) -> R<Vec<u8>>,
    ) -> R<Batch> {
        if !crate::catalogue::uuid(page) {
            return Err(INVALID);
        }
        let have = self.selection(version)?;
        let tag = if self.receipt(version).is_ok_and(|r| r.named_draft.is_some()) {
            version.to_owned()
        } else {
            self.fingerprint(&have)?
        };
        let mut annotation = false;
        for background in ["pdf", "epub"] {
            let source = self.file_hash("", background)?;
            if source != self.file_hash(version, background)? {
                return Err("The source document changed");
            }
            annotation |= source.is_some();
        }
        match (
            self.read("", "content", &mut fetch)?,
            self.read(version, "content", &mut fetch)?,
        ) {
            (None, None) => (),
            (Some(now), Some(old)) => {
                crate::catalogue::same_background(&old, &now, std::iter::once(page))?
            }
            _ => return Err("Page is no longer present"),
        }
        if self.already_restored("", version, page)? {
            return Ok(Batch::default());
        }
        let mut changes = Batch {
            intent: Some(Intent::Restore(Fork {
                stream: self.scope(),
                tag,
                have,
            })),
            ..Batch::default()
        };
        let key = format!("{page}/ink");
        // A held replacement may look valid on its own. Only a selected
        // original may use the tablet's verified projection for authoring.
        // Keep the exact signed predecessor for capture and later replay.
        let mut selected = |pin: &str| -> R<_> {
            let have = self.selected(pin)?;
            match self.view(&key, have.as_deref())? {
                delta::Cached::Original(raw, _) => {
                    let clean = ink::import_retired_erases(&raw);
                    Ok((Some(raw), clean, false))
                }
                view => Ok((
                    view.bytes(self, &mut fetch)?,
                    None,
                    matches!(view, delta::Cached::Opaque(_)),
                )),
            }
        };
        let (current, live_page, held) = selected("")?;
        let (target, prior_page, prior_held) = selected(version)?;
        if (held && prior_page.is_some()) || (prior_held && live_page.is_some()) {
            return Err(UNREADABLE);
        }
        let before = live_page.as_deref().or(current.as_deref());
        let goal = prior_page.as_deref().or(target.as_deref());
        let blank = ink::empty_page(page).ok_or(INVALID)?;
        let desired = goal.unwrap_or(&blank);
        let mut mapping = BTreeMap::new();
        if before != goal {
            let live = before.unwrap_or(&blank);
            // Live property assignments use a private writer bound to the
            // exact edit. Recreated records must be stable across other edits.
            let desired_hash = ink::native_hash(desired).ok_or(UNREADABLE)?;
            let author: [u8; 16] = Sha256::new()
                .chain_update(b"weft/restore/3")
                .chain_update(self.vault.scope)
                .chain_update(page)
                .chain_update(ink::native_hash(live).ok_or(UNREADABLE)?)
                .chain_update(desired_hash)
                .finalize()[..16]
                .try_into()
                .unwrap();
            // A private draft and its original page share a lineage.
            let source = Sha256::new()
                .chain_update(
                    self.basis()
                        .map(|b| b.stream.clone())
                        .unwrap_or_else(|| self.scope()),
                )
                .chain_update(page)
                .chain_update(desired_hash)
                .finalize()
                .into();
            let absent = (annotation && (current.is_none() || target.is_none()))
                .then_some(current.is_none());
            let (after, aliases) =
                ink::recorded_restore(live, desired, author, source, absent).ok_or(UNREADABLE)?;
            // Fresh IDs can make formerly separate literals contiguous.
            // Check the final restore before recording any changes.
            if !ink::tablet_text_compatible(&after) {
                return Err("The tablet cannot safely reopen this restored text");
            }
            changes.put(key, current, Some(after))?;
            mapping = aliases;
        }
        let key = format!("{page}/overlay");
        let old = self.read("", &key, &mut fetch)?;
        let target = self
            .read(version, &key, &mut fetch)?
            .map(|bytes| crate::overlay::restore_refs(&bytes, &mapping).ok_or(UNREADABLE))
            .transpose()?;
        if target != old || !mapping.is_empty() {
            changes.resolve(key, old, target)?;
        }
        // Keep the original asset bytes available to old history, and link
        // only resources actually needed by this restored page.
        for file in ink::images(desired).ok_or(UNREADABLE)? {
            if !crate::catalogue::valid_asset_filename(&file) {
                return Err(INVALID);
            }
            let name = format!("{page}/{file}");
            if self.file_hash(version, &name)?.is_none() {
                return Err(MISSING);
            }
            if self.file_hash(version, &name)? == self.file_hash("", &name)? {
                continue;
            }
            let bytes = self.read(version, &name, &mut fetch)?.ok_or(MISSING)?;
            if !crate::catalogue::valid_image(&file, &bytes) {
                return Err(INVALID);
            }
            changes.put(name.clone(), self.read("", &name, &mut fetch)?, Some(bytes))?;
        }
        Ok(changes)
    }
}

#[test]
fn current_and_historical_erases_use_the_overlay_the_writer_saw() -> R<()> {
    let mut log = Log::new(Vault::new(&[3; 16], &[4; 32])?);
    let page = "10000000-1111-4111-8111-111111111111";
    let ink = format!("{page}/ink");
    let overlay = format!("{page}/overlay");
    let original = include_bytes!("../../../../fixtures/ferrari-bridge-real-page.rm").to_vec();
    let pen = ink::live_lines(&original)
        .unwrap()
        .into_keys()
        .min()
        .unwrap();
    let label = serde_json::json!({"shapes":[{
        "shapeId":"title","kind":"text","props":{"text":"X"},
        "x":1,"y":2,"rotation":0,"version":{"actor":"a","ts":1},
        "state":"live","renderRevision":"c",
        "rendered":[{"partKey":"glyph:0","sourceLength":1,"contentHash":"b",
          "items":[{"authorUuid":ink::uuid_string(pen.0),"clock":pen.1}]}]
    }]})
    .to_string()
    .into_bytes();
    let mut first = Batch::default();
    first.put(ink.clone(), None, Some(original.clone()))?;
    first.put(overlay.clone(), None, Some(label.clone()))?;
    let initial = log.prepare(WriteContext::new(&[8; 32], 1, (0, 0), 1, 0), "edit", first)?;
    log.receive(&initial.save, &initial.objects)?;
    let seen = log.index.have.clone();
    let mut after = original.clone();
    ink::retire_lines(&mut after, [pen].into()).unwrap();
    let mut erase = Batch::default();
    erase.put(ink.clone(), Some(original.clone()), Some(after.clone()))?;

    // Erasing the title must remove its inherited binding too.
    let name = format!("page-{page}/name");
    erase.put(name.clone(), None, Some(b"Title".to_vec()))?;
    let mut live = erase.clone();
    log.cache.borrow_mut().clear();
    log.follow_lines(&mut live, &seen)?;
    assert!(log.cache.borrow().contains_key(&overlay));
    assert!(live.entries.contains_key(&overlay));
    let expected = ink::native_changes(Some(&original), &after).unwrap();
    assert!(live.captured_ink.get(&ink) == Some(&Change::Native(expected)));
    assert!(!live.entries.contains_key(&ink));
    let published = log.prepare(
        WriteContext::new(&[7; 32], 1, (0, 0), 2, 0),
        "edit",
        erase.clone(),
    )?;
    let mut peer = log.clone();
    peer.receive(&published.save, &published.objects)?;
    assert_eq!(
        peer.read("", &name, |_| Err(MISSING))?,
        Some(b"Title".to_vec())
    );

    // Another tab has since removed the binding. A delayed pen save must
    // still follow the original label, even with the latest view cached.
    let mut remove = Batch::default();
    remove.put(overlay.clone(), Some(label), None)?;
    let next = log.prepare(WriteContext::new(&[9; 32], 1, (0, 0), 2, 0), "edit", remove)?;
    log.receive(&next.save, &next.objects)?;
    log.view(&overlay, None)?;
    let mut stale = erase.clone();
    log.follow_lines(&mut stale, &seen)?;
    assert_eq!(live.entries, stale.entries);
    assert!(live.captured_ink == stale.captured_ink);
    log.follow_lines(&mut erase, &log.index.have)?;
    assert!(!erase.entries.contains_key(&overlay));
    Ok(())
}


// Same controller exports as the existing dense native oracle. This is
// intentionally opt-in, since the generated fixture is not checked in.
#[test]
#[ignore]
fn actual_dense_fresh_append_reconciles_through_signed_current_cache() -> R<()> {
    dense_fresh_append_fixture(false)
}

// A deliberately constructed prefix workload: canonical signed old bytes
// plus fresh rows from the controller exports. This is not evidence that
// the unmodified browser's actual full JSON has the same lexical prefix.
#[test]
#[ignore]
fn actual_dense_canonical_prefix_uses_raw_tail_proof() -> R<()> {
    dense_fresh_append_fixture(true)
}

#[cfg(test)]
fn dense_fresh_append_fixture(canonical_prefix: bool) -> R<()> {
    let mut log = Log::new(Vault::new(&[3; 16], &[4; 32])?);
    let page = "10000000-1111-4111-8111-111111111111";
    let ink = format!("{page}/ink");
    let overlay = format!("{page}/overlay");
    let root = std::path::PathBuf::from(std::env::var_os("WEFT_DENSE_APPEND_FIXTURES")
        .expect("set WEFT_DENSE_APPEND_FIXTURES to generated synthetic controller snapshots"));
    let mut previous = None;
    FRESH_APPEND_RECONCILES.set(0);
    CHECKED_APPEND_RECONCILES.set(0);
    RAW_PREFIX_RECONCILES.set(0);
    for (index, n) in std::iter::once(0).chain((748..=1100).step_by(22)).enumerate() {
        let current = (
            std::fs::read(root.join(format!("{n}.rm"))).unwrap(),
            std::fs::read(root.join(format!("{n}.json"))).unwrap(),
        );
        let mut batch = Batch::default();
        let prev: Option<&(Vec<u8>, Vec<u8>)> = previous.as_ref();
        batch.put(ink.clone(), prev.map(|v| v.0.clone()), Some(current.0.clone()))?;
        let edited = if canonical_prefix && index >= 2 {
            let prior = &prev.expect("earlier accepted page").1;
            let old = crate::overlay::Overlay::read(Some(prior)).ok_or(INVALID)?;
            let next = crate::overlay::Overlay::read(Some(&current.1)).ok_or(INVALID)?;
            let ids: std::collections::HashSet<_> = old.shapes.iter().map(|s| s.id.as_str()).collect();
            let fresh: Vec<_> = next.shapes.iter().filter(|s| !ids.contains(s.id.as_str())).collect();
            assert_eq!(fresh.len(), 22);
            let mut edited = prior.strip_suffix(b"]}").expect("canonical prior").to_vec();
            for row in fresh {
                edited.push(b',');
                edited.extend_from_slice(&serde_json::to_vec(row).unwrap());
            }
            edited.extend_from_slice(b"]}");
            // The constructed spelling must produce exactly the same
            // ordinary signed records as the actual controller export.
            assert!(shapes::Update::capture(Some(prior), &edited, false)?
                == shapes::Update::capture(Some(prior), &current.1, false)?);
            edited
        } else {
            current.1.clone()
        };
        batch.put(overlay.clone(), prev.map(|v| v.1.clone()), Some(edited))?;
        let seed = [8; 32];
        let packet = log.prepare(
            WriteContext::new(&seed, index as u64 + 1, log.clock(), index as u64 + 1, 0),
            "edit", batch,
        )?;
        log.receive(&packet.save, &packet.objects)?;
        // Unix's incremental serializer deliberately clears this proof;
        // exercise a normal cold accepted read (as WASM does) on each
        // iteration instead. Never warm the certificate via prepare.
        log.drawing.evict_for_append_test();
        log.cache.borrow_mut().remove(&overlay);
        // Force the same ordinary current projection as the browser read.
        let prior_ink = log.read("", &ink, |_| Err(MISSING))?.ok_or(MISSING)?;
        assert_eq!(prior_ink.as_slice(), current.0.as_slice());
        let prior_overlay = log.read("", &overlay, |_| Err(MISSING))?.ok_or(MISSING)?;
        // A browser captures the exact canonical signed overlay it read,
        // not necessarily the previous submitted JSON spelling.
        previous = Some((prior_ink, prior_overlay));
    }
    assert!(FRESH_APPEND_RECONCILES.get() >= 10, "dense append proof must actually be exercised: {} hits", FRESH_APPEND_RECONCILES.get());
    assert!(CHECKED_APPEND_RECONCILES.get() >= 10, "ordinary accepted reads must exercise cached prior proof: {} hits", CHECKED_APPEND_RECONCILES.get());
    if canonical_prefix {
        assert!(RAW_PREFIX_RECONCILES.get() >= 10, "constructed canonical prefix must exercise raw tail proof: {} hits", RAW_PREFIX_RECONCILES.get());
    } else {
        eprintln!("unmodified fixture raw-prefix hits: {}", RAW_PREFIX_RECONCILES.get());
    }
    Ok(())
}
