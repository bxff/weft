use super::*;

// Restrict this repair to one genuine frame following an authenticated
// restore. Check both the stored and canonical order of the repaired layer.
fn row(page: &Page, table: &Table, parent: Key, check_file: bool) -> Option<Vec<Key>> {
    let ids = page
        .items
        .iter()
        .filter_map(|(&k, i)| (i.parent == parent).then_some(k))
        .collect::<Vec<_>>();
    let items = ids
        .iter()
        .map(|k| {
            let links = page.items[k].links;
            sequence_item(links, u64::from(links.deleted.max(1)), table)
        })
        .collect::<Vec<_>>();
    let order = crate::order::sequence(&items, true).ok()?;
    if check_file {
        let native = crate::order::file_sequence(items).ok()?;
        let active = |i: &usize| page.items[&ids[*i]].value != Value::Empty;
        require(
            order
                .iter()
                .copied()
                .filter(active)
                .eq(native.into_iter().filter(active)),
        )?;
    }
    Some(
        order
            .into_iter()
            .map(|i| ids[i])
            .filter(|k| page.items[k].value != Value::Empty)
            .collect(),
    )
}

// The authenticated suffix is exactly one pen. A registration for a
// discarded photo can outlive its last placement. Compare every referenced
// registration and every placement, including ones on other layers. Never
// interpret an image edit or rewrite its original movement here.
fn unchanged_photos(a: &Page, b: &Page, pen: Key, origin: Option<Key>) -> Option<()> {
    let photos = |p: &Page| {
        p.items
            .iter()
            .filter_map(|(&id, row)| match row.value {
                Value::Image(image) => Some((id, image.asset())),
                _ => None,
            })
            .collect::<BTreeMap<_, _>>()
    };
    let placements = photos(a);
    require(placements == photos(b))?;
    let used = placements.values().copied().collect::<HashSet<_>>();
    for id in placements.keys() {
        let item = a.items.get(id)?;
        require(b.items.get(id) == Some(item) && Some(*id) != origin)?;
        let Value::Image(image) = item.value else {
            return None;
        };
        require(image.origin() != Some(pen) && (origin.is_none() || image.origin() != origin))?;
    }
    let linked = |p: &mut Vec<Registry>| {
        for item in p.iter_mut() {
            item.keep_linked(&used);
        }
        p.retain(|item| item.records() != 0);
    };
    let mut left = a.images.clone();
    let mut right = b.images.clone();
    linked(&mut left);
    linked(&mut right);
    require(left == right)
}

// The movement origin must identify one pen on the same layer in all
// three observations. Its sequence predecessor is a separate reference.
fn original_move(
    pages: [&Page; 3],
    prior: &NativeCheckpoint,
    tail: Item,
    table: &Table,
    missing: bool,
) -> Option<()> {
    let Value::Line(_, key, Some(origin)) = tail.value else {
        return None;
    };
    let source = pages[0].items.get(&origin)?;
    require(
        source.parent == tail.parent
            && source.header[3] == 5
            && source.links.deleted <= 1
            && matches!(source.value, Value::Line(..) | Value::Empty)
            && !prior
                .view
                .evidence
                .implicit
                .contains(&resolved(origin, table)),
    )?;
    // CC44F0 scans from the start at a missing neighbor. Require an
    // actual gap with no other references, including older move families.
    let left = tail.links.left;
    if missing {
        let gap = resolved(left, table);
        require(!prior.view.evidence.winners.iter().any(|m| m.0 == gap))?;
    }
    for page in pages {
        let spans = ranges(&page.items)?;
        require(
            page.items.get(&origin) == Some(source) && covering(&spans, origin) == Some(origin),
        )?;
        if !missing {
            continue;
        }
        require(
            covering(&spans, left).is_none()
                && !page.layers.contains_key(&left)
                && !page.trees.contains_key(&left),
        )?;
        for tree in page.trees.values() {
            require(tree.node != left && tree.parent != left)?;
        }
        for node in page.layers.values().chain(page.info.iter()) {
            for field in node.fields.values() {
                require(!matches!(field.value, Field::Ref(id) if id == left))?;
            }
        }
        for (&id, i) in &page.items {
            if id == key {
                continue;
            }
            require(i.parent != left && i.links.left != left && i.links.right != left)?;
            match i.value {
                Value::Group(node) => require(node != left)?,
                Value::Line(_, _, Some(from)) => require(from != left)?,
                Value::Image(image) => require(image.origin() != Some(left))?,
                _ => (),
            }
        }
    }
    Some(())
}

