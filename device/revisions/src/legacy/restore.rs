//! A v2 packet selects a verified complete page, including after a restore.
//! A v3 native observation alone cannot express the disappearance of a
//! record. Convert those selections to signed edits of their own parent.
use super::*;
use crate::overlay::{Overlay, RetiredClaims};
use ink::Portable;
use std::rc::Rc;

type Aliases = BTreeMap<Portable, Portable>;

#[derive(Default, Clone)]
struct Projection {
    ids: Rc<Aliases>,
    // Only descendants of an assignment that could not be emitted by
    // the original converter may choose a shorter equivalent encoding.
    recovered_selection: bool,
    // The last clean selection just before this run of covered pens.
    // The released importer could never accept multiple such frames.
    covered: Option<Coverage>,
    // Only newly recovered opaque selections need a digest-checked
    // replacement. Previously signed opaque transitions stay unchanged.
    held: bool,
    // Verified byte continuation of an otherwise unreadable conversion.
    // Only valid on this exact file assignment, never on a sibling cut.
    pending: Option<[u8; 32]>,
}

#[derive(Default)]
pub(super) struct Pages {
    // A rewritten page can include new tombstones without needing
    // aliases. Many later edits share one mapping.
    projected: BTreeMap<String, BTreeMap<String, Projection>>,
    // Follow the save that supplied each overlay, even across pen-only
    // edits. Independent archives or sibling branches cannot inherit it.
    detached: BTreeMap<String, BTreeMap<String, Rc<RetiredClaims>>>,
    // The raw assignment owns the proof, but later native saves can
    // independently remap the surviving strokes. Bind on each use.
    glyphs: BTreeMap<String, BTreeMap<String, Rc<CoveredGlyph>>>,
}

struct CoveredGlyph {
    bytes: Vec<u8>,
    pens: BTreeSet<Portable>,
    layer: Portable,
    // Only the signed checkpoint at this redraw can certify a missing
    // direct identity. Later ink must still have the same retired alias.
    missing: Aliases,
}

#[derive(Clone)]
struct Coverage {
    first: Portable,
    earlier: Rc<str>,
    multiple: bool,
}

impl CoveredGlyph {
    fn capture(
        older: &[u8],
        raw: &[u8],
        before: &[u8],
        after: &[u8],
        signed: &[u8],
        aliases: &Aliases,
    ) -> Option<Self> {
        let (projected, pens) = ink::covered_tail(raw, &BTreeMap::new(), older)?;
        let (bytes, suffix) = crate::overlay::covered_redraw(before, after, &projected, &pens)?;
        let layer = ink::covered_glyph(older, raw, &pens, &suffix, signed, aliases)?;
        Some(Self {
            bytes,
            pens,
            layer,
            missing: Aliases::new(),
        })
    }

    // Presentation edits and unrelated shapes retain the same raw
    // binding. Carry only its proven rendering, never the old page.
    fn repeat(&self, before: &[u8], after: &[u8]) -> Option<Self> {
        let old = Overlay::read(Some(before))?;
        let mut next = Overlay::read(Some(after))?;
        let prior = old
            .shapes
            .iter()
            .find(|s| s.projections(|p| !self.pens.contains(&p)).is_none())?;
        let new = next.shapes.iter_mut().find(|s| s.id == prior.id)?;
        if !new.same_projection(prior)
            || old.tombstones.get(&prior.id) != next.tombstones.get(&prior.id)
        {
            return None;
        }
        let repaired = Overlay::read(Some(&self.bytes))?
            .shapes
            .into_iter()
            .find(|s| s.id == prior.id)?;
        new.data["rendered"] = repaired.data["rendered"].clone();
        new.data["state"] = "detached".into();
        new.data["renderRevision"] = "".into();
        let bytes = serde_json::to_vec(&next).ok()?;
        crate::overlay::excludes_pens(Some(&bytes), &self.pens, None, None)?;
        Some(Self {
            bytes,
            pens: self.pens.clone(),
            layer: self.layer,
            missing: self.missing.clone(),
        })
    }

