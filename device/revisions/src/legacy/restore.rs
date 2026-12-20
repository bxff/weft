//! A v2 packet selects a verified complete page, including after a restore.
//! A v3 native observation alone cannot express the disappearance of a
//! record. Convert those selections to signed edits of their own parent.
use super::*;
use ink::Portable;
use std::rc::Rc;

type Aliases = BTreeMap<Portable, Portable>;

#[derive(Default, Clone)]
struct Projection {
    ids: Rc<Aliases>,
    // Only newly recovered opaque selections need a digest-checked
    // replacement. Previously signed opaque transitions stay unchanged.
    held: bool,
}

#[derive(Default)]
pub(super) struct Pages {
    // A rewritten page can include new tombstones without needing
    // aliases. Many later edits share one mapping.
    projected: BTreeMap<String, BTreeMap<String, Projection>>,
}

impl Pages {
    fn projection(&self, old: &History, tip: &str, key: &str) -> Option<Projection> {
        if self.projected.is_empty() {
            return None;
        }
        let owner = old.file_saves_since(tip, ROOT, key).next()?;
        self.projected.get(owner)?.get(key).cloned()
    }

    pub(super) fn bindings(&self, old: &History, tip: &str, key: &str) -> Option<Rc<Aliases>> {
        Some(self.projection(old, tip, key)?.ids)
    }