// A tablet file can retain a losing move after the signed checkpoint
// replaced it with a generated tombstone. Omission or a user erase
// cannot stand in for the exact record and its original winner.
fn hidden_move(
    item: Item,
    saved: Item,
    table: &Table,
    [before, after, prior]: [&NativeCheckpoint; 3],
    aliased: &BTreeSet<Portable>,
) -> Option<()> {
    let Value::Line(_, stamp, Some(origin)) = item.value else {
        return None;
    };
    require(stamp == item.links.id && saved == item.erase(item.header))?;
    let loser = resolved(stamp, table);
    let family = resolved(origin, table);
    for cp in [before, after, prior] {
        require(cp.view.evidence.generated.binary_search(&loser).is_ok())?;
    }
    let winner = |cp: &NativeCheckpoint| {
        let winners = &cp.view.evidence.winners;
        let i = winners.binary_search_by_key(&family, |pair| pair.0).ok()?;
        Some(winners[i].1)
    };
    let first = winner(before)?;
    for (author, clock) in [loser, family, first] {
        require(!aliased.contains(&(uuid(author), clock)))?;
    }
    require(rank(first) > rank(loser) && winner(prior)? == first)
}

fn append_original(
    before: &[u8],
    after: &[u8],
    prior: &NativeCheckpoint,
    aliases: &BTreeMap<Portable, Portable>,
) -> Option<(NativeChange, Vec<u8>, Portable)> {
    let mut suffix = after.strip_prefix(before)?;
    let frame = read_block(&mut suffix)?;
    require(suffix.is_empty() && frame.header[3] == 5 && frame.extension.is_empty())?;
    let installed = prior.page();
    let current = authors(installed)?;
    let mut table = current.clone();
    table.insert(0, SYSTEM);
    let names = authors(after)?;
    extend_authors(&mut table, &names)?;
    let raw = Page::view(after, &Slots::new(&names, &table)?, &table)?;
    let mut live = Page::view(installed, &Slots::new(&current, &table)?, &table)?;
    let (&key, &item) = raw.items.last()?;
    let mut tail = item;
    let Value::Line(_, time, origin) = tail.value else {
        return None;
    };
    let parent = tail.parent;
    require(
        time == key
            && key.0 != 0
            && raw.order.last() == Some(&Record::Item(key))
            && tail.links.right == END
            && parent != ROOT,
    )?;
    for page in [&raw, &live] {
        require(
            !page.opaque_bytes()
                && page.unbound.is_empty()
                && page.text.is_none()
                && page.attached([parent])?.get(&parent) == Some(&true),
        )?;
        page.valid_ranges(RangeUse::Identity)?;
        page.verify_placements()?;
        for (&id, i) in &page.items {
            require(
                i.parent != key
                    && i.links.left != key
                    && i.links.right != key
                    && (i.links.left == END || i.links.left.1 != 0)
                    && (i.links.right == END || i.links.right.1 != 0)
                    && i.links.left.1 < id.1
                    && i.links.right.1 < id.1
                    && !matches!(i.value,Value::Line(_,_,Some(source))
                        if source == key || source.1 == 0
                        || Some(source) == origin && i.parent != parent),
            )?;
        }
    }
    require(
        raw.migration() == live.migration() || ordinary_native(&raw) && ordinary_native(&live),
    )?;
    let export = |k: Key| (uuid(table[&k.0]), k.1);
    let id = export(key);
    let by_name = table
        .iter()
        .map(|(&slot, &u)| (uuid(u), slot))
        .collect::<BTreeMap<_, _>>();
    let lookup = |k: Key| -> Option<Key> {
        let Some(&(a, c)) = aliases.get(&export(k)) else {
            return Some(k);
        };
        Some((*by_name.get(&a)?, c))
    };
    let spans = ranges(&live.items)?;
    require(
        !aliases.contains_key(&id)
            && !aliases.values().any(|&v| v == id)
            && covering(&spans, key).is_none()
            && !live.layers.contains_key(&key)
            && !live.trees.contains_key(&key),
    )?;

    let normalized = identity_apply(&[native_changes(None, after)?])?;
    let selected = Page::view(
        normalized.page(),
        &Slots::new(&authors(normalized.page())?, &table)?,
        &table,
    )?;
    unchanged_photos(&raw, &selected, key, origin)?;
    unchanged_photos(&selected, &live, key, origin)?;
    let mapped = lookup(tail.links.left)?;
    let missing = match covering(&spans, mapped) {
        Some(neighbor) if mapped != END => {
            require(live.items.get(&neighbor)?.parent == parent)?;
            false
        }
        _ => mapped != END,
    };
    let mut raw_order = row(&raw, &table, parent, false)?;
    require(raw_order.pop() == Some(key))?;
    let old = row(&live, &table, parent, false)?;
    let carried = raw_order.len() != old.len();
    let strict = missing || carried;
    let mut expected = row(&selected, &table, parent, strict)?;
    require(expected.pop() == Some(key) && selected.items.get(&key) == Some(&tail))?;
    let expected = expected
        .into_iter()
        .map(lookup)
        .collect::<Option<Vec<_>>>()?;
    if strict {
        let from = origin?;
        let aliased = aliases
            .keys()
            .chain(aliases.values())
            .copied()
            .collect::<BTreeSet<_>>();
        require(
            mapped.0 != 0
                && mapped == tail.links.left
                && from.0 != 0
                && from.1 < key.1
                && !aliased.contains(&export(from))
                && !aliased.contains(&export(mapped))
                && raw_order.len() >= old.len(),
        )?;
        original_move([&raw, &selected, &live], prior, tail, &table, missing)?;
        row(&raw, &table, parent, true)?;
        row(&live, &table, parent, true)?;
        let prefix = Page::view(before, &Slots::new(&names, &table)?, &table)?;
        require(row(&prefix, &table, parent, true)? == raw_order)?;
        if carried {
            let start = identity_apply(&[native_changes(None, before)?])?;
            let mut visible = Vec::with_capacity(old.len());
            for source in raw_order {
                if start
                    .view
                    .evidence
                    .generated
                    .binary_search(&resolved(source, &table))
                    .is_ok()
                {
                    hidden_move(
                        raw.items[&source],
                        *live.items.get(&source)?,
                        &table,
                        [&start, &normalized, prior],
                        &aliased,
                    )?;
                } else {
                    visible.push(source);
                }
            }
            raw_order = visible;
        }
        require(
            raw_order
                .iter()
                .copied()
                .map(lookup)
                .eq(old.iter().copied().map(Some)),
        )?;
    }
    let mut survivors = old.iter().copied().collect::<BTreeSet<_>>();
    require(raw_order.len() == old.len())?;
    let generated = &normalized.view.evidence.generated;
    for source in raw_order {
        let target = lookup(source)?;
        let item = raw.items[&source];
        let previous = *live.items.get(&target)?;
        require(survivors.remove(&target) && previous.header == item.header)?;
        if source != target {
            let Value::Line(stroke, _, movement) = item.value else {
                return None;
            };
            require(previous.value == Value::Line(stroke, target, None))?;
            // The previous restore reidentified a pen and cleared its
            // movement link. Never turn a losing placement into fresh ink.
            if generated.binary_search(&resolved(source, &table)).is_ok() {
                require(
                    !strict
                        && movement.is_some_and(|m| m.1 > 0)
                        && selected.items.get(&source)?.value == Value::Empty,
                )?;
                live.items[&target] = previous.erase(previous.header);
            }
        } else {
            require(previous.value == item.value)?;
        }
    }
    if !strict {
        require(row(&live, &table, parent, false)? == expected)?;
    }
    if let Some(origin) = origin {
        require(lookup(origin)? == origin)?;
    }
    // CC03E0 rejects newer neighbors. CC44F0 keeps the original link
    // when no such row exists and starts the scan from the beginning.
    // Preserve the native identity and its movement priority in either case.
    if mapped.1 < key.1 {
        tail.links.left = mapped;
    } else {
        require(covering(&spans, tail.links.left).is_none())?;
    }
    require(live.items.insert(key, tail).is_none())?;
    live.order.push(Record::Item(key));
    if strict {
        require(
            row(&live, &table, parent, true)?
                .into_iter()
                .eq(old.iter().copied().chain([key])),
        )?;
    }
    let bytes = live.write(
        &current,
        &table,
        installed.len() + after.len() - before.len(),
    )?;
    let edit = native_changes(Some(installed), &bytes)?;
    require(!edit.initial && !edit.is_empty())?;
    let output = native_apply(Some(prior), std::slice::from_ref(&edit))?;
    if strict {
        // Neither exception can justify rewriting an edit. Replay
        // just the original suffix against the same signed checkpoint.
        // Equality includes erased moves and all other hidden evidence.
        let original = native_changes(Some(before), after)?;
        require(
            !original.initial
                && !original.is_empty()
                && native_apply(Some(prior), &[original])? == output,
        )?;
    }
    let actual = Page::view(
        output.page(),
        &Slots::new(&authors(output.page())?, &table)?,
        &table,
    )?;
    actual.verify_placements()?;
    unchanged_photos(&live, &actual, key, origin)?;
    if strict {
        // A higher placement may hide an earlier member of this move
        // family. Only the native merger may decide that, on both inputs.
        // Never submit an explicit deletion for a generated loser.
        for id in old {
            let previous = live.items[&id];
            if actual.items.get(&id)?.value == Value::Empty {
                let loser = resolved(id, &table);
                let hidden = previous.erase(previous.header);
                require(
                    matches!(previous.value, Value::Line(_, _, Some(from)) if Some(from) == origin)
                        && generated.binary_search(&loser).is_ok()
                        && output.view.evidence.generated.binary_search(&loser).is_ok()
                        && actual.items[&id] == hidden,
                )?;
                live.items[&id] = hidden;
            }
        }
    }
    require(
        row(&actual, &table, parent, true)?
            .into_iter()
            .eq(expected.into_iter().chain([key])),
    )?;
    let active = |p: &Page| -> Option<Vec<_>> {
        Some(
            p.display_order(&table)?
                .into_iter()
                .filter(|k| p.items[k].value != Value::Empty)
                .collect(),
        )
    };
    let observed = active(&actual)?;
    require(
        active(&selected)?
            .into_iter()
            .map(lookup)
            .eq(observed.iter().copied().map(Some)),
    )?;
    require(
        active(&live)? == observed && observed.iter().all(|k| actual.items[k] == live.items[k]),
    )?;
    Some((edit, output.page().to_vec(), id))
}

