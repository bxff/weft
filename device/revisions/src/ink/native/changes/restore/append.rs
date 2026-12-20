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

pub(crate) fn append_projected(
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
    require(
        !aliases.contains_key(&id)
            && !aliases.values().any(|&v| v == id)
            && covering(&ranges(&live.items)?, key).is_none()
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
    let mut expected = row(&selected, &table, parent, false)?;
    require(expected.pop() == Some(key) && selected.items.get(&key) == Some(&tail))?;
    let expected = expected
        .into_iter()
        .map(lookup)
        .collect::<Option<Vec<_>>>()?;
    let mut raw_order = row(&raw, &table, parent, false)?;
    require(raw_order.pop() == Some(key))?;
    let old = row(&live, &table, parent, false)?;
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
                    movement.is_some_and(|m| m.1 > 0)
                        && selected.items.get(&source)?.value == Value::Empty,
                )?;
                live.items[&target] = previous.erase(previous.header);
            }
        } else {
            require(previous.value == item.value)?;
        }
    }
    require(row(&live, &table, parent, false)? == expected)?;
    if let Some(origin) = origin {
        require(lookup(origin)? == origin)?;
    }
    let mapped = lookup(tail.links.left)?;
    if mapped != END {
        require(
            live.items
                .get(&covering(&ranges(&live.items)?, mapped)?)?
                .parent
                == parent,
        )?;
    }
    // CC03E0 rejects newer neighbors. CC44F0 keeps the original link
    // when no such row exists and starts the scan from the beginning.
    // Preserve the native identity and its movement priority in either case.
    if mapped.1 < key.1 {
        tail.links.left = mapped;
    } else {
        require(covering(&ranges(&live.items)?, tail.links.left).is_none())?;
    }
    require(live.items.insert(key, tail).is_none())?;
    live.order.push(Record::Item(key));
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
    unchanged_photos(&live, &actual, key, origin)?;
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