    pub(super) fn capture(
        &mut self,
        input: &Importer,
        log: &Log,
        id: &str,
        previous: &str,
        batch: &mut Batch,
    ) -> Result3<()> {
        let old = &input.original;
        let entry = &old.entries[id];
        let h = &entry.header;
        let groups = entry
            .files
            .keys()
            .filter_map(|k| {
                k.strip_suffix("/ink")
                    .or_else(|| k.strip_suffix("/overlay"))
            })
            .collect::<BTreeSet<_>>();
        for group in groups {
            let key = format!("{group}/ink");
            let projection = self.projection(old, previous, &key);
            let clean = projection.is_none();
            let Projection {
                ids: prior,
                mut held,
            } = projection.unwrap_or_default();
            let mut ids = prior.clone();
            if let Some(file) = entry.files.get(&key) {
                let mut before = input.read(previous, &key)?;
                let mut after = input.read(id, &key)?;
                // A verified append on an unchanged ancestry cannot have
                // dropped a record. Avoid replaying the preceding notebook
                // for every ordinary pen append.
                let mut verified = None;
                if clean && file.appended && h.action == Action::Edit {
                    if let (Some(old), Some(next)) = (&before, &after) {
                        if next.starts_with(old) {
                            verified = ink::native_changes(Some(old), next);
                        }
                    }
                }
                // An inherited checkpoint may itself contain replacements.
                // Reuse those identities, including the source's erasures,
                // so publishing a writer cannot draw each stroke twice.
                let inherited = matches!(h.action, Action::Merge | Action::Adopt)
                    && file.value == old.version(&h.source, &key);
                if inherited || before.is_some() && verified.is_none() {
                    let mut recovered = held;
                    let mut covered = None;
                    before = selected(log, previous, &key, before, &mut recovered)?;
                    if inherited {
                        let source = self.projection(old, &h.source, &key).unwrap_or_default();
                        recovered |= source.held;
                        ids = source.ids;
                        after = selected(log, &h.source, &key, after, &mut recovered)?;
                    } else if let (Some(live), Some(next)) = (&before, &mut after) {
                        if !ids.is_empty() {
                            if let Some(bound) = ink::rebind_snapshot(next, &ids) {
                                *next = bound;
                            } else if ink::native_changes(Some(live), next).is_none() {
                                ids = Rc::default();
                            } else if ink::unattached_ink(next) {
                                recovered = true;
                            } else {
                                // Only previously rejected edits can take this path.
                                // Keep all accepted native and opaque receipts intact.
                                if recovered || h.action != Action::Edit {
                                    return Err(INVALID);
                                }
                                let (projected, pen) =
                                    ink::covered_tail(next, &ids).ok_or(INVALID)?;
                                let overlay = format!("{group}/overlay");
                                let raw = input.read(id, &overlay)?;
                                crate::overlay::excludes_pen(raw.as_deref(), pen, Some(&projected))
                                    .ok_or(INVALID)?;
                                let prior = input.read(previous, &overlay)?;
                                crate::overlay::excludes_pen(prior.as_deref(), pen, None)
                                    .ok_or(INVALID)?;
                                *next = ink::rebind_snapshot(&projected, &ids).ok_or(INVALID)?;
                                covered = Some((pen, raw));
                            }
                        }
                    } else {
                        ids = Rc::default();
                    }
                    if let Some(target) = &mut after {
                        if let Some(live) = &before {
                            if live != target {
                                // Always preserve a previously successful replay, including
                                // its original opaque fallback and any rebound identities.
                                if !recovered {
                                    match replay(&old.vault, group, live, target) {
                                        Ok(Replay::Direct(edit)) => verified = Some(edit),
                                        Ok(Replay::Opaque) => (),
                                        Ok(Replay::Restore(page, remap)) => {
                                            compose(&mut ids, remap);
                                            *target = page;
                                        }
                                        Err(INVALID)
                                            if file.appended
                                                && h.action == Action::Edit
                                                && !ids.is_empty()
                                                && covered.is_none() =>
                                        {
                                            let raw = input.read(id, &key)?.ok_or(INVALID)?;
                                            if ink::unattached_ink(&raw)
                                                || ink::unattached_ink(live)
                                            {
                                                recovered = true;
                                            } else {
                                                let parent =
                                                    input.read(previous, &key)?.ok_or(INVALID)?;
                                                let cp = log.archived_ink(previous, &key)?;
                                                if cp.page() != live {
                                                    return Err(INVALID);
                                                }
                                                let (edit, page, pen, replacement) =
                                                    ink::append_projected(&parent, &raw, &cp, &ids)
                                                        .ok_or(INVALID)?;
                                                let overlay = format!("{group}/overlay");
                                                let next = input.read(id, &overlay)?;
                                                let previous = input.read(previous, &overlay)?;
                                                crate::overlay::excludes_pen(
                                                    previous.as_deref(),
                                                    pen,
                                                    None,
                                                )
                                                .ok_or(INVALID)?;
                                                if replacement != pen {
                                                    crate::overlay::excludes_pen(
                                                        previous.as_deref(),
                                                        replacement,
                                                        None,
                                                    )
                                                    .ok_or(INVALID)?;
                                                    crate::overlay::excludes_pen(
                                                        next.as_deref(),
                                                        pen,
                                                        None,
                                                    )
                                                    .ok_or(INVALID)?;
                                                    crate::overlay::excludes_pen(
                                                        next.as_deref(),
                                                        replacement,
                                                        None,
                                                    )
                                                    .ok_or(INVALID)?;
                                                    Rc::make_mut(&mut ids).insert(pen, replacement);
                                                }
                                                covered = Some((replacement, next));
                                                verified = Some(edit);
                                                *target = page;
                                            }
                                        }
                                        Err(INVALID) => recovered = true,
                                        Err(error) => return Err(error),
                                    }
                                }
                                if recovered {
                                    // Test the authenticated file, not an alias rewrite.
                                    let original = if !inherited && !ids.is_empty() {
                                        input.read(id, &key)?
                                    } else {
                                        None
                                    };
                                    held =
                                        ink::unattached_ink(original.as_deref().unwrap_or(target));
                                    if held {
                                        if let Some(raw) = original {
                                            *target = raw;
                                            ids = Rc::default();
                                        }
                                    } else if !ink::unattached_ink(live) {
                                        return Err(INVALID);
                                    }
                                    batch.hold_ink(&key)?;
                                }
                            }
                        }
                        if let Some((pen, raw)) = covered {
                            if let Some(bytes) = raw {
                                let bound =
                                    crate::overlay::restore_refs(&bytes, &ids).ok_or(INVALID)?;
                                crate::overlay::excludes_pen(Some(&bound), pen, Some(target))
                                    .ok_or(INVALID)?;
                            }
                            // A repeated or equivalent overlay update can be a no-op.
                            // Require even the previous signed claims to remain sound.
                            let overlay = format!("{group}/overlay");
                            let selected = log.read(previous, &overlay, |_| Err(INVALID))?;
                            crate::overlay::excludes_pen(selected.as_deref(), pen, Some(target))
                                .ok_or(INVALID)?;
                        }
                        self.projected.entry(id.into()).or_default().insert(
                            key.clone(),
                            Projection {
                                ids: ids.clone(),
                                held,
                            },
                        );
                    }
                }
                if let Some(edit) = verified.filter(|_| before != after) {
                    batch.import_ink(key, edit)?;
                } else {
                    batch.put(key, before, after)?;
                }
            }
            let overlay = format!("{group}/overlay");
            if entry.files.contains_key(&overlay) || ids != prior {
                let bound = |tip: &str, map: &Aliases| {
                    input
                        .read(tip, &overlay)?
                        .map(|bytes| {
                            if map.is_empty() {
                                Ok(bytes)
                            } else {
                                crate::overlay::restore_refs(&bytes, map).ok_or(INVALID)
                            }
                        })
                        .transpose()
                };
                let before = bound(previous, &prior)?;
                let after = bound(id, &ids)?;
                if before != after
                    && (h.action == Action::Restore
                        || ids != prior
                        || omitted_binding(before.as_deref(), after.as_deref())?)
                {
                    batch.resolve(overlay, before, after)?;
                } else {
                    batch.put(overlay, before, after)?;
                }
            }
        }
        Ok(())
    }
}