    fn certify(
        &mut self,
        ink: &[u8],
        aliases: &Aliases,
        checkpoint: impl FnOnce() -> Result3<ink::NativeCheckpoint>,
    ) -> Result3<()> {
        let ids = self.pens.iter().copied().collect();
        let gone = ink::erased_pen_layers(ink, &ids).ok_or(INVALID)?;
        let mut missing = Aliases::new();
        for &id in &self.pens {
            if !gone.contains_key(&id) {
                missing.insert(id, *aliases.get(&id).ok_or(INVALID)?);
            }
        }
        if !missing.is_empty() {
            let signed = checkpoint()?;
            if signed.page() != ink {
                return Err(INVALID);
            }
            signed.explicit_alias_erases(&missing).ok_or(INVALID)?;
        }
        self.missing = missing;
        Ok(())
    }

    fn check(&self, ink: &[u8], aliases: &Aliases) -> Option<()> {
        if !self.missing.is_empty() {
            ink::vacant_covered_pens(ink, &self.missing, aliases)?;
        }
        let mut ids = self
            .pens
            .iter()
            .copied()
            .collect::<std::collections::HashSet<_>>();
        ids.extend(self.pens.iter().filter_map(|id| aliases.get(id).copied()));
        let gone = ink::erased_pen_layers(ink, &ids)?;
        let lines = ink::live_lines(ink)?;
        let origins = ink::live_line_origins(ink)?;
        (!aliases.values().any(|p| self.pens.contains(p))
            && ids.iter().all(|p| {
                (gone.get(p) == Some(&self.layer) || self.missing.contains_key(p))
                    && !lines.contains_key(p)
            })
            && !origins.values().any(|p| ids.contains(p)))
        .then_some(())
    }
}