// After a v2 restore, a revived predecessor can be newer than the only
// appended pen. CC03E0 cannot follow that forward link. Carry the signed
// placement forward and bind the new pen to a later native clock instead.
fn append_revived(
    before: &[u8],
    after: &[u8],
    prior: &NativeCheckpoint,
    aliases: &BTreeMap<Portable, Portable>,
) -> Option<(NativeChange, Vec<u8>, Portable, Portable)> {
    let mut suffix = after.strip_prefix(before)?;
    let frame = read_block(&mut suffix)?;
    require(suffix.is_empty() && frame.header[3] == 5 && frame.extension.is_empty())?;
    let installed = prior.page();
    let current = authors(installed)?;
    let names = authors(after)?;
    let mut table = current.clone();
    table.insert(0, SYSTEM);
    extend_authors(&mut table, &names)?;
    let raw = Page::view(after, &Slots::new(&names, &table)?, &table)?;
    let mut live = Page::view(installed, &Slots::new(&current, &table)?, &table)?;
    let (&key, item) = raw.items.last()?;
    let mut tail = *item;
    let Value::Line(data, stamp, None) = tail.value else {
        return None;
    };
    let parent = tail.parent;
    let left = tail.links.left;
    require(
        raw.order.last() == Some(&Record::Item(key))
            && key.0 != 0
            && key == stamp
            && left.0 != 0
            && left.1 < key.1
            && tail.links.deleted == 0
            && tail.links.right == END
            && parent != ROOT,
    )?;
    let source = (uuid(table[&key.0]), key.1);
    let (name, clock) = *aliases.get(&(uuid(table[&left.0]), left.1))?;
    require(
        clock >= key.1 && !aliases.contains_key(&source) && !aliases.values().any(|&v| v == source),
    )?;
    let slot = table.iter().find(|(_, u)| uuid(**u) == name)?.0;
    let mapped = (*slot, clock);
    require(
        raw.migration() == live.migration() || ordinary_native(&raw) && ordinary_native(&live),
    )?;
    let earlier = rebind_snapshot(before, aliases)?;
    let bound = rebind_snapshot(after, aliases)?;
    require(bound.starts_with(&earlier))?;
    let names = authors(&bound)?;
    let selected = Page::view(&bound, &Slots::new(&names, &table)?, &table)?;
    for page in [&raw, &live, &selected] {
        require(
            !page.opaque_bytes()
                && page.unbound.is_empty()
                && page.text.is_none()
                && page.attached([parent])?.get(&parent) == Some(&true),
        )?;
        page.verify_placements()?;
        for item in page.items.values() {
            require(
                item.parent != key
                    && item.links.left != key
                    && item.links.right != key
                    && !matches!(item.value,Value::Line(_,_,Some(x)) if x==key),
            )?;
        }
    }
    unchanged_photos(&raw, &selected, key, None)?;
    unchanged_photos(&selected, &live, key, None)?;
    let mut rebound = tail;
    rebound.links.left = mapped;
    require(selected.items.get(&key) == Some(&rebound))?;
    let spans = ranges(&live.items)?;
    require(
        covering(&spans, key).is_none()
            && !live.trees.contains_key(&key)
            && !live.layers.contains_key(&key),
    )?;
    live.distinct(spans)?;
    // Only the new pen may be absent from the authenticated checkpoint.
    // Its predecessor must be the last visible item in both replay orders.
    let old = row(&live, &table, parent, true)?;
    require(
        old.last() == Some(&mapped)
            && matches!(live.items.get(&mapped)?.value, Value::Line(_, _, None)),
    )?;
    // The archived record is physically last. Prove it is also last on
    // the tablet and that none of the already-restored marks changed order.
    let mut order = row(&raw, &table, parent, true)?;
    require(order.pop() == Some(key) && order.last() == Some(&left))?;
    let prefix = Page::view(before, &Slots::new(&authors(before)?, &table)?, &table)?;
    require(row(&prefix, &table, parent, true)? == order)?;
    let portable = |k: Key| (uuid(table[&k.0]), k.1);
    require(
        order
            .into_iter()
            .map(portable)
            .map(|p| aliases.get(&p).copied().unwrap_or(p))
            .eq(old.iter().copied().map(portable)),
    )?;
    let old_left = raw.items.get(&left)?;
    let Value::Line(previous, _, None) = old_left.value else {
        return None;
    };
    let installed_left = live.items.get(&mapped)?;
    require(
        old_left.parent == parent
            && old_left.header[3] == 5
            && installed_left.header == old_left.header
            && installed_left.parent == parent
            && installed_left.value == Value::Line(previous, mapped, None),
    )?;
    // An earlier v2 erase can cover an old source of a proven revival.
    // It must never cover the new pen. Check every interval before aliasing.
    for (&id, item) in &raw.items {
        require(id == key || id.0 != key.0 || key.1 < id.1 || key.1 >= item.end())?;
    }
    // CC455C skips rows with newer origins. Prove the old layer and the
    // installed result agree even if a retired blank is skipped on reopen.
    let physical = |p: &Page, t: &Table| -> Option<Vec<Key>> {
        let mut view = p.clone();
        for (&k, line) in &p.items {
            if line.links.left.1 >= k.1 || line.links.right.1 >= k.1 {
                require(
                    line.value == Value::Empty
                        && line.links.deleted == 1
                        && aliases.contains_key(&(uuid(t[&k.0]), k.1)),
                )?;
                view.items.shift_remove(&k)?;
            }
        }
        row(&view, t, parent, true)
    };
    require(physical(&live, &table)? == old)?;
    for (&id, item) in &selected.items {
        if id == key || item.value == Value::Empty {
            continue;
        }
        let saved = live.items.get(&id)?;
        require(
            saved.header == item.header && saved.parent == item.parent && saved.value == item.value,
        )?;
    }
    require(live.items.iter().all(|(id, item)| {
        item.value == Value::Empty
            || selected
                .items
                .get(id)
                .is_some_and(|other| other.value == item.value)
    }))?;
    let author: Uuid = Sha256::new()
        .chain_update(b"weft/restore/suffix/3")
        .chain_update(source.0)
        .chain_update(source.1.to_le_bytes())
        .chain_update(table[&mapped.0])
        .chain_update(mapped.1.to_le_bytes())
        .finalize()[..16]
        .try_into()
        .ok()?;
    let slot = assign(&mut table, [author], &BTreeSet::new())?.first()?.0;
    let mut last = prior.max_clock().max(mapped.1).max(key.1);
    let target = (slot, reserve_clock(&mut last, 1)?);
    let replacement = (uuid(author), target.1);
    require(!aliases.contains_key(&replacement) && !aliases.values().any(|&v| v == replacement))?;
    tail.links.id = target;
    tail.links.left = mapped;
    tail.value = Value::Line(data, target, None);
    require(live.items.insert(target, tail).is_none())?;
    live.order.push(Record::Item(target));
    let bytes = live.write(
        &current,
        &table,
        installed.len() + after.len() - before.len(),
    )?;
    let edit = native_changes(Some(installed), &bytes)?;
    require(!edit.initial && !edit.is_empty())?;
    let output = native_apply(Some(prior), std::slice::from_ref(&edit))?;
    let actual = Page::view(
        output.page(),
        &Slots::new(&authors(output.page())?, &table)?,
        &table,
    )?;
    actual.verify_placements()?;
    unchanged_photos(&live, &actual, target, None)?;
    require(
        row(&actual, &table, parent, true)?
            .into_iter()
            .eq(old.into_iter().chain([target])),
    )?;
    let active = |p: &Page| -> Option<Vec<_>> {
        Some(
            p.display_order(&table)?
                .into_iter()
                .filter(|id| p.items[id].value != Value::Empty)
                .collect(),
        )
    };
    require(
        active(&actual)? == active(&live)?
            && live.items == actual.items
            && physical(&actual, &table)? == row(&actual, &table, parent, true)?,
    )?;
    Some((edit, output.page().to_vec(), source, replacement))
}

pub(crate) fn append_projected(
    before: &[u8],
    after: &[u8],
    prior: &NativeCheckpoint,
    aliases: &BTreeMap<Portable, Portable>,
) -> Option<(NativeChange, Vec<u8>, Portable, Portable)> {
    append_original(before, after, prior, aliases)
        .map(|(edit, bytes, pen)| (edit, bytes, pen, pen))
        .or_else(|| append_revived(before, after, prior, aliases))
}