// A v2 restore could select an older overlay with neither the current
// shape nor a deletion stamp. Its adoption or implicit publication must
// also carry that explicit choice. Ordinary style edits stay field-wise.
fn omitted_binding(before: Option<&[u8]>, after: Option<&[u8]>) -> Result3<bool> {
    let (Some(before), Some(after)) = (before, after) else {
        return Ok(false);
    };
    let old = crate::overlay::Overlay::read(Some(before)).ok_or(INVALID)?;
    let next = crate::overlay::Overlay::read(Some(after)).ok_or(INVALID)?;
    let kept = next
        .shapes
        .iter()
        .map(|shape| &shape.id)
        .collect::<BTreeSet<_>>();
    Ok(old
        .shapes
        .iter()
        .any(|s| !kept.contains(&s.id) && old.tombstones.get(&s.id) == next.tombstones.get(&s.id)))
}

fn compose(ids: &mut Rc<Aliases>, mut remap: Aliases) {
    if remap.is_empty() {
        return;
    }
    let ids = Rc::make_mut(ids);
    for mark in ids.values_mut() {
        if let Some(next) = remap.remove(mark) {
            *mark = next;
        }
    }
    ids.extend(remap);
}

fn selected(
    log: &Log,
    tip: &str,
    key: &str,
    raw: Option<Vec<u8>>,
    recovered: &mut bool,
) -> Result3<Option<Vec<u8>>> {
    let Some(bytes) = raw else { return Ok(None) };
    log.read_archived(tip, key, &bytes, recovered).or_else(|e| {
        // An opaque page may already have been handed to the caller as
        // encrypted chunks. Its authenticated original is still available.
        if log.file_hash(tip, key)? == Some(hex::encode(Sha256::digest(&bytes))) {
            Ok(Some(bytes))
        } else {
            Err(e)
        }
    })
}

enum Replay {
    Direct(ink::NativeChange),
    Restore(Vec<u8>, Aliases),
    Opaque,
}

fn replay(vault: &Vault, group: &str, live: &[u8], desired: &[u8]) -> Result3<Replay> {
    let (Some(initial), Some(edit)) = (
        ink::native_changes(None, live),
        ink::native_changes(Some(live), desired),
    ) else {
        // Carry unrecognized bytes verbatim. The ordinary v3 opaque-file
        // guard holds them and authenticates any subsequent conversion.
        return Ok(Replay::Opaque);
    };
    // Preserve newly allocated IDs, just as a normal edit would. Then
    // explicitly retire any missing records and revive tombstoned ones.
    let inputs = [initial, edit];
    let joined = ink::identity_apply(&inputs);
    let [initial, edit] = inputs;
    drop(initial);
    let desired_view = ink::native_changes(None, desired)
        .and_then(|page| ink::identity_apply(&[page]))
        .ok_or(INVALID)?;
    // Structural equality includes the movement, retirement and text
    // evidence. Equal checkpoints have identical signed hash inputs.
    // Avoid serializing and hashing both large pages on direct replay.
    if joined.as_ref() == Some(&desired_view) {
        return Ok(Replay::Direct(edit));
    }
    let target = desired_view.normalized_hash();
    drop(desired_view);
    if let Some(page) = &joined {
        if page.normalized_hash() == target {
            return Ok(Replay::Direct(edit));
        }
    }
    drop(edit);
    // Match Log::restore. Equivalent choices by two writers must revive
    // each deleted stroke only once, including before publication.
    let author = Sha256::new()
        .chain_update(b"weft/restore/3")
        .chain_update(vault.scope)
        .chain_update(group)
        .chain_update(ink::identity_hash(live).ok_or(INVALID)?)
        .chain_update(target)
        .finalize()[..16]
        .try_into()
        .unwrap();
    joined
        .and_then(|page| ink::import_snapshot(page.page(), desired, author))
        .or_else(|| ink::import_snapshot(live, desired, author))
        .map(|(page, remap)| Replay::Restore(page, remap))
        .ok_or(INVALID)
}