#[cfg(test)]
pub(super) fn check_signed_glyph(
    older: &[u8],
    covered: &[u8],
    before: &[u8],
    after: &[u8],
    live: ink::NativeCheckpoint,
    signed: ink::NativeCheckpoint,
) {
    let aliases = (16..=19)
        .map(|clock| (([1; 16], clock), ([2; 16], clock + 25)))
        .collect::<Aliases>();
    let ink = signed.page();
    let capture = |prior| CoveredGlyph::capture(prior, covered, before, after, ink, &aliases);
    assert!(capture(covered).is_none());
    let mut cut = capture(older).unwrap();
    assert!(cut.check(ink, &aliases).is_none());
    assert!(cut
        .certify(ink, &Aliases::new(), || Ok(signed.clone()))
        .is_err());
    assert!(cut.certify(ink, &aliases, || Err(INVALID)).is_err());
    assert!(cut.certify(ink, &aliases, || Ok(live.clone())).is_err());
    assert!(cut.check(ink, &aliases).is_none());
    cut.certify(ink, &aliases, || Ok(signed.clone())).unwrap();
    assert_eq!(cut.missing, aliases);
    assert!(cut.check(ink, &aliases).is_some());
    assert!(cut.check(live.page(), &aliases).is_none());
    let repeated = cut.repeat(after, after).unwrap();
    assert!(repeated.check(ink, &aliases).is_some());
    let original = ([1; 16], 16);
    let bound = aliases[&original];
    for (id, to) in [
        (original, ([2; 16], 42)),
        (([1; 16], 99), bound),
        (bound, ([2; 16], 80)),
    ] {
        let mut invalid = aliases.clone();
        invalid.insert(id, to);
        assert!(cut.check(ink, &invalid).is_none());
    }
    cut.layer.1 += 1;
    assert!(cut.check(ink, &aliases).is_none());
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
            let overlay = format!("{group}/overlay");
            let previous_glyph = self.glyphs.get(&overlay).and_then(|owners| {
                old.file_saves_since(previous, ROOT, &overlay)
                    .next()
                    .and_then(|owner| owners.get(owner))
                    .cloned()
            });
            let mut glyph = previous_glyph
                .clone()
                .filter(|_| old.version(previous, &overlay) == old.version(id, &overlay));
            let projection = self.projection(old, previous, &key);
            let clean = projection.is_none();
            let Projection {
                ids: prior,
                mut recovered_selection,
                covered: run,
                mut held,
                mut pending,
            } = projection.unwrap_or_default();
            let mut ids = prior.clone();
            let mut coverage = None;
            if let Some(file) = entry.files.get(&key) {
                let mut before = input.read(previous, &key)?;
                let mut after = input.read(id, &key)?;
                // A verified append on an unchanged ancestry cannot have
                // dropped a record. Avoid replaying the preceding notebook
                // for every ordinary pen append.
                let mut verified = None;
                let mut restarted = false;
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
                    let mut cleaned = None;
                    let checkpoint;
                    if let Some(digest) =
                        pending.filter(|_| !inherited && ids.is_empty() && h.action == Action::Edit)
                    {
                        // This importer issued and received the preceding signed
                        // replacement. Check the exact v2 assignment instead of
                        // replaying thousands of predecessors for each stroke.
                        if before
                            .as_deref()
                            .map(|raw| <[u8; 32]>::from(Sha256::digest(raw)))
                            != Some(digest)
                        {
                            return Err(INVALID);
                        }
                        checkpoint = None;
                    } else {
                        (before, checkpoint) =
                            selected(log, previous, &key, before, &mut recovered)?;
                    }
                    let mut replacement = pending.is_some()
                        || recovered
                            && !held
                            && before.as_deref().is_some_and(ink::held_replacement);
                    // Only a projected append may need the very same native
                    // checkpoint. Let every other path release it immediately.
                    let checkpoint = checkpoint.filter(|_| {
                        file.appended && h.action == Action::Edit && !ids.is_empty() && !recovered
                    });
                    if inherited {
                        let source = self.projection(old, &h.source, &key).unwrap_or_default();
                        recovered |= source.held;
                        recovered_selection = source.recovered_selection;
                        ids = source.ids;
                        after = selected(log, &h.source, &key, after, &mut recovered)?.0;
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
                                let (projected, pens) =
                                    ink::covered_tail(next, &ids, live).ok_or(INVALID)?;
                                if !entry.files.contains_key(&overlay) {
                                    let targets = ids.values().collect::<BTreeSet<_>>();
                                    let first = *pens
                                        .iter()
                                        .find(|p| !targets.contains(p))
                                        .ok_or(INVALID)?;
                                    let earlier = run
                                        .as_ref()
                                        .filter(|r| r.first == first)
                                        .map_or_else(|| Rc::from(previous), |r| r.earlier.clone());
                                    coverage = Some(Coverage {
                                        first,
                                        earlier,
                                        multiple: pens.len() > 1,
                                    });
                                }
                                let raw = if let Some(cut) = &glyph {
                                    Some(cut.bytes.clone())
                                } else {
                                    input.read(id, &overlay)?
                                };
                                let prior = if let Some(cut) = &previous_glyph {
                                    Some(cut.bytes.clone())
                                } else {
                                    input.read(previous, &overlay)?
                                };
                                let unchanged = raw == prior;
                                let original = if unchanged {
                                    input.read(previous, &key)?
                                } else {
                                    None
                                };
                                crate::overlay::excludes_pens(
                                    raw.as_deref(),
                                    &pens,
                                    Some(&projected),
                                    original.as_deref(),
                                )
                                .ok_or(INVALID)?;
                                if !unchanged {
                                    crate::overlay::excludes_pens(
                                        prior.as_deref(),
                                        &pens,
                                        None,
                                        None,
                                    )
                                    .ok_or(INVALID)?;
                                }
                                let active = uncovered(&ids, &pens);
                                *next = ink::rebind_snapshot(&projected, &active).ok_or(INVALID)?;
                                cleaned = Some((projected, active));
                                covered = Some((pens, raw, unchanged));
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
                                    let result = replay(&old.vault, group, live, target);
                                    let preserve = recovered_selection
                                        && covered.is_none()
                                        && matches!(&result, Ok(Replay::Restore(_, m)) if m.len() > 1);
                                    let compact = if let Some(cp) =
                                        checkpoint.as_ref().filter(|_| preserve)
                                    {
                                        let raw = input.read(id, &key)?.ok_or(INVALID)?;
                                        old.version(previous, &key)
                                            .and_then(|fp| fp.verified_prefix(&raw))
                                            .filter(|_| cp.page() == live)
                                            .and_then(|base| {
                                                from_selection(
                                                    &old.vault,
                                                    group,
                                                    cp,
                                                    &raw,
                                                    &ids,
                                                    Some(base),
                                                    Some(base),
                                                )
                                            })
                                    } else {
                                        None
                                    };
                                    match compact.map(Ok).unwrap_or(result) {
                                        Ok(Replay::Direct(edit)) => verified = Some(edit),
                                        Ok(Replay::Opaque) => (),
                                        Ok(Replay::Restore(page, remap)) => {
                                            compose(&mut ids, remap);
                                            *target = page;
                                        }
                                        Err(INVALID) if cleaned.is_some() => {
                                            let (raw, active) = cleaned.take().ok_or(INVALID)?;
                                            let cp = match checkpoint {
                                                Some(cp) => cp,
                                                None => log.archived_ink(previous, &key)?,
                                            };
                                            if cp.page() != live {
                                                return Err(INVALID);
                                            }
                                            let Replay::Restore(page, remap) = from_selection(
                                                &old.vault,
                                                group,
                                                &cp,
                                                &raw,
                                                &active,
                                                None,
                                                input.read(previous, &key)?.as_deref(),
                                            )
                                            .ok_or(INVALID)?
                                            else {
                                                return Err(INVALID);
                                            };
                                            compose(&mut ids, remap);
                                            recovered_selection = true;
                                            *target = page;
                                        }
                                        Err(INVALID)
                                            if h.action == Action::Edit
                                                && !ids.is_empty()
                                                && covered.is_none() =>
                                        {
                                            let raw = input.read(id, &key)?.ok_or(INVALID)?;
                                            if ink::unattached_ink(&raw)
                                                || ink::unattached_ink(live)
                                            {
                                                recovered = true;
                                            } else {
                                                let cp = match checkpoint {
                                                    Some(cp) => cp,
                                                    None => log.archived_ink(previous, &key)?,
                                                };
                                                if cp.page() != live {
                                                    return Err(INVALID);
                                                }
                                                let parent = if file.appended {
                                                    Some(
                                                        old.version(previous, &key)
                                                            .and_then(|fp| fp.verified_prefix(&raw))
                                                            .ok_or(INVALID)?,
                                                    )
                                                } else {
                                                    None
                                                };
                                                if let Some((edit, page, pen, replacement)) = parent
                                                    .and_then(|p| {
                                                        ink::append_projected(p, &raw, &cp, &ids)
                                                    })
                                                {
                                                    let overlay = format!("{group}/overlay");
                                                    let next = input.read(id, &overlay)?;
                                                    let previous =
                                                        input.read(previous, &overlay)?;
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
                                                        Rc::make_mut(&mut ids)
                                                            .insert(pen, replacement);
                                                    }
                                                    covered = Some((
                                                        BTreeSet::from([replacement]),
                                                        next,
                                                        false,
                                                    ));
                                                    verified = Some(edit);
                                                    *target = page;
                                                } else {
                                                    if let Some(Replay::Restore(page, remap)) =
                                                        from_selection(
                                                            &old.vault,
                                                            group,
                                                            &cp,
                                                            &raw,
                                                            &ids,
                                                            parent,
                                                            input.read(previous, &key)?.as_deref(),
                                                        )
                                                    {
                                                        compose(&mut ids, remap);
                                                        *target = page;
                                                        recovered_selection = true;
                                                    } else {
                                                        let prefix = parent.ok_or(INVALID)?.len();
                                                        // A browser projection can add erasures. Bind
                                                        // only the checkpoint the native fold will verify.
                                                        if log
                                                            .archived_binding_ink(previous, &key)?
                                                            != cp
                                                        {
                                                            return Err(INVALID);
                                                        }
                                                        batch.import_append(
                                                            key.clone(),
                                                            &cp,
                                                            &raw,
                                                            prefix,
                                                        )?;
                                                        ids = Rc::default();
                                                        *target = raw;
                                                        restarted = true;
                                                        recovered_selection = true;
                                                    }
                                                }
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
                                    let raw = original.as_deref().unwrap_or(target);
                                    held = if replacement {
                                        ink::pending_successor(live, raw)
                                    } else {
                                        ink::unattached_ink(raw)
                                    };
                                    if held {
                                        if let Some(raw) = original {
                                            *target = raw;
                                            ids = Rc::default();
                                        }
                                    } else if !replacement && !ink::unattached_ink(live) {
                                        // A reattached page can gain another missing
                                        // pen list. Only this previously rejected edit
                                        // may start a new pending sequence.
                                        if h.action != Action::Edit
                                            || !ids.is_empty()
                                            || covered.is_some()
                                            || !ink::held_replacement(target)
                                        {
                                            return Err(INVALID);
                                        }
                                        replacement = true;
                                        held = true;
                                    }
                                    pending = (held && replacement)
                                        .then(|| Sha256::digest(&*target).into());
                                    batch.hold_ink(&key, replacement)?;
                                }
                            }
                        }
                        if let Some((pens, raw, unchanged)) = covered {
                            let previous_ink = before.as_deref().filter(|_| unchanged);
                            if let Some(bytes) = raw {
                                let bound =
                                    crate::overlay::restore_refs(&bytes, &ids).ok_or(INVALID)?;
                                crate::overlay::excludes_pens(
                                    Some(&bound),
                                    &pens,
                                    Some(target),
                                    previous_ink,
                                )
                                .ok_or(INVALID)?;
                            }
                            // A repeated or equivalent overlay update can be a no-op.
                            // Require even the previous signed claims to remain sound.
                            let overlay = format!("{group}/overlay");
                            let selected = log.read(previous, &overlay, |_| Err(INVALID))?;
                            if crate::overlay::excludes_pens(
                                selected.as_deref(),
                                &pens,
                                Some(target),
                                previous_ink,
                            )
                            .is_none()
                            {
                                // When rebinding an unchanged browser file the old receipt
                                // still refers to the previous aliases. Only accept remapped
                                // survivors with a certified one-to-one replacement.
                                check_reissued(
                                    selected.as_deref().ok_or(INVALID)?,
                                    &pens,
                                    previous_ink.ok_or(INVALID)?,
                                    target,
                                    &prior,
                                    &ids,
                                )
                                .ok_or(INVALID)?;
                            }
                        }
                        self.projected.entry(id.into()).or_default().insert(
                            key.clone(),
                            Projection {
                                ids: ids.clone(),
                                recovered_selection,
                                covered: coverage,
                                held,
                                pending,
                            },
                        );
                    }
                }
                if let Some(cut) = &glyph {
                    cut.check(after.as_deref().ok_or(INVALID)?, &ids)
                        .ok_or(INVALID)?;
                }
                if !restarted {
                    if let Some(edit) = verified.filter(|_| before != after) {
                        batch.import_ink(key, edit)?;
                    } else {
                        batch.put(key, before, after)?;
                    }
                }
            } else if h.action == Action::Edit
                && !held
                && glyph.is_none()
                && (run.as_ref().is_some_and(|r| r.multiple) || previous_glyph.is_some())
            {
                let pages = input
                    .read(previous, &overlay)?
                    .zip(input.read(id, &overlay)?);
                let signed = log.read(previous, &key, |_| Err(INVALID))?.ok_or(INVALID)?;
                let repair = if let Some(prior) = &previous_glyph {
                    pages.and_then(|(a, b)| prior.repeat(&a, &b))
                } else if let Some(run) = run.filter(|run| {
                    old.file_saves_since(previous, &run.earlier, &overlay)
                        .next()
                        .is_none()
                }) {
                    match (
                        pages,
                        input.read(&run.earlier, &key)?,
                        input.read(previous, &key)?,
                    ) {
                        (Some((a, b)), Some(old_ink), Some(raw)) => {
                            CoveredGlyph::capture(&old_ink, &raw, &a, &b, &signed, &ids)
                        }
                        _ => None,
                    }
                } else {
                    None
                };
                if let Some(mut cut) = repair {
                    if previous_glyph.is_none() {
                        cut.certify(&signed, &ids, || log.archived_binding_ink(previous, &key))?;
                    }
                    cut.check(&signed, &ids).ok_or(INVALID)?;
                    let bound = crate::overlay::restore_refs(&cut.bytes, &ids).ok_or(INVALID)?;
                    crate::overlay::excludes_pens(Some(&bound), &cut.pens, Some(&signed), None)
                        .ok_or(INVALID)?;
                    glyph = Some(Rc::new(cut));
                }
            }
            if entry.files.contains_key(&overlay) || ids != prior {
                let bound = |tip: &str, map: &Aliases| {
                    let cut = if tip == previous {
                        &previous_glyph
                    } else {
                        &glyph
                    };
                    let raw = if let Some(cut) = cut {
                        Some(cut.bytes.clone())
                    } else {
                        input.read(tip, &overlay)?
                    };
                    raw.map(|bytes| {
                        if map.is_empty() {
                            Ok(bytes)
                        } else {
                            crate::overlay::restore_refs(&bytes, map).ok_or(INVALID)
                        }
                    })
                    .transpose()
                };
                if let Some(cut) = &glyph {
                    if entry.files.contains_key(&overlay) {
                        self.glyphs
                            .entry(overlay.clone())
                            .or_default()
                            .insert(id.into(), cut.clone());
                    }
                }
                let repaired_at = |tip: &str| {
                    if self.detached.is_empty() {
                        return None;
                    }
                    let owner = old.file_saves_since(tip, ROOT, &overlay).next()?;
                    Some((owner, self.detached.get(owner)?.get(&overlay)?))
                };
                let parent = repaired_at(previous);
                let before = if let Some((owner, _)) = parent {
                    log.read(owner, &overlay, |_| Err(INVALID))?
                } else {
                    bound(previous, &prior)?
                };
                // A merge or restore can select a partially redrawn overlay
                // from a different history. A multipart Edit still descends
                // from its visible parent, never the last transport piece.
                let inherited = if !self.detached.is_empty()
                    && matches!(h.action, Action::Merge | Action::Adopt | Action::Restore)
                    && entry
                        .files
                        .get(&overlay)
                        .is_some_and(|file| file.value == old.version(&h.source, &overlay))
                {
                    repaired_at(&h.source)
                } else {
                    parent
                };
                let detached = inherited.map(|(_, claims)| claims);
                let mut after = bound(id, &ids)?;
                let mut next = after
                    .as_deref()
                    .and_then(|bytes| Overlay::read(Some(bytes)));
                if let Some(bytes) = after.as_deref().filter(|_| {
                    next.as_ref()
                        .is_none_or(|page| detached.is_some_and(|claims| page.still_claims(claims)))
                }) {
                    // Do not confuse a restored or aliased line with an
                    // erased original. Only the exact v2 page is evidence.
                    if !ids.is_empty() || !prior.is_empty() {
                        return Err(INVALID);
                    }
                    let ink = input.read(id, &format!("{group}/ink"))?.ok_or(INVALID)?;
                    let (repaired, claims) =
                        crate::overlay::archived_labels(bytes, &ink, detached.map(Rc::as_ref))
                            .ok_or(INVALID)?;
                    if !claims.is_empty() {
                        let claims = match detached {
                            Some(existing) if **existing == claims => existing.clone(),
                            _ => Rc::new(claims),
                        };
                        self.detached
                            .entry(id.into())
                            .or_default()
                            .insert(overlay.clone(), claims);
                        next = Some(Overlay::read(Some(&repaired)).ok_or(INVALID)?);
                        after = Some(repaired);
                    }
                }
                if before != after
                    && (h.action == Action::Restore
                        || ids != prior
                        || omitted_binding(before.as_deref(), next.as_ref())?)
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
fn omitted_binding(before: Option<&[u8]>, after: Option<&Overlay>) -> Result3<bool> {
    let (Some(before), Some(next)) = (before, after) else {
        return Ok(false);
    };
    let old = Overlay::read(Some(before)).ok_or(INVALID)?;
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
) -> Result3<(Option<Vec<u8>>, Option<ink::NativeCheckpoint>)> {
    let Some(bytes) = raw else {
        return Ok((None, None));
    };
    log.read_archived(tip, key, &bytes, recovered).or_else(|e| {
        // An opaque page may already have been handed to the caller as
        // encrypted chunks. Its authenticated original is still available.
        if log.file_hash(tip, key)? == Some(hex::encode(Sha256::digest(&bytes))) {
            Ok((Some(bytes), None))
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
    let author = restore_author(vault, group, initial, target)?;
    joined
        .and_then(|page| ink::import_snapshot(page.page(), desired, author))
        .or_else(|| ink::import_snapshot(live, desired, author))
        .map(|(page, remap)| Replay::Restore(page, remap))
        .ok_or(INVALID)
}

fn from_selection(
    vault: &Vault,
    group: &str,
    current: &ink::NativeCheckpoint,
    raw: &[u8],
    ids: &Aliases,
    prefix: Option<&[u8]>,
    previous_raw: Option<&[u8]>,
) -> Option<Replay> {
    // A selected page can have the same normalized pen set but a different
    // physical order. Bind its author to the exact inputs and sorted aliases.
    let mut seed = Sha256::new()
        .chain_update(b"weft/import-selection/3")
        .chain_update(vault.scope)
        .chain_update((group.len() as u64).to_le_bytes())
        .chain_update(group)
        .chain_update(current.normalized_hash())
        .chain_update(Sha256::digest(current.page()))
        .chain_update(Sha256::digest(raw));
    for (source, target) in ids {
        for (writer, clock) in [source, target] {
            seed.update(writer);
            seed.update(clock.to_le_bytes());
        }
    }
    let author = seed.finalize()[..16].try_into().ok()?;
    let (page, remap) = ink::selected_snapshot(current, raw, ids, author, prefix, previous_raw)?;
    Some(Replay::Restore(page, remap))
}

fn restore_author(
    vault: &Vault,
    group: &str,
    initial: ink::NativeChange,
    target: [u8; 32],
) -> Result3<[u8; 16]> {
    Ok(Sha256::new()
        .chain_update(b"weft/restore/3")
        .chain_update(vault.scope)
        .chain_update(group)
        .chain_update(ink::identity_hash(initial).ok_or(INVALID)?)
        .chain_update(target)
        .finalize()[..16]
        .try_into()
        .unwrap())
}

fn check_reissued(
    overlay: &[u8],
    covered: &BTreeSet<Portable>,
    before: &[u8],
    after: &[u8],
    prior: &Aliases,
    ids: &Aliases,
) -> Option<()> {
    let old = ink::live_lines(before)?;
    let new = ink::live_lines(after)?;
    let mut changed = Aliases::new();
    let mut used = BTreeSet::new();
    for (origin, previous) in prior {
        let Some(next) = ids.get(origin) else {
            continue;
        };
        if next == previous || !old.contains_key(previous) || new.contains_key(previous) {
            continue;
        }
        if covered.contains(previous)
            || covered.contains(next)
            || old.contains_key(next)
            || new.get(next) != old.get(previous)
            || changed.insert(*previous, *next).is_some()
            || !used.insert(*next)
        {
            return None;
        }
    }
    if changed.is_empty() {
        return None;
    }
    let erased = ink::erased_pen_layers(after, &changed.keys().copied().collect())?;
    let live = ink::live_line_origins(after)?;
    if changed.keys().any(|id| erased.get(id) != Some(&old[id].1))
        || live.values().any(|id| changed.contains_key(id))
    {
        return None;
    }
    let rebound = crate::overlay::restore_refs(overlay, &changed)?;
    crate::overlay::excludes_pens(Some(&rebound), covered, Some(after), Some(before))
}

// Once an implicit pen lies inside an earlier compact erase, any surviving
// link to it names the erase position, never a different reissued pen.
fn uncovered(ids: &Aliases, pens: &BTreeSet<Portable>) -> Aliases {
    ids.iter()
        .filter(|(id, _)| !pens.contains(*id))
        .map(|(&id, &target)| (id, target))
        .collect()
}

#[cfg(test)]
pub(crate) fn check_archived_position(
    overlay: &[u8],
    source: Portable,
    target: Portable,
    replacement: Portable,
    previous: &[u8],
    next: &[u8],
) {
    let prior = Aliases::from([(source, target)]);
    let now = Aliases::from([(source, replacement)]);
    let covered = BTreeSet::from([(source.0, (1 << 48) - 1)]);
    assert!(check_reissued(overlay, &covered, previous, next, &prior, &now).is_some());
    assert!(check_reissued(overlay, &covered, previous, previous, &prior, &now).is_none());
    assert!(check_reissued(overlay, &covered, previous, next, &prior, &prior).is_none());
    for bad in [source, target, replacement] {
        let erased = BTreeSet::from([bad]);
        if bad != source {
            assert!(check_reissued(overlay, &erased, previous, next, &prior, &now).is_none());
        }
        let active = uncovered(&now, &erased);
        assert_eq!(active.contains_key(&source), bad != source);
    }
}
