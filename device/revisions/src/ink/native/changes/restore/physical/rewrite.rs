//! Prove a tablet save between the page rename and its acknowledgement.
//! The editor rewrites PageInfo and coalesces erased runs when it saves.
//! Compare occupied clocks with both signed inputs before trusting a delta.
use super::*;

mod order;

// Expand only for this proof, with the same limit as a decoded scene.
// Inside a compact erasure each clock follows the previous clock and
// retains the run's right origin. Types 5 and 8 can spell the same blank.
fn clocks<'a>(page: &Page<'a>) -> Option<BTreeMap<Key, Item<'a>>> {
    let mut rows = BTreeMap::new();
    for (&id, item) in &page.items {
        let mut part = *item;
        if part.value == Value::Empty && matches!(part.header[3], 5 | 8) {
            part.header = [0, 0, 2, 5];
            part.links.deleted = 1;
        } else if item.value == Value::Empty && item.header[3] == 15 {
            // Keep an erased image range intact. Unlike an ink blank it
            // must match at its original start and length in every copy.
            require(rows.len() < MAX_RECORDS && rows.insert(id, part).is_none())?;
            continue;
        } else {
            require(item.end() == id.1 + 1)?;
        }
        for tick in id.1..item.end() {
            part.links.id = (id.0, tick);
            require(rows.len() < MAX_RECORDS && rows.insert(part.links.id, part).is_none())?;
            part.links.left = part.links.id;
        }
    }
    Some(rows)
}

impl NativeCheckpoint {
    pub(crate) fn rewritten_pens(
        &self,
        before: &[u8],
        after: &[u8],
        previous_overlay: Option<&[u8]>,
        overlay: Option<&[u8]>,
    ) -> Option<Self> {
        let source = self.page();
        let names = authors(source)?;
        require(names == authors(after)? && names == authors(before)?)?;
        let slots = Slots::new(&names, &names)?;
        let installed = Page::read(source, &slots)?;
        let original = Page::read(before, &slots)?;
        let observed = Page::read(after, &slots)?;
        for page in [&original, &installed, &observed] {
            require(
                !page.opaque_bytes()
                    && page.unbound.is_empty()
                    && page.text.is_none()
                    && page.trees == installed.trees
                    && page.layers == installed.layers
                    && page.format == installed.format
                    && page.info == installed.info
                    && page.opaque == installed.opaque
                    && page.images == installed.images,
            )?;
            page.valid_ranges(RangeUse::Identity)?;
            page.verify_placements()?;
        }
        let prior = clocks(&original)?;
        let old = clocks(&installed)?;
        let new = clocks(&observed)?;
        let portable = |(slot, time): Key| Some((uuid(*names.get(&slot)?), time));
        // The proposed install may have added pens. It cannot have moved,
        // replaced or retired anything the physical parent still owned.
        require(prior.iter().all(|(id, item)| old.get(id) == Some(item)))?;
        if old.len() != prior.len() {
            appended_to(Some(before), before, source)?;
        }
        let mut changed = BTreeSet::new();
        let mut fresh = BTreeSet::new();
        let mut absent = false;
        let mut retired = false;
        for (&id, item) in &old {
            match new.get(&id) {
                Some(seen) if seen == item => (),
                Some(seen)
                    if matches!(item.value, Value::Line(_, _, None))
                        && prior.contains_key(&id)
                        && item.erase([0, 0, 2, 5]) == *seen =>
                {
                    retired = true;
                    changed.insert(portable(id)?);
                }
                None if item.value == Value::Empty
                    && item.header[3] == 5
                    && prior.get(&id) == Some(item) =>
                {
                    // Missing blanks remain in the signed history. Prove
                    // below that not one was used as an erase or an undo.
                    absent = true;
                    changed.insert(portable(id)?);
                }
                _ => return None,
            }
        }
        let mut first = None;
        let mut last = None;
        for (&id, item) in &new {
            if old.contains_key(&id) {
                continue;
            }
            require(id.0 != 0 && item.parent != ROOT && last.is_none_or(|prev| prev == id))?;
            last = Some((id.0, id.1 + 1));
            first.get_or_insert(id);
            let pen = portable(id)?;
            match item.value {
                Value::Line((mut payload, _), stamp, None) if stamp == id || stamp == ROOT => {
                    pen_payload(&mut payload, item.header[2], false)?;
                    fresh.insert(pen);
                }
                Value::Empty if item.header[3] == 5 && !absent => (),
                _ => return None,
            }
            changed.insert(pen);
        }
        let start = first?;
        // Unused gaps below the signed clock can belong to erased or
        // compacted records. Only a fresh allocation proves a new save.
        require(start.1 > self.max_clock())?;
        require(!fresh.is_empty() && !live_lines(source)?.is_empty())?;
        let end = last?.1;
        let ids: Vec<_> = (start.1..end).map(|t| (start.0, t)).collect();
        let fresh_keys: Vec<_> = ids
            .iter()
            .filter(|id| observed.items.contains_key(*id))
            .copied()
            .collect();
        observed.verify(&fresh_keys, HashSet::new())?;
        let allocated = ids
            .iter()
            .copied()
            .map(portable)
            .collect::<Option<Vec<_>>>()?;
        unused_aliases(source, &allocated)?;
        unused_aliases(before, &allocated)?;
        self.check_move_evidence(&changed.iter().map(|&(a, t)| (uuid(a), t)).collect())?;
        for (shapes, bytes) in [(previous_overlay, before), (overlay, source)] {
            crate::overlay::excludes_pens(shapes, &changed, Some(bytes), None)?;
        }
        let replay = |bytes: &[u8]| {
            let delta = native_changes(Some(source), bytes)?;
            require(!delta.initial)?;
            native_apply(Some(self), &[delta])
        };
        let result = replay(after)?;
        // A re-save can obscure whether the rename finished. The same
        // observed edit against either possible starting file must leave
        // exactly the same checkpoint, including hidden deletion evidence.
        let from_parent = native_changes(Some(before), after)?;
        require(!from_parent.initial && native_apply(Some(self), &[from_parent])? == result)?;
        if absent {
            // Removing any old tombstone must be indistinguishable from
            // doing an ordinary append while keeping every original record.
            require(!retired && observed.items.len() >= fresh.len())?;
            let cut = observed.items.len() - fresh.len();
            let mut equivalent = source.to_vec();
            for (&id, item) in observed.items.iter().skip(cut) {
                require(fresh.contains(&portable(id)?))?;
                let mut out = crate::ink::native::Writer::default();
                item.write(&mut out);
                equivalent.extend(out.data);
            }
            appended_to(Some(before), source, &equivalent)?;
            require(replay(&equivalent)? == result)?;
        }
        let merged = result.page();
        require(
            live_lines(merged)? == live_lines(after)?
                && live_line_origins(merged)? == live_line_origins(after)?
                && live_placements(merged)? == live_placements(after)?,
        )?;
        if let Some(shapes) = overlay {
            for bytes in [after, merged] {
                require(crate::overlay::reconcile_overlay(source, bytes, shapes)? == shapes)?;
            }
        }
        order::verify(source, after, merged, &fresh)?;
        Some(result)
    }
}
