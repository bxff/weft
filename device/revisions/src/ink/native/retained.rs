//! Older writers left a small number of columns with non-editable text
//! identities, or continued a pen erase beyond the native clock limit.
//! Validate these complete observations separately. Neither exception is
//! available to incremental decoders or global identity proofs.
use super::*;

const FIRST: u64 = 1 << 48;

#[derive(Default)]
pub(super) struct Frames {
    pub(super) names: Table,
    chain: Option<(Key, Slot)>,
    count: u64,
}

impl Frames {
    // Paper Pro 3.29 drops these rows. Never truncate, wrap or reuse their
    // IDs. Only recognize one physical chain of empty singleton deletions
    // immediately following an ordinary, already erased pen by that author.
    pub(super) fn retired(&mut self, page: &Page, header: Header, mut b: &[u8]) -> Option<()> {
        require(header == [0, 0, 2, 5])?;
        tag(&mut b, 0x1f)?;
        let parent = read_id(&mut b)?;
        tag(&mut b, 0x2f)?;
        let author = Slot::try_from(var(&mut b)?).ok()?;
        let clock = crate::codec::read_unsigned::<49>(&mut b)?;
        tag(&mut b, 0x3f)?;
        require(var(&mut b)? == u64::from(author))?;
        let left = crate::codec::read_unsigned::<49>(&mut b)?;
        require(clock == FIRST + self.count && b == [0x4f, 0, 0, 0x54, 1, 0, 0, 0])?;
        match (self.chain, page.order.last()?) {
            (None, Record::Item(id)) => {
                let previous = page.items.get(id)?;
                require(
                    *id == (author, left)
                        && author != 0
                        && self.names.contains_key(&author)
                        && parent != ROOT
                        && previous.parent == parent
                        && previous.header == header
                        && previous.value == Value::Empty
                        && previous.links.deleted == 1
                        && previous.links.right == END,
                )?;
                self.chain = Some((parent, author));
            }
            (Some(owner), Record::Raw(row)) => {
                require(row[7] == 5 && owner == (parent, author) && left + 1 == clock)?;
            }
            _ => return None,
        }
        self.count += 1;
        Some(())
    }
}

pub(super) fn read(raw: &[u8]) -> Option<Page<'_>> {
    // Do not build a second scene index for ordinary pen-only pages.
    require(memchr::memmem::find(raw, &[0, 1, 1, 7]).is_some())?;
    let mut context = Frames {
        names: authors(raw)?,
        ..Default::default()
    };
    let slots = Slots::new(&context.names, &context.names)?;
    let page = Page::parse(raw, &slots, None, Some(&mut context))?;
    let text = page.text.as_ref()?;
    require(scene::rows(raw).filter(|row| row[7] == 9).count() == 1)?;
    require(!page.opaque_bytes() && page.images.is_empty() && page.unbound.is_empty())?;
    // No unsupported value may privately refer to one of the protected
    // clocks. Both the stock and SDK list orders must remain determinate.
    require(
        page.items
            .values()
            .all(|i| matches!(i.value, Value::Empty | Value::Group(_) | Value::Line(..))),
    )?;
    if let Some((parent, author)) = context.chain {
        require(
            text.spans().next().is_none()
                && page
                    .layers
                    .values()
                    .any(|n| n.target(0x7c) == Some((0, LIMIT + 1)))
                && page.attached([parent])?.get(&parent) == Some(&true)
                && page
                    .layers
                    .keys()
                    .chain(page.trees.keys())
                    .all(|id| id.0 != author || id.1 >= context.count)
                && page.items.iter().all(|(id, i)| {
                    id.0 != author
                        || id.1 >= context.count
                            && i.parent == parent
                            && i.header[3] == 5
                            && i.value == Value::Empty
                }),
        )?;
    } else {
        require(text.spans().next().is_some())?;
    }
    page.distinct(ranges(&page.items)?)?;
    page.display_order(&context.names)?;
    let pens = page
        .items
        .values()
        .filter_map(|i| matches!(i.value, Value::Line(..)).then_some(i.parent));
    require(page.attached(pens)?.values().all(|live| *live))?;
    Some(page)
}

pub(crate) fn retained_page(raw: &[u8]) -> bool {
    read(raw).is_some()
}

pub(crate) fn retired_erasures(raw: &[u8]) -> bool {
    read(raw).is_some_and(|page| {
        page.order
            .iter()
            .any(|r| matches!(r, Record::Raw(b) if b[7] == 5))
    })
}

/// For a new import or the draft of a text or photo edit. Signed inputs
/// are immutable. Log admission independently verifies the full conversion.
/// The 3.29 reader discards the out-of-range erasures recognized above.
/// Preserve every other frame, including the valid erasure before them.
#[cfg(any(test, target_arch = "wasm32"))]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn import_retired_erases(raw: &[u8]) -> Option<Vec<u8>> {
    Some(without_retired(raw)?.0)
}

// Only a private edit proof may inspect the stripped view of a signed
// page. The exact input and the complete captured observation stay signed.
fn without_retired(raw: &[u8]) -> Option<(Vec<u8>, &[u8])> {
    let page = read(raw)?;
    let mut records = page.order.iter();
    let mut offset = 0;
    let mut clean = HEADER.to_vec();
    let mut skipped = 0;
    for row in scene::rows(raw) {
        // read() rejects unbound lines. Only Frames::retired can leave
        // a raw type-5 frame in a page that passed that proof.
        if let Record::Raw(frame) = records.next()? {
            require(row == *frame)?;
            if row[7] == 5 {
                if skipped == 0 {
                    offset = clean.len();
                }
                skipped += row.len();
                continue;
            }
        }
        clean.extend_from_slice(row);
    }
    require(skipped > 0 && clean.len() + skipped == raw.len() && records.next().is_none())?;
    changes::native_changes(None, &clean)?;
    Some((clean, &raw[offset..offset + skipped]))
}

pub(crate) struct RetiredEdit {
    pub before: Vec<u8>,
    pub next: changes::NativeCheckpoint,
    pub conversion: Option<changes::NativeChange>,
}

// The caller has already selected an exact intact signed observation.
// Reuse ordinary native traversal, erasures, moves and layout proof.
// An omission is never a deletion, even when a reader drops the chain.
pub(crate) fn retired_edit(before: &[u8], after: &[u8]) -> Option<RetiredEdit> {
    follow_retired(None, before, after)
}

pub(crate) fn follow_retired(
    prior: Option<&changes::NativeCheckpoint>,
    before: &[u8],
    after: &[u8],
) -> Option<RetiredEdit> {
    let (old, rows) = without_retired(before)?;
    let clean = without_retired(after);
    let names = authors(after)?;
    let next = if let Some((clean, retained)) = &clean {
        require(rows == *retained)?;
        require(
            authors(before)?
                .iter()
                .all(|(slot, id)| names.get(slot) == Some(id)),
        )?;
        clean.as_slice()
    } else {
        after
    };
    let (merged, full) = prove_file(prior, &old, next, names, clean.is_none())?;
    Some(RetiredEdit {
        before: old,
        next: merged,
        conversion: clean.is_none().then_some(full),
    })
}

// Old writers used complete signed files even after the stock reader
// had dropped the retired records. Do not discard any deletion evidence
// that survived in the preceding proved checkpoint.
pub(crate) fn continued_return(
    prior: Option<&changes::NativeCheckpoint>,
    before: &[u8],
    after: &[u8],
) -> Option<changes::NativeCheckpoint> {
    Some(prove_file(prior, before, after, authors(after)?, true)?.0)
}

fn prove_file(
    prior: Option<&changes::NativeCheckpoint>,
    old: &[u8],
    next: &[u8],
    names: Table,
    ordinary: bool,
) -> Option<(changes::NativeCheckpoint, changes::NativeChange)> {
    {
        let page = Page::read(next, &Slots::new(&names, &names)?)?;
        // A known photo is allowed only in the ordinary result. Its asset
        // must still pass the log's usual reference and content checks.
        require(!page.opaque_bytes() && page.unbound.is_empty())?;
        // Native merging tolerates some generic tombstones. A complete
        // replacement must retain each earlier group erasure as a group,
        // even if another record kind would win during the merge.
        let old_names = authors(old)?;
        let previous = Page::read(old, &Slots::new(&old_names, &names)?)?;
        for item in previous.items.values() {
            if item.header[3] == 8 && item.value == Value::Empty {
                require(page.items.get(&item.links.id) == Some(item))?;
            }
        }
    }
    let delta = changes::native_changes(Some(old), next)?;
    require(delta.original().is_none())?;
    let merged = if let Some(prior) = prior {
        changes::apply_borrowed(Some(prior), &[&delta])?
    } else {
        let initial = changes::native_changes(None, old)?;
        changes::apply_borrowed(None, &[&initial, &delta])?
    };
    let full = changes::native_changes(None, next)?;
    let observed = changes::apply_borrowed(None, &[&full])?;
    if merged.normalized_hash() != observed.normalized_hash() {
        require(ordinary || merged.page() == observed.page())?;
        merged.packed_erases_match(&observed)?;
    }
    Some((merged, full))
}

pub(crate) fn retained_join(base: &[u8], left: &[u8], right: &[u8]) -> Option<Vec<u8>> {
    let mut budget = usize::MAX;
    retained_replay(base, left, right, &[], &mut budget)
}

/// The signed log may supply earlier validated observations when a
/// writer explicitly erased a new pen after an offline fork. A plain
/// three-way merge has no such evidence.
pub(crate) fn retained_replay(
    base: &[u8],
    left: &[u8],
    right: &[u8],
    evidence: &[&[u8]],
    budget: &mut usize,
) -> Option<Vec<u8>> {
    for raw in [base, left, right] {
        *budget = budget.checked_sub(raw.len())?;
    }
    let initial = read(base)?;
    let old = authors(base)?;
    let names = [authors(left)?, authors(right)?];
    let mut table = old.clone();
    let additions = names
        .iter()
        .flat_map(|n| n.values().copied())
        .collect::<BTreeSet<_>>();
    let extra = assign(&mut table, additions, &BTreeSet::new())?;
    let mut retired = BTreeSet::new();
    let mut appended = BTreeMap::new();
    let mut erases = BTreeMap::new();
    let first = initial.text.as_ref()?.last_utf16_clock();
    for (raw, names) in [left, right].into_iter().zip(names) {
        let scene = read(raw)?;
        require(old.iter().all(|(slot, id)| names.get(slot) == Some(id)))?;
        let slots = Slots::new(&names, &table)?;
        let mut rows = scene::rows(raw).zip(&scene.order);
        for (original, before) in scene::rows(base).zip(&initial.order) {
            let (current, after) = rows.next()?;
            if original == current {
                continue;
            }
            if original[7] == 9 && current[7] == 9 {
                let mut extended = base.to_vec();
                add_authors(
                    &mut extended,
                    names
                        .iter()
                        .filter(|(k, _)| !old.contains_key(k))
                        .map(|(&k, &id)| (k, id))
                        .collect(),
                )?;
                require(scene::rows(&extended).find(|r| r[7] == 9)? == current)?;
                continue;
            }
            let Record::Item(id) = before else {
                return None;
            };
            let previous = initial.items.get(id)?;
            let erased = scene.items.get(id)?;
            require(
                before == after
                    && previous.header[3] == 5
                    && matches!(previous.value, Value::Line(_, _, None))
                    && previous.erase(previous.header) == *erased,
            )?;
            retired.insert(*id);
        }
        for (row, _) in rows {
            let block = crate::codec::read_block(&mut &*row)?;
            require(block.header == [0, 0, 2, 5])?;
            let (pen, missing) = Item::read(block.header, block.payload, &slots)?;
            let id = pen.links.id;
            require(missing.is_none() && id.0 != 0 && id.1 > first && pen.links.right == END)?;
            let key = (id.1, table[&id.0]);
            let target = match pen.value {
                Value::Line((mut payload, _), time, None) if time == id || time == ROOT => {
                    pen_payload(&mut payload, pen.header[2], false)?;
                    &mut appended
                }
                Value::Empty if pen.links.deleted == 1 && !evidence.is_empty() => &mut erases,
                _ => return None,
            };
            require(target.insert(key, pen).is_none_or(|other| other == pen))?;
        }
    }
    if !erases.is_empty() {
        // A remapped deletion must still identify one exact immutable
        // pen. Reject an unwitnessed tombstone or a conflicting reuse
        // even when one of the branches has already erased that pen.
        let mut witnessed = BTreeSet::new();
        for raw in evidence {
            *budget = budget.checked_sub(raw.len())?;
            let slots = Slots::new(&authors(raw)?, &table)?;
            for row in scene::rows(raw).skip(initial.order.len()) {
                let block = crate::codec::read_block(&mut &*row)?;
                let (pen, _) = Item::read(block.header, block.payload, &slots)?;
                let (slot, clock) = pen.links.id;
                let key = (clock, *table.get(&slot)?);
                if let Some(erase) = erases.get(&key) {
                    if pen == *erase {
                        continue;
                    }
                    require(
                        matches!(pen.value, Value::Line(..)) && pen.erase(pen.header) == *erase,
                    )?;
                    require(appended.insert(key, pen).is_none_or(|other| other == pen))?;
                    witnessed.insert(key);
                }
            }
        }
        require(witnessed.len() == erases.len())?;
        appended.extend(erases);
    }
    let mut w = Writer {
        data: HEADER.to_vec(),
        ..Default::default()
    };
    for (row, record) in scene::rows(base).zip(&initial.order) {
        if let Record::Item(id) = record {
            if retired.contains(id) {
                let item = initial.items[id];
                item.erase(item.header).write(&mut w);
                continue;
            }
        }
        w.data.extend_from_slice(row);
    }
    add_authors(&mut w.data, extra)?;
    let mut ids = Vec::new();
    for item in appended.into_values() {
        ids.push(item.links.id);
        item.write(&mut w);
    }
    require(w.data.len() <= MAX_BYTES)?;
    let result = read(&w.data)?;
    result.verify(&ids, HashSet::new())?;
    Some(w.data)
}
