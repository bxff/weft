//! Restore the confirmed selection by adding a new edit. Never roll back the
//! native author clocks or replace the page under a peer's later ink.
use super::*;
use crate::codec::reserve_clock;

mod append;
pub(crate) use append::append_projected;

// Restore generations belong to individual positions. Earlier revivals of
// some other character must not advance the generation of this character.
type Writer = (Uuid, Vec<Slot>);

pub(in crate::ink::native) struct Restore {
    prior: Vec<Slot>,
    used: Ranges,
    author: Slot,
    clock: u64,
    records: Option<Key>,
    pub(in crate::ink::native) anchored: bool,
    pub(in crate::ink::native) imported: bool,
    pub(super) remapped: BTreeMap<Key, Key>,
}

impl Restore {
    fn record_id(&self, id: Key) -> Key {
        let earlier = self
            .prior
            .iter()
            .find(|&&slot| covering(&self.used, (slot, id.1)).is_none());
        (earlier.copied().unwrap_or(id.0), id.1)
    }

    pub(in crate::ink::native) fn next(&mut self) -> Option<Key> {
        Some((self.author, reserve_clock(&mut self.clock, 1)?))
    }

    pub(in crate::ink::native) fn allocate(&mut self, old: Key, len: u64) -> Option<Key> {
        let (slot, clock) = self
            .records
            .as_mut()
            .map_or((self.author, &mut self.clock), |(slot, clock)| {
                (*slot, clock)
            });
        let id = (slot, reserve_clock(clock, len)?);
        let id = self.record_id(id);
        for offset in 0..len {
            let prior = (old.0, old.1 + offset);
            let new = (id.0, id.1 + offset);
            require(self.remapped.insert(prior, new).is_none())?;
        }
        Some(id)
    }

    pub(in crate::ink::native) fn skip_text(&mut self, len: u64) -> Option<()> {
        let (_, clock) = self.records.as_mut()?;
        *clock = clock.checked_add(len)?;
        require(*clock < LIMIT)
    }

    pub(in crate::ink::native) fn map(&self, id: Key) -> Key {
        self.remapped.get(&id).copied().unwrap_or(id)
    }

    fn restore_items<'a>(
        &mut self,
        page: &mut Page<'a>,
        desired: &Page<'a>,
        table: &Table,
        selected: Option<(Vec<Key>, Placement<'_>)>,
    ) -> Option<()> {
        // A complete import may contain surviving strokes in a different
        // order. Keep existing anchors monotonically within each layer and
        // assign fresh identities to inverted positions. The resulting
        // display and physical order must both match the signed source.
        let displaced = match &selected {
            None => BTreeSet::new(),
            Some((order, strategy)) => displaced_pens(page, desired, table, order, *strategy)?,
        };
        let rebuild = selected.as_ref().and_then(|(_, strategy)| strategy.rebuild);
        let mut retired = BTreeSet::new();
        let mut retained = BTreeSet::new();
        for (&key, item) in &mut page.items {
            if item.value == Value::Empty {
                continue;
            }
            if let Some(target) = desired.items.get(&key).filter(|t| t.value != Value::Empty) {
                if !displaced.contains(&key)
                    && (selected.is_none() || item.header == target.header)
                    && target.parent == item.parent
                    && target.value == item.value
                    && (target.links == item.links
                        || selected.is_some()
                            && item.header == target.header
                            && matches!(item.value, Value::Line(_, _, None)))
                {
                    retained.insert(key);
                    continue;
                }
                // A v2 snapshot writer could reuse a clock after restoring.
                // Retire that item and allocate its replacement below.
                require(self.imported)?;
            }
            require(
                !matches!(item.value, Value::Opaque(..))
                    && !page.extensions.contains_key(&Record::Item(key)),
            )?;
            if rebuild.is_some() && matches!(item.value, Value::Line(_, _, None)) {
                retired.insert(key);
            }
            *item = item.erase(item.header);
        }
        let order = if let Some((order, _)) = selected {
            let actual = desired
                .items
                .iter()
                .filter_map(|(id, i)| (i.value != Value::Empty).then_some(*id))
                .collect::<BTreeSet<_>>();
            require(actual.len() == order.len() && actual == order.iter().copied().collect())?;
            order
        } else {
            desired
                .display_order(table)?
                .into_iter()
                .filter(|key| desired.items[key].value != Value::Empty)
                .collect()
        };
        // An exact, single-item tombstone remains an origin even when
        // another restorer still sees that stroke. Reserve a clock for
        // every target position, including those this writer retains.
        let mut anchored = BTreeMap::new();
        if self.anchored {
            let (slot, base) = self.records?;
            let mut positions = order.clone();
            positions.sort_unstable_by_key(|&(slot, clock)| resolved((slot, clock), table));
            for (index, key) in positions.into_iter().enumerate() {
                if !retained.contains(&key) {
                    let target = &desired.items[&key];
                    let tomb = page.items.get(&key)?;
                    require(
                        matches!(target.value, Value::Line(..))
                            && target.erase(tomb.header) == *tomb,
                    )?;
                    let clock = base.checked_add(index as u64 + 1)?;
                    require(clock < LIMIT)?;
                    anchored.insert(key, self.record_id((slot, clock)));
                }
            }
        }
        // For each insertion find the next still-live item to its right in
        // the same layer. A future restored mark cannot be an origin yet.
        let mut next = BTreeMap::new();
        let mut right = BTreeMap::new();
        for &key in order.iter().rev() {
            let parent = desired.items[&key].parent;
            if !retained.contains(&key) {
                right.insert(key, next.get(&parent).copied().unwrap_or(END));
            }
            if self.anchored || retained.contains(&key) {
                next.insert(parent, key);
            }
        }
        let mut prev = BTreeMap::new();
        for &key in &order {
            let mut item = desired.items[&key];
            if retained.contains(&key) {
                prev.insert(item.parent, key);
                continue;
            }
            require(!desired.extensions.contains_key(&Record::Item(key)))?;
            let id = if let Some(&id) = anchored.get(&key) {
                require(self.remapped.insert(key, id).is_none())?;
                id
            } else {
                self.allocate(key, 1)?
            };
            let bound = right[&key];
            let mut left = if self.anchored {
                key
            } else {
                prev.insert(item.parent, id).unwrap_or(END)
            };
            // A fixed move may still point to the pen just retired
            // here. Start this run after its singleton, otherwise native
            // replay can place the entire run beyond that move.
            let (slot, clock) = item.parent;
            if rebuild.is_some_and(|layers| layers.contains(&(uuid(table[&slot]), clock)))
                && (left == END || retained.contains(&left))
                && bound != END
            {
                let neighbor = &page.items[&bound];
                let at = neighbor.links.left;
                if matches!(neighbor.value, Value::Line(_, _, Some(_)))
                    && retired.contains(&at)
                    && right.get(&at) == Some(&bound)
                {
                    let blank = &page.items[&at];
                    require(blank.parent == item.parent && blank.links.deleted == 1)?;
                    left = at;
                }
            }
            item.links = Links {
                id,
                left,
                right: bound,
                deleted: 0,
            };
            item.value = match item.value {
                Value::Group(node) => Value::Group(node),
                Value::Line(pen, _, _) => Value::Line(pen, id, None),
                Value::Image(p) => Value::Image(p.copy(id)),
                Value::Glyph(raw) => Value::Glyph(raw),
                _ => return None,
            };
            require(page.items.insert(id, item).is_none())?;
        }
        // A raw block may depend on its preceding record. Leave existing
        // physical positions alone. Native origins give the fresh records
        // their display positions when the ordinary edit is replayed.
        let existing: BTreeSet<_> = page
            .order
            .iter()
            .filter_map(|r| match r {
                Record::Item(id) => Some(*id),
                _ => None,
            })
            .collect();
        let display = page.display_order(table)?;
        if self.anchored {
            require(
                display
                    .iter()
                    .copied()
                    .filter(|id| page.items[id].value != Value::Empty)
                    .eq(order.iter().map(|&key| self.map(key))),
            )?;
        }
        let fresh = display.into_iter().filter(|id| !existing.contains(id));
        page.order.extend(fresh.map(Record::Item));
        Some(())
    }

    fn restore_node<'a>(&mut self, node: &mut Node<'a>, target: &Node<'a>) -> Option<()> {
        // An authenticated older SceneInfo may predate the orientation
        // register. Preserve the first assignment and its native stamp.
        // A missing field never resets one that is already present.
        if self.imported
            && node.header[3] == 13
            && node.header == target.header
            && node.header[0] == 0
            && node.extra.is_empty()
            && !node.fields.contains_key(&0x9c)
        {
            if let Some(&orientation) = target.fields.get(&0x9c).filter(|r| r.stamp.1 > 0) {
                node.fields.insert(0x9c, orientation);
            }
        }
        require(node.extra == target.extra && node.fields.keys().eq(target.fields.keys()))?;
        let stamped_size = node.fields.contains_key(&0x8c);
        for (&code, reg) in &mut node.fields {
            let next = match target.fields.get(&code)?.value {
                Field::Ref(key) => Field::Ref(self.map(key)),
                other => other,
            };
            if reg.value != next {
                if node.header[3] == 13 && matches!(code, 0x5c | 0x7c) {
                    // The fallback values share the new field-8 stamp.
                    require(stamped_size)?;
                    reg.value = next;
                    continue;
                }
                *reg = Register {
                    stamp: self.next()?,
                    value: next,
                };
            }
        }
        if node.header[3] == 13 {
            node.bind_size()?;
        }
        Some(())
    }
}

/// Return restored native bytes and an old-to-new map for editable overlay
/// bindings. Public UUIDs use conventional UUID byte order, as in live_lines.
/// Reserve the resulting clocks in the same transaction as this edit.
pub fn native_restore(
    current: &[u8],
    desired: &[u8],
    author: Uuid,
    clock_floor: u64,
) -> Option<(Vec<u8>, BTreeMap<Portable, Portable>)> {
    restore(current, desired, author, clock_floor, Mode::Live, None)
}

/// Concurrent restores of the same erased source records need identical
/// native IDs. Plan with the normal allocator, then bind only the IDs of
/// records being recreated. Property timestamps still advance above the
/// live clocks, including any unrelated strokes made on this copy.
pub(crate) fn recorded_restore(
    current: &[u8],
    desired: &[u8],
    author: Uuid,
    source: [u8; 32],
    annotation: Option<bool>,
) -> Option<(Vec<u8>, BTreeMap<Portable, Portable>)> {
    if annotation == Some(true) {
        return restore_annotation(current, desired, author, 0, true);
    }
    let mode = if annotation == Some(false) {
        Mode::Annotation
    } else {
        Mode::Live
    };
    let (first, aliases) = restore(current, desired, author, 0, mode, None)?;
    if aliases.is_empty() {
        return Some((first, aliases));
    }
    drop(first);
    let mut order = aliases.into_iter().collect::<Vec<_>>();
    order.sort_unstable_by_key(|(_, to)| to.1);
    let mut lineage = Sha256::new()
        .chain_update(b"weft/restore-records/3")
        .chain_update(source);
    for ((writer, clock), _) in &order {
        lineage.update(writer);
        lineage.update(clock.to_be_bytes());
    }
    let lineage = lineage.finalize();
    // A later, deliberate revival following another erasure must not reuse
    // the tombstoned slot. The same prior revivals produce the same next ID.
    let mut occupied: BTreeSet<_> = authors(current)?
        .into_values()
        .chain(authors(desired)?.into_values())
        .collect();
    occupied.extend([SYSTEM, uuid(author)]);
    let existing: BTreeMap<_, _> = authors(current)?
        .into_iter()
        .map(|(slot, id)| (id, slot))
        .collect();
    let fresh = |lineage: &[u8]| {
        let mut prior = Vec::new();
        (0..=Slot::MAX).find_map(|generation| {
            let digest = Sha256::new()
                .chain_update(lineage)
                .chain_update(generation.to_be_bytes())
                .finalize();
            let candidate: Uuid = digest[..16].try_into().ok()?;
            if let Some(&slot) = existing.get(&candidate) {
                prior.push(slot);
            }
            (!occupied.contains(&candidate)).then(|| (candidate, std::mem::take(&mut prior)))
        })
    };
    let strokes = Sha256::new()
        .chain_update(b"weft/restore-strokes/3")
        .chain_update(source)
        .finalize();
    // Keep text runs independent from restored strokes, including when
    // one replica already has all of the target's text.
    let names = authors(desired)?;
    let target = Page::view(desired, &Slots::new(&names, &names)?, &names)?;
    let mut marks = BTreeSet::new();
    for &(slot, clock) in target.items.keys() {
        let name = if slot == 0 {
            SYSTEM
        } else {
            *names.get(&slot)?
        };
        marks.insert((uuid(name), clock));
    }
    drop(target);
    let text = Sha256::new()
        .chain_update(b"weft/restore-text/3")
        .chain_update(source);
    let count = order.iter().filter(|(key, _)| !marks.contains(key)).count();
    let strokes = fresh(&strokes)?;
    let records = if count > 0 {
        fresh(&text.finalize())?
    } else {
        strokes.clone()
    };
    let (bytes, ids) = restore(
        current,
        desired,
        author,
        0,
        mode,
        Some((records, Some(strokes))),
    )
    .or_else(|| {
        restore(
            current,
            desired,
            author,
            0,
            mode,
            Some((fresh(&lineage)?, None)),
        )
    })?;
    require(ids.len() == order.len() && order.iter().all(|(from, _)| ids.contains_key(from)))?;
    Some((bytes, ids))
}

#[derive(Clone, Copy, PartialEq)]
struct Placement<'a> {
    revived: &'a BTreeSet<Portable>,
    independent: &'a BTreeSet<Portable>,
    rebuild: Option<&'a BTreeSet<Portable>>,
}

#[derive(Clone, Copy, PartialEq)]
enum Mode<'a> {
    Live,
    Annotation,
    Import,
    Selected(&'a [Portable], Placement<'a>),
}

/// Only for a virtual blank annotation on a source page. Its placeholder
/// author can differ from that of the first real PDF or EPUB annotation.
pub(crate) fn restore_annotation(
    current: &[u8],
    desired: &[u8],
    author: Uuid,
    clock_floor: u64,
    absent_current: bool,
) -> Option<(Vec<u8>, BTreeMap<Portable, Portable>)> {
    if absent_current {
        // A first annotation can come from an archived draft. Start its
        // new layer with that file's actual native migration identity, so
        // subsequent restores can still prove a common origin.
        let names = authors(desired)?;
        let target = Page::view(desired, &Slots::new(&names, &names)?, &names)?;
        let Opaque::Migration(header, (slot, _), flags) = target.migration()? else {
            return None;
        };
        require(ordinary_native(&target) && header[0] == 0)?;
        let basis = new_page(&[*names.get(slot)?], Some((*header, flags)))?;
        return restore(&basis, desired, author, clock_floor, Mode::Live, None);
    }
    restore(
        current,
        desired,
        author,
        clock_floor,
        Mode::Annotation,
        None,
    )
}

/// Authenticated v1/v2 snapshots alone can prove replacement at a reused
/// clock. A sparse PDF's first annotation and its virtual empty layer can
/// also have distinct native authors. Never cross independent conversions.
pub(crate) fn import_snapshot(
    current: &[u8],
    desired: &[u8],
    author: Uuid,
) -> Option<(Vec<u8>, BTreeMap<Portable, Portable>)> {
    restore(current, desired, author, 0, Mode::Import, None)
}

// Find the longest subsequence of existing strokes which keeps its
// relative order in both snapshots. Every candidate has a unique rank.
// This leaves a single moved pen to reissue on a one-place rotation.
fn longest_run(rows: &[(Key, usize)]) -> Vec<Key> {
    let mut best = Vec::<usize>::new();
    let mut previous = Vec::with_capacity(rows.len());
    for (i, &(_, rank)) in rows.iter().enumerate() {
        let at = best.partition_point(|&j| rows[j].1 < rank);
        previous.push(at.checked_sub(1).map(|n| best[n]));
        if at == best.len() {
            best.push(i);
        } else {
            best[at] = i;
        }
    }
    let mut result = Vec::with_capacity(best.len());
    let mut tail = best.last().copied();
    while let Some(i) = tail {
        result.push(rows[i].0);
        tail = previous[i];
    }
    result.reverse();
    result
}

// Non-pen records, movements and their original placements are fixed.
// Select independent pen runs only between successive fixed positions.
fn anchors(rows: &[(Key, usize)], fixed: &BTreeSet<Key>) -> Option<Vec<Key>> {
    let mut kept = Vec::new();
    let mut start = 0;
    let mut lower = 0;
    for i in 0..=rows.len() {
        let (key, upper) = rows.get(i).copied().unwrap_or((END, usize::MAX));
        if i < rows.len() && !fixed.contains(&key) {
            continue;
        }
        require(lower <= upper)?;
        let available = rows[start..i]
            .iter()
            .copied()
            .filter(|&(_, rank)| (lower..upper).contains(&rank))
            .collect::<Vec<_>>();
        kept.extend(longest_run(&available));
        if i < rows.len() {
            kept.push(key);
            start = i + 1;
            lower = upper + 1;
        }
    }
    Some(kept)
}

fn ordering(
    page: &Page<'_>,
    table: &Table,
    physical: bool,
) -> Option<BTreeMap<Portable, Vec<Key>>> {
    let mut rows = BTreeMap::<_, Vec<_>>::new();
    let spans = ranges(&page.items)?;
    for row in page.items.values() {
        for origin in [row.links.left, row.links.right] {
            if let Some(id) = covering(&spans, origin) {
                require(page.items.get(&id)?.parent == row.parent)?;
            }
        }
        let (slot, clock) = row.parent;
        rows.entry((uuid(*table.get(&slot)?), clock))
            .or_default()
            .push(row.links);
    }
    rows.into_iter()
        .map(|(parent, row)| {
            let items = row
                .iter()
                .map(|&r| sequence_item(r, u64::from(r.deleted.max(1)), table))
                .collect::<Vec<_>>();
            let seq = if physical {
                crate::order::file_sequence(items).ok()?
            } else {
                crate::order::sequence(&items, true).ok()?
            };
            Some((
                parent,
                seq.into_iter()
                    .filter_map(|i| {
                        let key = row[i].id;
                        (page.items[&key].value != Value::Empty).then_some(key)
                    })
                    .collect(),
            ))
        })
        .collect()
}

fn displaced_pens(
    page: &Page<'_>,
    desired: &Page<'_>,
    table: &Table,
    order: &[Key],
    strategy: Placement<'_>,
) -> Option<BTreeSet<Key>> {
    let mut unplaced = BTreeSet::new();
    let mut candidates = BTreeMap::<_, Vec<Key>>::new();
    let mut fixed = BTreeSet::new();
    for (&id, item) in &desired.items {
        if strategy.revived.contains(&(uuid(table[&id.0]), id.1)) {
            fixed.insert(id);
        }
        match item.value {
            Value::Line(_, _, Some(first)) => fixed.extend([id, first]),
            Value::Line(_, _, None) | Value::Empty => (),
            _ => {
                fixed.insert(id);
            }
        }
    }
    for &key in order {
        let Some(item) = page.items.get(&key) else {
            continue;
        };
        let target = desired.items.get(&key)?;
        if item.value != Value::Empty
            && item.header == target.header
            && item.parent == target.parent
            && item.value == target.value
            && (target.links == item.links || matches!(item.value, Value::Line(_, _, None)))
        {
            unplaced.insert(key);
            if let Some(layers) = strategy.rebuild {
                let (slot, clock) = item.parent;
                if !fixed.contains(&key) && layers.contains(&(uuid(table[&slot]), clock)) {
                    continue;
                }
            }
            candidates.entry(item.parent).or_default().push(key);
        }
    }
    // A pen can stay only if both native load and chronological merge
    // retain the same relative order around it.
    for physical in [false, true] {
        let actual = ordering(page, table, physical)?;
        for (&(slot, clock), keys) in &mut candidates {
            let row = actual.get(&(uuid(*table.get(&slot)?), clock))?;
            let ranks = row
                .iter()
                .enumerate()
                .map(|(rank, &key)| (key, rank))
                .collect::<BTreeMap<_, _>>();
            let ranked = keys
                .iter()
                .map(|k| Some((*k, *ranks.get(k)?)))
                .collect::<Option<Vec<_>>>()?;
            *keys = anchors(&ranked, &fixed).or_else(|| {
                // Only a crossed pair of fixed positions can reach here.
                // A prior, independent restoration has no native movement
                // identity left. It can change position in this layer.
                let mut hard = BTreeSet::new();
                for &(id, _) in &ranked {
                    if fixed.contains(&id)
                        && !strategy.independent.contains(&(uuid(table[&id.0]), id.1))
                    {
                        hard.insert(id);
                    }
                }
                let mut row = ranked;
                if strategy
                    .rebuild
                    .is_some_and(|layers| layers.contains(&(uuid(table[&slot]), clock)))
                {
                    row.retain(|(id, _)| hard.contains(id));
                }
                anchors(&row, &hard)
            })?;
        }
    }
    for key in candidates.values().flatten() {
        unplaced.remove(key);
    }
    require(
        unplaced
            .iter()
            .all(|k| matches!(page.items[k].value, Value::Line(..))),
    )?;
    Some(unplaced)
}

// Alias substitution can give a left origin a newer clock than the
// stroke that follows it. Obtain the source order before relabeling, with
// both the native file reader and canonical replay as independent checks.
fn signed_order(
    bytes: &[u8],
    expected: &BTreeMap<Portable, Vec<Portable>>,
    failed: &mut BTreeSet<Portable>,
) -> Option<()> {
    let mut table = authors(bytes)?;
    let page = Page::view(bytes, &Slots::new(&table, &table)?, &table)?;
    table.insert(0, SYSTEM);
    require(
        !page.opaque_bytes()
            && page.text.as_ref().is_none_or(|text| !text.has_extra())
            && page.unbound.is_empty(),
    )?;
    page.valid_ranges(RangeUse::Identity)?;
    page.verify_placements()?;
    for physical in [true, false] {
        let actual = ordering(&page, &table, physical)?;
        for (&layer, row) in &actual {
            let wanted = expected.get(&layer).into_iter().flatten().copied();
            if !row
                .iter()
                .map(|&(slot, clock)| (uuid(table[&slot]), clock))
                .eq(wanted)
            {
                failed.insert(layer);
            }
        }
        failed.extend(
            expected
                .keys()
                .filter(|id| !actual.contains_key(id))
                .copied(),
        );
    }
    Some(())
}

// The file's physical order is authoritative at import. Native replay may
// have retired a competing placement. Filter by the independently verified
// set of survivors, never by the aliases we are about to allocate.
fn physical_selection(raw: &[u8], signed: &[u8]) -> Option<Vec<Portable>> {
    let mut names = authors(raw)?;
    let page = Page::view(raw, &Slots::new(&names, &names)?, &names)?;
    require(
        !page.opaque_bytes()
            && page.text.as_ref().is_none_or(|text| !text.has_extra())
            && page.unbound.is_empty(),
    )?;
    page.valid_ranges(RangeUse::Identity)?;
    page.verify_placements()?;
    names.insert(0, SYSTEM);
    let mut table = authors(signed)?;
    let live = Page::view(signed, &Slots::new(&table, &table)?, &table)?;
    table.insert(0, SYSTEM);
    let mut keep = live
        .items
        .iter()
        .filter(|(_, r)| r.value != Value::Empty)
        .map(|(&(s, c), r)| ((uuid(table[&s]), c), (uuid(table[&r.parent.0]), r.parent.1)))
        .collect::<BTreeMap<_, _>>();
    let physical = ordering(&page, &names, true)?;
    let mut order = Vec::with_capacity(keep.len());
    for (parent, row) in physical {
        for (slot, clock) in row {
            let id = (uuid(names[&slot]), clock);
            if let Some(layer) = keep.remove(&id) {
                require(layer == parent)?;
                order.push(id);
            }
        }
    }
    require(keep.is_empty())?;
    Some(order)
}

// Recover the native move frames before positioning independent pens.
// A new placement cannot be allocated a restore clock. Its original ID
// determines which competing move survives, including after an erase.
#[derive(Default)]
struct MovementPlan {
    revived: BTreeSet<Portable>,
    independent: BTreeSet<Portable>,
    retired_winners: BTreeSet<Portable>,
    alternate_erasures: BTreeSet<Portable>,
    preserve_evidence: bool,
    original_erase: bool,
    generated: BTreeSet<Id>,
    preserved: BTreeMap<Portable, Preserved>,
    staged: Option<Moves>,
}

struct Preserved {
    left: bool,
    right: bool,
    origin: bool,
}

struct Moves {
    checkpoint: NativeCheckpoint,
    observation: Vec<u8>,
}

// An archived pen can explicitly name an earlier placement that none of
// the files contains. Preserve that family without inventing a source.
// A physical predecessor can have a covered tail, so inspect its actual
// records instead of trying to normalize its entire sequence.
fn absent_origins(page: &Page, missing: &BTreeMap<Key, Key>) -> Option<()> {
    require(!page.opaque_bytes() && page.unbound.is_empty())?;
    let ids = missing.keys().copied().collect::<BTreeSet<_>>();
    let clear = |start: Key, end| ids.range(start..(start.0, end)).next().is_none();
    if let Some(text) = &page.text {
        require(text.excludes(&ids) && text.spans().all(|(id, end)| clear(id, end)))?;
    }
    for id in &ids {
        require(!page.layers.contains_key(id) && !page.trees.contains_key(id))?;
    }
    for tree in page.trees.values() {
        require(!ids.contains(&tree.node) && !ids.contains(&tree.parent))?;
    }
    for node in page.layers.values().chain(page.info.iter()) {
        for field in node.fields.values() {
            require(!matches!(field.value, Field::Ref(id) if ids.contains(&id)))?;
        }
    }
    for (&key, item) in &page.items {
        require(clear(key, item.end()) && !ids.contains(&item.parent))?;
        for link in [item.links.left, item.links.right] {
            require(missing.get(&link).is_none_or(|p| *p == item.parent))?;
        }
        match item.value {
            Value::Line(_, _, Some(from)) => {
                require(missing.get(&from).is_none_or(|p| *p == item.parent))?
            }
            Value::Image(image) => require(image.origin().is_none_or(|from| !ids.contains(&from)))?,
            Value::Group(id) => require(!ids.contains(&id))?,
            _ => (),
        }
    }
    Some(())
}

fn family_winner(checkpoint: &NativeCheckpoint, first: Id) -> Option<Id> {
    let winners = &checkpoint.view.evidence.winners;
    let i = winners.binary_search_by_key(&first, |m| m.0).ok()?;
    Some(winners[i].1)
}

// A restored copy can have different neighbors from the native pen.
// Match the original singleton, including both links, before using its
// movement family. A live copy must still be an independent pen with
// the original payload and the stamp allocated by the restoration.
fn original_family(
    current: &NativeCheckpoint,
    raw: &Page,
    live: &Page,
    table: &Table,
    first: Key,
    alias: Key,
    parent: Key,
) -> Option<()> {
    let source = raw.items.get(&first)?;
    let copy = live.items.get(&alias)?;
    // A signed selection can carry the independent restoration without
    // having ever installed the first pen on this page. Prove the gap
    // across every native namespace. A span covering it is not a gap.
    if let Some(original) = live.items.get(&first) {
        require(
            original.parent == parent
                && matches!(original.header, [0, 0 | 2, 2, 5])
                && *original == source.erase(original.header),
        )?;
    } else {
        require(matches!(source.value, Value::Line(_, _, None)))?;
        absent_origins(live, &BTreeMap::from([(first, parent)]))?;
    }
    require(
        first != alias
            && first.0 != 0
            && alias.0 != 0
            && first.1 > 0
            && first.1 < alias.1
            && [source, copy]
                .iter()
                .all(|row| row.parent == parent && matches!(row.header, [0, 0 | 2, 2, 5]))
            && copy.header == source.header
            && match source.value {
                Value::Empty => {
                    source.links.deleted == 1
                        && copy.value == Value::Empty
                        && copy.links.deleted == 1
                }
                Value::Line(pen, _, None) => {
                    copy.value == Value::Line(pen, alias, None)
                        && source.links.deleted == 0
                        && copy.links.deleted == 0
                }
                _ => false,
            },
    )?;
    let ids = [resolved(first, table), resolved(alias, table)];
    let evidence = &current.view.evidence;
    require(
        ids.iter().all(|id| {
            evidence.generated.binary_search(id).is_err() && !evidence.implicit.contains(id)
        }) && evidence
            .winners
            .iter()
            .all(|(family, winner)| *family != ids[1] && !ids.contains(winner)),
    )
}

fn stage_moves(
    current: &NativeCheckpoint,
    raw: &[u8],
    signed: &NativeCheckpoint,
    aliases: &BTreeMap<Portable, Portable>,
    append_base: Option<&[u8]>,
    previous_raw: Option<&[u8]>,
) -> Option<MovementPlan> {
    let mut plan = MovementPlan::default();
    let installed = authors(current.page())?;
    let names = authors(raw)?;
    let mut table = installed.clone();
    table.insert(0, SYSTEM);
    extend_authors(&mut table, &names)?;
    let source = Page::view(raw, &Slots::new(&names, &table)?, &table)?;
    if (append_base.is_some() || current.view.evidence.winners.is_empty())
        && !source
            .items
            .values()
            .any(|i| matches!(i.value, Value::Line(_, _, Some(_))))
    {
        return Some(plan);
    }
    let bound = rebind_snapshot(raw, aliases)?;
    let names = authors(&bound)?;
    extend_authors(&mut table, &names)?;
    let projected = Page::view(&bound, &Slots::new(&names, &table)?, &table)?;
    let previous = if let Some(bytes) = previous_raw {
        let names = authors(bytes)?;
        extend_authors(&mut table, &names)?;
        Some(Page::view(bytes, &Slots::new(&names, &table)?, &table)?)
    } else {
        None
    };
    let mut live = Page::view(current.page(), &Slots::new(&installed, &table)?, &table)?;
    let mut targets = BTreeMap::<_, usize>::new();
    for id in aliases.values() {
        *targets.entry(*id).or_default() += 1;
    }
    let spans = ranges(&live.items)?;
    let implicit = current
        .view
        .evidence
        .implicit
        .iter()
        .copied()
        .collect::<BTreeSet<_>>();
    let raw_spans = ranges(&source.items)?;
    let bound_spans = ranges(&projected.items)?;
    let portable = |(slot, clock): Key| (uuid(table[&slot]), clock);
    let binding = |id: Key| {
        let original = portable(id);
        require(!targets.contains_key(&original))?;
        let Some(&target) = aliases.get(&original) else {
            return Some(original);
        };
        require(targets.get(&target) == Some(&1) && !aliases.contains_key(&target))?;
        Some(target)
    };
    let assigned = |id: Key| {
        let target = binding(id)?;
        if target != portable(id) {
            require(
                covering(&raw_spans, id) == Some(id) && source.items.get(&id)?.links.deleted <= 1,
            )?;
        }
        Some(target)
    };
    let generated = |cp: &NativeCheckpoint, key| {
        cp.view
            .evidence
            .generated
            .binary_search(&resolved(key, &table))
            .is_ok()
    };
    let slots = table
        .iter()
        .map(|(&s, &u)| (u, s))
        .collect::<BTreeMap<_, _>>();
    if append_base.is_none() && !current.view.evidence.generated.is_empty() {
        let mut echoes = BTreeMap::new();
        let mut nested = BTreeSet::new();
        // An explicit erase that already has the same bytes as a generated
        // singleton cannot be represented by a delta from current.page().
        for &(author, clock) in &current.view.evidence.generated {
            let old = (*slots.get(&author)?, clock);
            // A singleton already in the authenticated physical predecessor
            // is an echo. It cannot author a fresh deletion of this loser.
            if let Some(row) = source.items.get(&old) {
                if row.value == Value::Empty
                    && row.links.deleted == 1
                    && previous.as_ref().and_then(|p| p.items.get(&old)) == Some(row)
                    && live.items.get(&old) == Some(row)
                    && projected.items.get(&old) == Some(row)
                    && binding(old)? == portable(old)
                {
                    continue;
                }
            }
            if let Some(id) = covering(&bound_spans, old) {
                let row = projected.items.get(&id)?;
                if matches!(row.header[3], 5 | 8) && row.value == Value::Empty {
                    // Rebinding keeps a compact erase at its original clocks.
                    // It can repeat a signed retirement, but it cannot
                    // author a new erase of a revival or a losing placement.
                    let raw = source.items.get(&id)?;
                    let target = binding(old)?;
                    let copy = (*slots.get(&uuid(target.0))?, target.1);
                    require(
                        covering(&raw_spans, old) == Some(id)
                            && raw.links.deleted > 1
                            && matches!(raw.header, [0, 0 | 2, 2, 5])
                            && previous.as_ref()?.items.get(&id) == Some(raw)
                            && binding(raw.links.left)? == portable(row.links.left)
                            && binding(raw.links.right)? == portable(row.links.right)
                            && copy.0 != 0,
                    )?;
                    let erased = |key| {
                        let erased = live.items.get(&key)?;
                        require(
                            covering(&spans, key) == Some(key)
                                && !implicit.contains(&resolved(key, &table))
                                && erased.parent == raw.parent
                                && erased.value == Value::Empty
                                && erased.links.deleted == 1
                                && matches!(erased.header, [0, 0 | 2, 2, 5]),
                        )
                    };
                    erased(old)?;
                    if copy == old {
                        // Only the first position carries the links needed
                        // to identify the exact generated singleton.
                        require(
                            id == old
                                && raw == row
                                && live.items.get(&old)? == &raw.erase(raw.header),
                        )?;
                    } else {
                        require(id != old && copy.1 > old.1 && !generated(current, copy))?;
                        erased(copy)?;
                        if let Some(inner) = source.items.get(&old) {
                            // Some writers also keep a singleton beneath the
                            // erase. Only this exact row can move to the copy.
                            let mapped = projected.items.get(&copy)?;
                            require(
                                previous.as_ref()?.items.get(&old) == Some(inner)
                                    && live.items.get(&old)? == inner
                                    && mapped.value == Value::Empty
                                    && mapped.header == inner.header
                                    && mapped.parent == inner.parent
                                    && mapped.links.deleted == 1
                                    && binding(inner.links.left)? == portable(mapped.links.left)
                                    && binding(inner.links.right)? == portable(mapped.links.right),
                            )?;
                            nested.insert(old);
                            nested.insert(copy);
                        }
                        echoes.insert(copy, None);
                    }
                    echoes.insert(old, Some(id));
                    plan.generated.insert(resolved(old, &table));
                    continue;
                }
            }
            if let Some(id) = covering(&raw_spans, old) {
                let row = source.items.get(&id)?;
                if matches!(row.header[3], 5 | 8) && row.value == Value::Empty {
                    // A prior explicit restore can bind this archival
                    // singleton to a different, independently live pen.
                    let target = assigned(id)?;
                    require(row.links.deleted == 1 && target != portable(id))?;
                    let key = (*slots.get(&uuid(target.0))?, target.1);
                    let replacement = live.items.get(&key)?;
                    require(
                        covering(&spans, key) == Some(key)
                            && !generated(current, key)
                            && !implicit.contains(&resolved(key, &table))
                            && matches!(replacement.header[3], 5 | 8)
                            && replacement.parent == row.parent
                            && replacement.links.deleted <= 1
                            && matches!(replacement.value, Value::Line(_, _, None) | Value::Empty)
                            && projected.items.get(&key)?.value == Value::Empty,
                    )?;
                }
            }
        }
        if !echoes.is_empty() {
            // Exclude other nested erases, re-use of a copy and references as
            // movement origins. Check actual rows without expanding runs.
            for (page, rebound) in [
                (previous.as_ref()?, false),
                (&source, false),
                (&projected, true),
            ] {
                for (&key, item) in &page.items {
                    require(
                        echoes
                            .range(key..(key.0, item.end()))
                            .all(|(&member, &owner)| {
                                owner == Some(key)
                                    || (key == member
                                        && nested.contains(&member)
                                        && owner.is_none() == rebound)
                            }),
                    )?;
                    let origin = match item.value {
                        Value::Line(_, _, from) => from,
                        Value::Image(image) => image.origin(),
                        _ => None,
                    };
                    require(origin.is_none_or(|id| !echoes.contains_key(&id)))?;
                }
            }
            let ids = echoes
                .keys()
                .map(|&id| resolved(id, &table))
                .collect::<BTreeSet<_>>();
            require(
                current
                    .view
                    .evidence
                    .winners
                    .iter()
                    .all(|(origin, winner)| !ids.contains(origin) && !ids.contains(winner)),
            )?;
            plan.preserve_evidence = true;
        }
    }
    let mut insertions = 0;
    let mut anchors = BTreeSet::new();
    let mut missing = BTreeMap::new();
    let mut fresh = BTreeMap::new();
    let mut superseded = BTreeMap::new();
    let mut forward = None;
    require(source.items.len() == projected.items.len())?;
    for ((&id, old), (&key, &item)) in source.items.iter().zip(&projected.items) {
        let Value::Line(_, stamp, Some(first)) = old.value else {
            continue;
        };
        require(assigned(id)? == portable(key))?;
        let appended = append_base.is_some() && source.order.last() == Some(&Record::Item(id));
        if id != key {
            // Only a prior explicit revival can already represent this
            // archived move with an independent pen at another identity.
            let prior = live.items.get(&key)?;
            require(
                !appended
                    && covering(&spans, key) == Some(key)
                    && !generated(current, key)
                    && !implicit.contains(&resolved(key, &table))
                    && prior.header == item.header
                    && prior.parent == item.parent,
            )?;
            if prior.value == Value::Empty {
                require(generated(signed, id) && prior.links.deleted == 1)?;
                continue;
            }
            // Rebinding clears a movement's stamp and first placement.
            // An ordinary pen reused at the same clock can look identical
            // after that rewrite. Compare the archived record first.
            if let Some(before) = &previous {
                let earlier = before.items.get(&id)?;
                require(
                    earlier.header == old.header
                        && earlier.parent == old.parent
                        && earlier.value == old.value,
                )?;
            }
            require(prior.value == item.value && matches!(item.value, Value::Line(_, _, None)))?;
            if generated(signed, id) {
                // The alias is an independently revived pen. A signed
                // higher placement can explicitly retire that replacement,
                // never the archived loser's original movement witness.
                require(previous.as_ref()?.items.get(&id) == Some(old))?;
                let family = resolved(first, &table);
                let winners = &signed.view.evidence.winners;
                let i = winners
                    .binary_search_by_key(&family, |entry| entry.0)
                    .ok()?;
                let winner = winners[i].1;
                let higher = source.items.get(&(*slots.get(&winner.0)?, winner.1))?;
                require(superseded.insert(first, (id, higher.links.id)).is_none())?;
                require(
                    rank(winner) > rank(resolved(id, &table))
                        && higher.parent == old.parent
                        && matches!(higher.value,Value::Line(_,_,Some(origin)) if origin == first),
                )?;
            } else {
                plan.revived.insert(portable(key));
            }
            continue;
        }
        let Value::Line(_, _, Some(from)) = item.value else {
            return None;
        };
        if generated(signed, id) {
            plan.generated.insert(resolved(key, &table));
        }
        let earlier = previous.as_ref().and_then(|p| p.items.get(&id));
        if let Some(previous) = live.items.get(&key) {
            require(!appended)?;
            if let Value::Line(pen, time, Some(family)) = previous.value {
                // An earlier restore can subsequently rebind the original
                // pen or a neighbor. Keep an established movement's own
                // links if each is the raw or the proven rebound reference.
                require(
                    previous.header == old.header
                        && previous.parent == old.parent
                        && old.value == Value::Line(pen, time, Some(first)),
                )?;
                let retained = |saved, raw, bound| {
                    if saved == raw {
                        return Some(true);
                    }
                    require(saved == bound && binding(raw)? == portable(bound))?;
                    Some(false)
                };
                plan.preserved.insert(
                    portable(id),
                    Preserved {
                        left: retained(previous.links.left, old.links.left, item.links.left)?,
                        right: retained(previous.links.right, old.links.right, item.links.right)?,
                        origin: retained(family, first, from)?,
                    },
                );
            } else {
                let winner = family_winner(current, resolved(from, &table)).or_else(|| {
                    // A later rival may already have hidden a move that
                    // retained its physical family before this alias.
                    require(earlier == Some(old))?;
                    original_family(current, &source, &live, &table, first, from, item.parent)?;
                    family_winner(current, resolved(first, &table))
                })?;
                require(
                    generated(signed, id)
                        && generated(current, key)
                        && rank(winner) > rank(resolved(key, &table))
                        && *previous == item.erase(item.header),
                )?;
            }
            continue;
        }
        require(stamp == id && id.0 != 0 && first.0 != 0 && first.1 > 0 && first.1 < id.1)?;
        require(
            assigned(old.links.left)? == portable(item.links.left)
                && assigned(old.links.right)? == portable(item.links.right),
        )?;
        let family = assigned(first)?;
        if item.links.left.1 >= key.1 {
            // A previous alias can put the translated neighbor in the
            // future. CC03E0 rejects that link. Preserve the archived one
            // only for the exact single-frame append and signed neighbor.
            let left = old.links.left;
            let neighbor = source.items.get(&left)?;
            let saved = live.items.get(&item.links.left)?;
            absent_origins(&live, &BTreeMap::from([(left, item.parent)]))?;
            require(
                appended
                    && old.links.right == END
                    && item.links.right == END
                    && first == from
                    && left != END
                    && left.1 < key.1
                    && previous.as_ref()?.items.get(&left) == Some(neighbor)
                    && covering(&spans, left).is_none()
                    && neighbor.parent == item.parent
                    && saved.parent == item.parent
                    && saved.header == neighbor.header
                    && matches!(saved.value, Value::Line(_, _, None))
                    && saved.value == projected.items.get(&item.links.left)?.value,
            )?;
            forward = Some((key, left, item.value));
            plan.preserved.insert(
                portable(id),
                Preserved {
                    left: true,
                    right: true,
                    origin: true,
                },
            );
        }
        // Rebinding an original pen to a later clock cannot explain
        // this move. Only the exact one-frame append on the authenticated
        // predecessor can keep the earlier original family.
        let prior_winner = if appended && first != from && append_base == previous_raw {
            family_winner(current, resolved(first, &table)).filter(|winner| {
                source.items.get(&first).is_some_and(|r| {
                    r.value == Value::Empty
                        || matches!(r.value, Value::Line(_, _, None))
                            && (from.1 >= key.1
                                || !aliases.contains_key(&(uuid(winner.0), winner.1))
                                    && signed.view.evidence.generated.binary_search(winner).is_ok())
                })
            })
        } else {
            None
        };
        let origin = if from.1 >= key.1 || prior_winner.is_some() {
            let prior = previous.as_ref()?;
            let original = source.items.get(&first)?;
            require(
                appended
                    && append_base == previous_raw
                    && first.0 == key.0
                    && old.links.left == item.links.left
                    && old.links.left != first
                    && old.links.right == END
                    && item.links.right == END
                    && old.links.left.1 < key.1
                    && !prior.items.contains_key(&key)
                    && prior.items.get(&first) == Some(original)
                    && covering(&raw_spans, first) == Some(first)
                    && covering(&bound_spans, from) == Some(from)
                    && covering(&spans, first).is_none_or(|key| key == first)
                    && covering(&spans, from) == Some(from)
                    && projected.items.get(&from)?.value == live.items.get(&from)?.value
                    && !generated(signed, first)
                    && !generated(signed, id),
            )?;
            original_family(current, &source, &live, &table, first, from, item.parent)?;
            if let Some(winner) = prior_winner {
                let previous = (*slots.get(&winner.0)?, winner.1);
                let held = prior.items.get(&previous)?;
                require(
                    held.parent == item.parent
                        && matches!(held.value,Value::Line(_,t,Some(f)) if t==previous && f==first)
                        && live.items.get(&previous) == Some(held)
                        && generated(signed, previous)
                        && rank(resolved(key, &table)) > rank(winner),
                )?;
            }
            plan.original_erase = true;
            forward = Some((key, old.links.left, old.value));
            plan.preserved.insert(
                portable(id),
                Preserved {
                    left: true,
                    right: true,
                    origin: true,
                },
            );
            first
        } else {
            from
        };
        require(
            family == portable(from)
                && item.links.right.1 < key.1
                && from.0 != 0
                && from.1 > 0
                && origin.1 < key.1
                && covering(&spans, key).is_none()
                && (append_base.is_none() || appended),
        )?;
        if origin != from {
            anchors.insert(key);
            continue;
        }
        let Some(original) = source.items.get(&first) else {
            require(
                first == from
                    && first.0 == id.0
                    && first != old.links.left
                    && first != old.links.right
                    && !previous.as_ref()?.items.contains_key(&id),
            )?;
            require(
                missing
                    .insert(first, item.parent)
                    .is_none_or(|previous| previous == item.parent),
            )?;
            fresh.insert(key, item.parent);
            anchors.insert(key);
            continue;
        };
        require(
            covering(&raw_spans, first) == Some(first)
                && original.parent == old.parent
                && original.header[3] == 5
                && original.links.deleted <= 1
                && matches!(original.value, Value::Line(..) | Value::Empty),
        )?;
        require(covering(&bound_spans, from) == Some(from))?;
        let anchor = projected.items.get(&from)?;
        if let Some(installed) = live.items.get(&from) {
            require(
                covering(&spans, from) == Some(from)
                    && !implicit.contains(&resolved(from, &table))
                    && installed.parent == item.parent
                    && installed.header == anchor.header
                    && installed.links.deleted <= 1
                    && (installed == anchor
                        || first != from
                            && matches!(anchor.value, Value::Line(_, _, None))
                            && installed.value == anchor.value
                        || matches!(installed.value, Value::Line(..))
                            && installed.erase(anchor.header) == *anchor
                        || generated(current, from) && *installed == anchor.erase(anchor.header)),
            )?;
        } else {
            require(append_base.is_none() && first == from && covering(&spans, from).is_none())?;
            anchors.insert(from);
        }
        anchors.insert(key);
    }
    if let Some(prior) = previous.as_ref().filter(|_| !plan.revived.is_empty()) {
        // The alias destination must be a self-stamped ordinary pen with
        // no dependent placement, even a hidden or already erased one.
        let mut dependent = BTreeSet::new();
        for &(origin, winner) in &current.view.evidence.winners {
            dependent.insert((uuid(origin.0), origin.1));
            let old = (uuid(winner.0), winner.1);
            // A retired native winner can have an independent restoration.
            // Its singleton and winner evidence stay at the original ID.
            let retired = || {
                require(plan.revived.contains(aliases.get(&old)?))?;
                let key = (*slots.get(&winner.0)?, winner.1);
                let raw = source.items.get(&key)?;
                let blank = live.items.get(&key)?;
                let Value::Line(_, _, Some(first)) = raw.value else {
                    return None;
                };
                let preserved = |from, to: Id| {
                    let value = portable(from);
                    let held = (uuid(to.0), to.1);
                    binding(from).is_some_and(|mapped| value == held || mapped == held)
                };
                require(
                    covering(&spans, key) == Some(key)
                        && !generated(current, key)
                        && !implicit.contains(&winner)
                        && blank.parent == raw.parent
                        // A version-2 pen and its erase record can declare
                        // different minimum reader versions.
                        && (blank.header == raw.header
                            || matches!(
                                (raw.header, blank.header),
                                ([0, 0 | 2, 2, 5], [0, 0 | 2, 2, 5])
                            ))
                        && blank.value == Value::Empty
                        && blank.links.deleted == 1
                        && preserved(first, origin)
                        && preserved(raw.links.left, resolved(blank.links.left, &table))
                        && preserved(raw.links.right, resolved(blank.links.right, &table)),
                )?;
                Some(blank.header != raw.header)
            };
            if let Some(alternate) = retired() {
                let target = aliases[&old];
                plan.retired_winners.insert(target);
                if alternate {
                    plan.alternate_erasures.insert(target);
                }
            } else {
                dependent.insert(old);
            }
        }
        for page in [prior, &source, &projected, &live] {
            for row in page.items.values() {
                let origin = match row.value {
                    Value::Line(_, _, from) => from,
                    Value::Image(image) => image.origin(),
                    _ => None,
                };
                if let Some(id) = origin {
                    dependent.insert(portable(id));
                    // A real movement can still hold the translated
                    // insertion link. A second revival would strand it
                    // at an ID absent from the updated alias map.
                    if !aliases.contains_key(&portable(row.links.id)) {
                        dependent.extend([portable(row.links.left), portable(row.links.right)]);
                    }
                }
            }
        }
        let mut independent = BTreeMap::new();
        for (&id, row) in &prior.items {
            if let Some(&target) = aliases.get(&portable(id)) {
                if plan.revived.contains(&target)
                    && !dependent.contains(&target)
                    && !dependent.contains(&portable(id))
                    && source.items.get(&id) == Some(row)
                {
                    independent.insert(id, target);
                }
            }
        }
        for (&key, item) in &prior.items {
            if item.value == Value::Empty {
                while let Some((&id, _)) = independent.range(key..(key.0, item.end())).next() {
                    independent.remove(&id);
                }
            }
        }
        plan.independent.extend(independent.into_values());
    }
    if !superseded.is_empty() {
        // The preceding physical file must attest to the earlier winner,
        // or to the very same two placements still installed together.
        let prior = previous.as_ref()?;
        let ids = superseded
            .values()
            .flat_map(|&(old, new)| [old, new])
            .collect::<BTreeSet<_>>();
        for (&key, item) in &prior.items {
            if item.value == Value::Empty {
                require(ids.range(key..(key.0, item.end())).next().is_none())?;
            }
            let family = match item.value {
                Value::Line(_, _, from) => from,
                Value::Image(image) => image.origin(),
                _ => None,
            };
            if let Some(&(old, higher)) = family.and_then(|first| superseded.get(&first)) {
                if rank(resolved(key, &table)) > rank(resolved(old, &table)) {
                    // This is a pre-existing duplicate only if the higher
                    // winner matches the file and the installed movement
                    // or its verified prior independent replacement.
                    require(key == higher && source.items.get(&key) == Some(item))?;
                    let installed = assigned(key)?;
                    require(
                        live.items.contains_key(&key) && plan.preserved.contains_key(&installed)
                            || plan.revived.contains(&installed),
                    )?;
                    plan.independent.remove(&installed);
                    plan.preserve_evidence = true;
                }
            }
        }
    }
    if !missing.is_empty() {
        for page in [&source, &projected] {
            absent_origins(page, &missing)?;
        }
        for (&origin, &parent) in &missing {
            let family = resolved(origin, &table);
            let winners = &current.view.evidence.winners;
            if let Ok(i) = winners.binary_search_by_key(&family, |m| m.0) {
                let winner = winners[i].1;
                let prior = live.items.get(&(*slots.get(&winner.0)?, winner.1))?;
                require(
                    prior.parent == parent
                        && matches!(prior.value,Value::Line(_,_,Some(from)) if from==origin),
                )?;
            }
        }
        fresh.extend(&missing);
        for page in [&live, previous.as_ref()?] {
            absent_origins(page, &fresh)?;
        }
        for page in [&source, &live] {
            require(
                page.attached(missing.values().copied())?
                    .values()
                    .all(|v| *v),
            )?;
        }
    }
    for (&id, &item) in &projected.items {
        if anchors.contains(&id) {
            require(live.items.insert(id, item).is_none())?;
            live.order.push(Record::Item(id));
            insertions += 1;
        }
    }
    if let Some((id, left, value)) = forward {
        let added = live.items.get_mut(&id)?;
        added.links.left = left;
        added.value = value;
    }
    if append_base.is_none() {
        // An observed erase of a prior placement is a user action. Include
        // it in the sparse observation before resolving any new rival.
        for (&id, placement) in &mut live.items {
            if !matches!(placement.value, Value::Line(_, _, Some(_))) {
                continue;
            }
            if let Some(covered) = covering(&bound_spans, id) {
                let erase = projected.items[&covered];
                if erase.value == Value::Empty {
                    require(placement.erase(erase.header) == erase)?;
                    *placement = erase;
                    insertions += 1;
                }
            }
        }
    }
    if insertions == 0 {
        return Some(plan);
    }
    let mut observation = live.write(&installed, &table, current.page().len())?;
    if plan.original_erase {
        // A sparse edit carries the entire source dictionary, including
        // entries unused by this particular frame. Preserve those authors
        // before comparing the complete checkpoint against the raw suffix.
        let mut names = authors(&observation)?;
        let extra = extend_authors(&mut names, &authors(raw)?)?;
        add_authors(&mut observation, extra)?;
        // The native join also retains the greater of the two author-table
        // headers. Both checkpoints must have a plain leading dictionary.
        let dictionary = |bytes: &[u8]| {
            let header = read_block(&mut bytes.strip_prefix(HEADER)?)?.header;
            matches!(header, [0, _, _, 9]).then_some(header)
        };
        let header = dictionary(&observation)?.max(dictionary(signed.page())?);
        observation
            .get_mut(HEADER.len() + 4..HEADER.len() + 8)?
            .copy_from_slice(&header);
    }
    let delta = native_changes(Some(current.page()), &observation)?;
    require(!delta.initial && !delta.is_empty())?;
    let checkpoint = native_apply(Some(current), &[delta])?;
    if let Some(base) = append_base {
        let tail = if forward.is_some() {
            native_changes(Some(base), raw)?
        } else {
            native_changes(Some(&rebind_snapshot(base, aliases)?), &bound)?
        };
        require(
            !tail.initial
                && !tail.is_empty()
                && native_apply(Some(current), &[tail])? == checkpoint,
        )?;
    }
    plan.staged = Some(Moves {
        checkpoint,
        observation,
    });
    Some(plan)
}

impl Moves {
    // The normalized page contains generated singletons for losing
    // placements. Return the authored records to the delta encoder so
    // those singletons never turn into explicit user erasures.
    fn authored(&self, restored: &[u8]) -> Option<Vec<u8>> {
        let names = authors(restored)?;
        let observed = authors(&self.observation)?;
        let mut table = names.clone();
        table.insert(0, SYSTEM);
        extend_authors(&mut table, &observed)?;
        let source = Page::view(&self.observation, &Slots::new(&observed, &table)?, &table)?;
        let mut page = Page::view(restored, &Slots::new(&names, &table)?, &table)?;
        for (&key, &item) in &source.items {
            if matches!(item.value, Value::Line(_, _, Some(_)))
                && self
                    .checkpoint
                    .view
                    .evidence
                    .generated
                    .binary_search(&resolved(key, &table))
                    .is_ok()
            {
                let saved = page.items.get_mut(&key)?;
                require(*saved == item.erase(item.header))?;
                *saved = item;
            }
        }
        page.write(&names, &table, restored.len())
    }
}

// Only a complete signed selection can prove a replacement. Recheck the
// result by applying the real edit to the exact selected checkpoint.
// A v2 pen append could force an entire restored layer to be reissued.
// Never make a historical ID depend on the number of *future* saves.
// Only after the normal conversion fails and the previous receipts plus
// this assignment reach the native record limit can we start a fresh page.
pub(crate) fn archive_append(
    previous: &NativeCheckpoint,
    raw: &[u8],
    prefix: usize,
) -> Option<NativeChange> {
    archive_append_at(previous, raw, prefix, MAX_RECORDS)
}

fn archive_append_at(
    previous: &NativeCheckpoint,
    raw: &[u8],
    prefix: usize,
    limit: usize,
) -> Option<NativeChange> {
    require(!previous.selected_conversion())?;
    let (base, mut tail) = raw.split_at_checked(prefix)?;
    let pen = read_block(&mut tail)?;
    require(pen.header[3] == 5 && pen.extension.is_empty() && tail.is_empty())?;
    // Count actual rows. Neither a large clock nor a large pen will make
    // this replacement eligible. Opaque records never qualify.
    let count = |data: &[u8]| {
        let names = authors(data)?;
        let page = Page::view(data, &Slots::new(&names, &names)?, &names)?;
        require(!page.opaque_bytes() && page.unbound.is_empty())?;
        Some(page.order.len())
    };
    require(count(previous.page())?.checked_add(count(raw)?)? >= limit)?;
    let names = authors(raw)?;
    let source = Page::view(raw, &Slots::new(&names, &names)?, &names)?;
    let (&key, line) = source.items.last()?;
    require(
        source.order.last() == Some(&Record::Item(key))
            && matches!(line.value,Value::Line(_,stamp,origin) if stamp==key && origin.is_none()),
    )?;
    let row = (uuid(*names.get(&key.0)?), key.1);
    let edit = native_changes(None, raw)?;
    let exact = identity_apply(std::slice::from_ref(&edit))?;
    let combined = identity_apply(&[
        native_changes(None, base)?,
        native_changes(Some(base), raw)?,
    ])?;
    require(combined == exact && apply_borrowed(None, &[&edit])? == exact)?;
    let first = physical_selection(raw, exact.page())?;
    require(first.contains(&row) && first == physical_selection(exact.page(), exact.page())?)?;
    Some(edit)
}

pub(crate) fn selected_snapshot(
    current: &NativeCheckpoint,
    raw: &[u8],
    aliases: &BTreeMap<Portable, Portable>,
    author: Uuid,
    append_base: Option<&[u8]>,
    previous_raw: Option<&[u8]>,
) -> Option<(Vec<u8>, BTreeMap<Portable, Portable>)> {
    let signed = identity_apply(&[native_changes(None, raw)?])?;
    if let Some(base) = append_base {
        require(previous_raw.is_none_or(|p| p == base))?;
        let mut tail = raw.strip_prefix(base)?;
        let block = read_block(&mut tail)?;
        require(block.header[3] == 5 && block.extension.is_empty() && tail.is_empty())?;
        let combined = identity_apply(&[
            native_changes(None, base)?,
            native_changes(Some(base), raw)?,
        ])?;
        require(combined.normalized_hash() == signed.normalized_hash())?;
        let names = authors(raw)?;
        let source = Page::view(raw, &Slots::new(&names, &names)?, &names)?;
        let (&key, line) = source.items.last()?;
        require(
            source.order.last() == Some(&Record::Item(key))
                && matches!(line.value,Value::Line(_,t,_) if t==key),
        )?;
        require(
            crate::ink::live_lines(signed.page())?
                .contains_key(&(uuid(*names.get(&key.0)?), key.1)),
        )?;
    }
    let original = physical_selection(raw, signed.page())?;
    let moves = stage_moves(current, raw, &signed, aliases, append_base, previous_raw)?;
    let desired = rebind(signed.page(), aliases, |old, row, table, _, _| {
        let (slot, clock) = old.links.id;
        if let Some(kept) = moves.preserved.get(&(uuid(table[&slot]), clock)) {
            if kept.left {
                row.links.left = old.links.left;
            }
            if kept.right {
                row.links.right = old.links.right;
            }
            if kept.origin {
                row.value = old.value;
            }
        }
        Some(())
    })?;
    let staged = moves.staged.as_ref().map_or(current, |m| &m.checkpoint);
    let origins = crate::ink::live_line_origins(&desired)?;
    let mut order: Vec<_> = original
        .iter()
        .map(|p| aliases.get(p).copied().unwrap_or(*p))
        .collect();
    let mut names = authors(&desired)?;
    names.insert(0, SYSTEM);
    let loaded = Page::view(&desired, &Slots::new(&names, &names)?, &names)?;
    let rows = loaded
        .items
        .iter()
        .map(|(&(s, c), r)| ((uuid(names[&s]), c), (uuid(names[&r.parent.0]), r.parent.1)))
        .collect::<BTreeMap<_, _>>();
    require(order.iter().all(|id| rows.contains_key(id)))?;
    order.sort_by_key(|id| rows[id]);
    // Inserting even one pen into an old row can put a retained movement
    // on different sides of an origin in the two native readers. Only then
    // retry those layers with fresh independent pens around fixed moves.
    let attempt = |independent: &BTreeSet<Portable>,
                   revived: &BTreeSet<Portable>,
                   rebuild: Option<&BTreeSet<Portable>>,
                   failed: &mut BTreeSet<Portable>| {
        let strategy = Placement {
            revived,
            independent,
            rebuild,
        };
        let (mut page, ids) = restore(
            staged.page(),
            &desired,
            author,
            current.max_clock().max(signed.max_clock()),
            Mode::Selected(&order, strategy),
            None,
        )?;
        let relocated = ids.keys().any(|id| moves.revived.contains(id));
        require(
            ids.keys()
                .all(|id| !moves.revived.contains(id) || independent.contains(id)),
        )?;
        require(
            origins
                .iter()
                .all(|(id, first)| !ids.contains_key(id) && !ids.contains_key(first)),
        )?;
        let final_order = order
            .iter()
            .map(|p| ids.get(p).copied().unwrap_or(*p))
            .collect::<Vec<_>>();
        let mut expected = BTreeMap::<_, Vec<_>>::new();
        for (before, &after) in order.iter().zip(&final_order) {
            expected.entry(rows[before]).or_default().push(after);
        }
        signed_order(&page, &expected, failed)?;
        let residual = native_changes(Some(staged.page()), &page)?;
        let applied = native_apply(Some(staged), &[residual])?;
        if moves.original_erase {
            // Even a visually equivalent restore cannot replace the signed
            // pen, synthesize erasures or change any prior assignment.
            require(ids.is_empty() && &applied == staged)?;
        }
        if relocated || moves.preserve_evidence {
            let before = &staged.view.evidence;
            let after = &applied.view.evidence;
            require(
                before.winners == after.winners
                    && before.generated == after.generated
                    && before.implicit == after.implicit,
            )?;
        }
        signed_order(applied.page(), &expected, failed)?;
        require(
            moves
                .generated
                .iter()
                .all(|id| applied.view.evidence.generated.binary_search(id).is_ok()),
        )?;
        require(failed.is_empty() && crate::ink::live_line_origins(applied.page())? == origins)?;
        if let Some(moves) = &moves.staged {
            page = moves.authored(&page)?;
            let edit = native_changes(Some(current.page()), &page)?;
            require(
                !edit.initial
                    && native_apply(Some(current), &[edit])? == applied
                    && physical_selection(&page, applied.page())? == final_order,
            )?;
        }
        let source = crate::ink::live_lines(signed.page())?;
        let end = crate::ink::live_lines(applied.page())?;
        require(source.len() == end.len())?;
        for (id, value) in source {
            let restored = aliases.get(&id).unwrap_or(&id);
            require(end.get(ids.get(restored).unwrap_or(restored)) == Some(&value))?;
        }
        Some((page, ids))
    };
    let place = |independent: &BTreeSet<Portable>| {
        let mut failed = BTreeSet::new();
        if let Some(result) = attempt(independent, &moves.revived, None, &mut failed) {
            return Some(result);
        }
        require(!failed.is_empty())?;
        let mut still_failed = BTreeSet::new();
        if let Some(result) = attempt(
            independent,
            &moves.revived,
            Some(&failed),
            &mut still_failed,
        ) {
            return Some(result);
        }
        // A restored ordinary pen can be in order in the old page but
        // cross a new run when the file reader reopens the merged page.
        // Release only independently verified replacements in those rows.
        require(
            previous_raw.is_some()
                && moves.staged.is_none()
                && independent == &moves.independent
                && !still_failed.is_empty()
                && still_failed.is_subset(&failed),
        )?;
        let mut fixed = moves.revived.clone();
        fixed.retain(|id| {
            !independent.contains(id)
                || !rows
                    .get(id)
                    .is_some_and(|layer| still_failed.contains(layer))
        });
        require(fixed.len() < moves.revived.len())?;
        if append_base.is_none() {
            // A rewrite can omit a live move without an explicit erase.
            // The winner can survive as a tombstone, so also compare the
            // actual movement records in the selected page's author slots.
            let installed = authors(current.page())?;
            let mut table = names.clone();
            extend_authors(&mut table, &installed)?;
            let live = Page::view(current.page(), &Slots::new(&installed, &table)?, &table)?;
            for (from, to) in [(&live, &loaded), (&loaded, &live)] {
                for (id, row) in &from.items {
                    if matches!(row.value, Value::Line(_, _, Some(_)))
                        || matches!(row.value, Value::Image(p) if p.origin().is_some())
                    {
                        require(to.items.get(id) == Some(row))?;
                    }
                }
            }
        }
        attempt(independent, &fixed, Some(&failed), &mut BTreeSet::new())
    };
    // Try the earlier assignments first. A mixed selection may already
    // fit by moving only pens whose erase headers match.
    let mut tried = None;
    for pinned in [&moves.retired_winners, &moves.alternate_erasures] {
        if moves.independent.is_disjoint(pinned) {
            continue;
        }
        let eligible = moves.independent.difference(pinned).copied().collect();
        if tried.as_ref() == Some(&eligible) {
            continue;
        }
        if let Some(result) = place(&eligible) {
            return Some(result);
        }
        tried = Some(eligible);
    }
    place(&moves.independent)
}

fn ordinary_native(page: &Page<'_>) -> bool {
    matches!(
        page.migration(),
        Some(Opaque::Migration(
            _,
            (_, 1),
            [0x21, 0 | 1] | [0x21, 0 | 1, 0x31, 0]
        ))
    )
}

/// A later v2 snapshot still spells a revived row with its old ID. Keep
/// referring to the replacement even when two writers independently extend
/// that snapshot. Otherwise both would erase it and mint a new copy.
pub(crate) fn rebind_snapshot(
    bytes: &[u8],
    aliases: &BTreeMap<Portable, Portable>,
) -> Option<Vec<u8>> {
    rebind(bytes, aliases, |_, _, _, _, _| Some(()))
}

// On a v6 file read, CC14B0 finds an earlier same-layer erase by the
// incoming ID, before resolving either origin. CC3E48 treats its final
// clock as already deleted too. File order matters: the reverse order can
// retain the pen. Inspect the archived records before rebinding the left
// origin. Leave every erase and the physical receipt intact.
pub(crate) fn covered_tail(
    bytes: &[u8],
    aliases: &BTreeMap<Portable, Portable>,
    live: &[u8],
) -> Option<(Vec<u8>, BTreeSet<Portable>)> {
    let names = authors(bytes)?;
    let mut page = Page::read(bytes, &Slots::new(&names, &names)?)?;
    require(!page.opaque_bytes() && page.unbound.is_empty())?;
    page.source_placements()?;
    let mut covered = BTreeSet::new();
    // A contiguous run of later pen frames can occur anywhere
    // inside the prior erase. Walk actual records, never the span.
    let sorted = page
        .items
        .iter()
        .filter_map(|(&id, item)| (item.value != Value::Empty).then_some(id))
        .collect::<BTreeSet<_>>();
    let mut interval = None;
    for (&start, erase) in &page.items {
        if start.0 == 0 || erase.header[3] != 5 || erase.links.deleted <= 1 {
            continue;
        }
        let mut prior = None;
        for &key in sorted.range((start.0, start.1 + 1)..(start.0, erase.end())) {
            let pen = &page.items[&key];
            interval = Some((start, erase.end()));
            require(
                erase.parent != ROOT
                    && erase.parent == pen.parent
                    && erase.links.left.1 < start.1
                    && erase.links.right == END
                    && pen.links.left == (key.0, key.1 - 1)
                    && pen.links.right == END
                    && matches!(pen.value, Value::Line(_, time, None) if time == key)
                    && page.items.get_index_of(&start)? < page.items.get_index_of(&key)?
                    && prior.map_or(covered.is_empty(), |k| pen.links.left == k)
                    && covered.insert(key),
            )?;
            prior = Some(key);
        }
    }
    let (start, end) = interval?;
    let parent = page.items.get(covered.first()?)?.parent;
    let mut overlap = false;
    for (&key, item) in &page.items {
        if key != start
            && key.0 == start.0
            && item.value == Value::Empty
            && covered.range(key..(key.0, item.end())).next().is_some()
        {
            return None;
        }
    }
    require(page.attached([parent])?.get(&parent) == Some(&true))?;
    let mut ids = BTreeSet::new();
    for &key in &covered {
        require(ids.insert((uuid(*names.get(&key.0)?), key.1)))?;
    }
    require(!aliases.values().any(|value| ids.contains(value)))?;
    let revived: HashSet<_> = ids
        .iter()
        .filter_map(|id| aliases.get(id).copied())
        .collect();
    if !revived.is_empty() {
        let layer = (
            if parent.0 == 0 {
                [0; 16]
            } else {
                uuid(*names.get(&parent.0)?)
            },
            parent.1,
        );
        let erased = crate::ink::erased_pen_layers(live, &revived)?;
        require(revived.iter().all(|p| erased.get(p) == Some(&layer)))?;
        require(
            !crate::ink::live_line_origins(live)?
                .values()
                .any(|p| revived.contains(p)),
        )?;
        ids.extend(revived);
        overlap = true;
    }
    if let Some(text) = &page.text {
        require(text.excludes(&covered))?;
    }
    page.items.retain(|id, _| !covered.contains(id));
    for item in page.items.values() {
        require(!covered.contains(&item.parent) && !covered.contains(&item.links.right))?;
        if covered.contains(&item.links.left) {
            // The erase still owns all its implicit positions. A later
            // ordinary pen can name the final one as its predecessor.
            let terminal = item.links.left.1.checked_add(1)? == end;
            let consecutive = item.links.left.1.checked_add(1)? == item.links.id.1;
            require(
                item.header[3] == 5
                    && item.parent == parent
                    && item.links.right == END
                    && item.links.id.0 == start.0
                    && match item.value {
                        // A separate erasure may still point to the final
                        // clock that the earlier compact erase represents.
                        Value::Empty if item.links.deleted == 1 => {
                            if item.links.id.1 <= end {
                                consecutive
                            } else {
                                terminal
                            }
                        }
                        Value::Line(_, t, None) => {
                            t == item.links.id && item.links.id.1 == end && terminal
                        }
                        _ => false,
                    },
            )?;
            overlap = true;
        }
        match item.value {
            Value::Group(node) => require(!covered.contains(&node))?,
            Value::Line(_, _, origin) => require(!origin.is_some_and(|id| covered.contains(&id)))?,
            Value::Image(p) => require(!p.origin().is_some_and(|id| covered.contains(&id)))?,
            _ => (),
        }
    }
    for tree in page.trees.values() {
        require(!covered.contains(&tree.node) && !covered.contains(&tree.parent))?;
    }
    for node in page.layers.values().chain(page.info.iter()) {
        for value in node.fields.values() {
            require(!matches!(value.value, Field::Ref(target) if covered.contains(&target)))?;
        }
    }
    page.distinct(ranges(&page.items)?)?;
    let mut rest = bytes.strip_prefix(HEADER)?;
    let mut result = Vec::with_capacity(bytes.len());
    let mut from = 0;
    for record in page.order {
        let offset = bytes.len() - rest.len();
        read_block(&mut rest)?;
        if let Record::Item(key) = record {
            if covered.remove(&key) {
                result.extend_from_slice(&bytes[from..offset]);
                from = bytes.len() - rest.len();
            }
        }
    }
    require(covered.is_empty())?;
    result.extend_from_slice(&bytes[from..]);
    if overlap {
        let before = identity_apply(&[native_changes(None, bytes)?])?;
        let after = identity_apply(&[native_changes(None, &result)?])?;
        require(crate::ink::live_lines(before.page())? == crate::ink::live_lines(after.page())?)?;
        require(before.view.evidence.winners == after.view.evidence.winners)?;
        let joined =
            identity_apply(&[native_changes(None, bytes)?, native_changes(None, &result)?])?;
        require(joined == before)?;
    }
    Some((result, ids))
}

#[cfg(unix)]
mod physical;
#[cfg(unix)]
pub(crate) use physical::{covered_append, installed_tail, rebind_physical};

fn rebind<'a>(
    bytes: &'a [u8],
    aliases: &BTreeMap<Portable, Portable>,
    mut check: impl FnMut(
        Item<'a>,
        &mut Item<'a>,
        &mut Table,
        &Page<'a>,
        &BTreeMap<Key, Key>,
    ) -> Option<()>,
) -> Option<Vec<u8>> {
    let original = authors(bytes)?;
    let mut table = original.clone();
    table.insert(0, SYSTEM);
    assign(
        &mut table,
        aliases.values().map(|id| uuid(id.0)),
        &BTreeSet::new(),
    )?;
    let by_name: BTreeMap<_, _> = table
        .iter()
        .map(|(&slot, &name)| (uuid(name), slot))
        .collect();
    let slots = Slots::new(&original, &table)?;
    let mut page = Page::view(bytes, &slots, &table)?;
    require(page.unbound.is_empty() && !page.opaque_bytes())?;
    let mut ids = BTreeMap::new();
    for (&(from, clock), &(to, next)) in aliases {
        if let Some(&slot) = by_name.get(&from) {
            ids.insert((slot, clock), (by_name[&to], next));
        }
    }
    if page.text.is_some() {
        page.valid_ranges(RangeUse::Identity)?;
    }
    if let Some(text) = &mut page.text {
        text.rebind(&mut ids)?;
    }
    let map = |id| ids.get(&id).copied().unwrap_or(id);
    for node in page.layers.values_mut().chain(page.info.iter_mut()) {
        for reg in node.fields.values_mut() {
            if let Field::Ref(key) = &mut reg.value {
                *key = map(*key);
            }
        }
    }
    let mut items = Items::new();
    for i in 0..page.order.len() {
        let Record::Item(mut key) = page.order[i] else {
            continue;
        };
        let raw = page.items[&key];
        let mut item = raw;
        item.links.left = map(item.links.left);
        item.links.right = map(item.links.right);
        // A compact erase still covers its old range. The imported
        // selection independently retires any absent replacements.
        if item.links.deleted <= 1 && map(key) != key {
            key = map(key);
            item.links.id = key;
            item.value = match item.value {
                Value::Line(pen, ..) => Value::Line(pen, key, None),
                Value::Image(p) => Value::Image(p.copy(key)),
                value => value,
            };
        } else {
            match &mut item.value {
                Value::Line(_, _, Some(origin)) => *origin = map(*origin),
                Value::Image(p) => p.rebind_origin(map),
                _ => (),
            }
        }
        check(raw, &mut item, &mut table, &page, &ids)?;
        page.order[i] = Record::Item(key);
        require(items.insert(key, item).is_none())?;
    }
    page.items = items;
    page.valid_ranges(RangeUse::Identity)?;
    page.write(&original, &table, bytes.len())
}

fn restore(
    current: &[u8],
    desired: &[u8],
    author: Uuid,
    clock_floor: u64,
    mode: Mode<'_>,
    records: Option<(Writer, Option<Writer>)>,
) -> Option<(Vec<u8>, BTreeMap<Portable, Portable>)> {
    require(author != SYSTEM && clock_floor < LIMIT)?;
    let live = authors(current)?;
    let before = authors(desired)?;
    let mut table = live.clone();
    table.insert(0, SYSTEM);
    extend_authors(&mut table, &before)?;
    let wire = uuid(author);
    assign(&mut table, [wire], &BTreeSet::new())?;
    let slot = *table.iter().find(|(_, id)| **id == wire)?.0;
    let record_slot = if let Some(((writer, _), _)) = &records {
        Some(assign(&mut table, [*writer], &BTreeSet::new())?.first()?.0)
    } else {
        None
    };
    let a = Slots::new(&live, &table)?;
    let b = Slots::new(&before, &table)?;
    let mut page = Page::view(current, &a, &table)?;
    let target = Page::view(desired, &b, &table)?;
    require(
        page.unbound.is_empty()
            && target.unbound.is_empty()
            && (page.migration() == target.migration()
                || mode != Mode::Live && ordinary_native(&page) && ordinary_native(&target))
            && page.compatible_raw(&target),
    )?;
    page.source_placements()?;
    target.source_placements()?;
    for source in [&page, &target] {
        if source.text.is_some() {
            source.valid_ranges(RangeUse::Identity)?;
        }
    }
    if current == desired && !matches!(mode, Mode::Selected(..)) {
        return Some((current.to_vec(), BTreeMap::new()));
    }
    if page.opaque_bytes() || target.opaque_bytes() {
        require(before.iter().all(|(s, u)| table.get(s) == Some(u)))?;
    }
    let mut state = Restore {
        author: slot,
        imported: matches!(mode, Mode::Import | Mode::Selected(..)),
        prior: records
            .as_ref()
            .and_then(|((_, prev), s)| s.as_ref().map(|_| prev.clone()))
            .unwrap_or_default(),
        used: page.text.iter().flat_map(Text::spans).collect(),
        anchored: records
            .as_ref()
            .is_some_and(|(_, anchored)| anchored.is_some()),
        records: record_slot.map(|slot| (slot, target.max_clock(&b))),
        clock: clock_floor
            .max(page.max_clock(&a))
            .max(target.max_clock(&b)),
        remapped: BTreeMap::new(),
    };
    if page.text != target.text {
        let added = page.text.is_none();
        page.text = Some(Text::restore(
            page.text.take(),
            target.text.as_ref(),
            &target.layers,
            &table,
            &mut state,
        )?);
        if added {
            page.order.push(Record::Text)
        }
    }
    for (&id, tree) in &target.trees {
        if let Some(current) = page.trees.get(&id) {
            require(tree == current)?;
        } else {
            page.trees.insert(id, *tree);
            page.order.push(Record::Tree(id));
        }
    }
    for (&id, layer) in &target.layers {
        let current = page.layers.entry(id).or_insert_with(|| {
            page.order.push(Record::Layer(id));
            layer.clone()
        });
        state.restore_node(current, layer)?;
    }
    if let Some(info) = &target.info {
        let current = page.info.get_or_insert_with(|| {
            page.order.push(Record::Info);
            info.clone()
        });
        state.restore_node(current, info)?;
    }
    if page.images != target.images {
        page.restore_images(&target, &mut state)?;
    }
    if let Some(((writer, _), Some((strokes, previous)))) = records {
        state.prior = previous;
        if !state.prior.is_empty() {
            state.used = ranges(&page.items)?;
        }
        if writer != strokes {
            let slot = assign(&mut table, [strokes], &BTreeSet::new())?.first()?.0;
            state.records = Some((slot, target.max_clock(&b)));
        } else {
            require(state.remapped.is_empty())?;
        }
    }
    let order = if let Mode::Selected(ids, strategy) = mode {
        let by_name = table
            .iter()
            .map(|(&slot, &name)| (uuid(name), slot))
            .collect::<BTreeMap<_, _>>();
        Some((
            ids.iter()
                .map(|&(id, clock)| Some((*by_name.get(&id)?, clock)))
                .collect::<Option<Vec<_>>>()?,
            strategy,
        ))
    } else {
        None
    };
    state.restore_items(&mut page, &target, &table, order)?;
    page.valid_ranges(RangeUse::Identity)?;
    page.attached(page.layers.keys().copied())?;
    let bytes = page.write(&live, &table, current.len())?;
    let portable = |(slot, clock): Key| (uuid(table[&slot]), clock);
    let remapped = state
        .remapped
        .into_iter()
        .map(|(old, new)| (portable(old), portable(new)))
        .collect();
    Some((bytes, remapped))
}

#[test]
fn archive_append_needs_a_full_budget_and_one_new_independent_pen() {
    let raw = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/ferrari-bridge-real-page.rm"
    ));
    fn rows(raw: &[u8]) -> Page<'_> {
        let names = authors(raw).unwrap();
        Page::view(raw, &Slots::new(&names, &names).unwrap(), &names).unwrap()
    }
    let mut line = *rows(raw)
        .items
        .values()
        .find(|i| matches!(i.value, Value::Line(..)))
        .unwrap();
    let Value::Line(pen, ..) = line.value else {
        unreachable!()
    };
    line.parent = (0, 11);
    let mut w = blank(&[[1; 16]]);
    let write = |w: &mut crate::ink::native::Writer, id, left, origin| {
        let mut item = line;
        item.links = Links {
            id,
            left,
            right: END,
            deleted: 0,
        };
        item.value = Value::Line(pen, id, origin);
        item.write(w);
    };
    let first = (1, 14);
    let next = (1, 15);
    write(&mut w, first, END, None);
    let before = identity_apply(&[native_changes(None, &w.data).unwrap()]).unwrap();
    let prefix = w.data.len();
    write(&mut w, next, first, None);
    let budget = rows(before.page()).order.len() + rows(&w.data).order.len();
    let accepted = archive_append_at(&before, &w.data, prefix, budget).unwrap();
    assert_eq!(accepted.original(), Some(w.data.as_slice()));
    assert_eq!(accepted, native_changes(None, &w.data).unwrap());
    assert!(archive_append(&before, &w.data, prefix).is_none());
    assert!(archive_append_at(&before, &w.data, prefix, budget + 1).is_none());
    for offset in [0, prefix - 1, prefix + 1, w.data.len(), usize::MAX] {
        assert!(archive_append_at(&before, &w.data, offset, 0).is_none());
    }
    write(&mut w, (1, 16), next, None);
    assert!(archive_append_at(&before, &w.data, prefix, budget).is_none());
    w.data.truncate(prefix);
    write(&mut w, next, first, Some(first));
    assert!(archive_append_at(&before, &w.data, prefix, budget).is_none());
}

#[test]
fn selected_movements_rebuild_only_the_failed_layer() {
    let raw = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/ferrari-bridge-real-page.rm"
    ));
    let names = authors(raw).unwrap();
    let sample = Page::read(raw, &Slots::new(&names, &names).unwrap()).unwrap();
    let pen = sample
        .items
        .values()
        .find_map(|i| match i.value {
            Value::Line(pen, ..) => Some(pen),
            _ => None,
        })
        .unwrap();
    let mut w = blank(&[[1; 16]]);
    let names = authors(&w.data).unwrap();
    let mut base = Page::read(&w.data, &Slots::new(&names, &names).unwrap()).unwrap();
    let layer = (0, 11);
    let other = (1, 20);
    let link = (1, 21);
    base.trees.insert(other, base.trees[&layer]);
    base.layers.insert(other, base.layers[&layer].clone());
    let mut group = base.items[&(0, 13)];
    group.links.id = link;
    group.links.left = (0, 13);
    group.value = Value::Group(other);
    base.items.insert(link, group);
    base.order.extend([
        Record::Tree(other),
        Record::Layer(other),
        Record::Item(link),
    ]);
    w.data = base.write(&names, &names, 0).unwrap();
    let line = |id, left, parent, origin| Item {
        header: [0, 0, 2, 5],
        parent,
        links: Links {
            id,
            left,
            right: END,
            deleted: 0,
        },
        value: Value::Line(pen, id, origin),
    };
    line((1, 14), END, layer, None).write(&mut w);
    line((1, 15), (1, 14), layer, None).write(&mut w);
    line((1, 17), (1, 15), layer, Some((1, 14))).write(&mut w);
    line((1, 23), END, other, None).write(&mut w);
    let current = identity_apply(&[native_changes(None, &w.data).unwrap()]).unwrap();
    line((1, 24), (1, 17), layer, None).write(&mut w);
    let order = physical_selection(&w.data, &w.data).unwrap();
    let failed = BTreeSet::from([(SYSTEM, layer.1)]);
    let strategy = Placement {
        revived: &BTreeSet::new(),
        independent: &BTreeSet::new(),
        rebuild: Some(&failed),
    };
    let (result, ids) = restore(
        current.page(),
        &w.data,
        [8; 16],
        24,
        Mode::Selected(&order, strategy),
        None,
    )
    .unwrap();
    assert_eq!(
        ids.keys().copied().collect::<Vec<_>>(),
        vec![([1; 16], 15), ([1; 16], 24)]
    );
    let restored = native_apply(
        Some(&current),
        &[native_changes(Some(current.page()), &result).unwrap()],
    )
    .unwrap();
    assert_eq!(
        physical_selection(restored.page(), restored.page()).unwrap(),
        order
            .iter()
            .map(|id| ids.get(id).unwrap_or(id))
            .copied()
            .collect::<Vec<_>>()
    );
    assert_eq!(
        crate::ink::live_line_origins(restored.page()),
        crate::ink::live_line_origins(&w.data)
    );
    // A changed ordinary pen in front of that move forces the same
    // second attempt through the public import entry point.
    let mut color = pen.0.to_vec();
    color[7] ^= 1;
    let mut target = Page::read(&w.data, &Slots::new(&names, &names).unwrap()).unwrap();
    target.items[&(1, 15)].value = Value::Line((&color, pen.1), (1, 15), None);
    let raw = target.write(&names, &names, 0).unwrap();
    let (_, replacements) =
        selected_snapshot(&current, &raw, &BTreeMap::new(), [8; 16], None, None).unwrap();
    assert_eq!(replacements, ids);
}

#[test]
fn only_an_imported_scene_can_gain_an_assigned_orientation() {
    let bytes = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/ferrari-text-sizes-numbered.rm"
    ));
    let names = authors(bytes).unwrap();
    let slots = Slots::new(&names, &names).unwrap();
    let mut info = Page::read(bytes, &slots).unwrap().info.unwrap();
    info.bind_size().unwrap();
    let mut earlier = info.clone();
    assert!(earlier.fields.remove(&0x9c).unwrap().stamp.1 > 0);
    let mut state = Restore {
        prior: vec![],
        used: Ranges::new(),
        author: 0,
        clock: 0,
        records: None,
        anchored: false,
        imported: false,
        remapped: BTreeMap::new(),
    };
    assert!(state.restore_node(&mut earlier.clone(), &info).is_none());
    state.imported = true;
    assert!(state.restore_node(&mut info.clone(), &earlier).is_none());
    // An author slot alone does not establish an assignment.
    for stamp in [END, (1, 0)] {
        let mut unset = info.clone();
        unset.fields.get_mut(&0x9c).unwrap().stamp = stamp;
        assert!(state.restore_node(&mut earlier.clone(), &unset).is_none());
        state.restore_node(&mut unset.clone(), &unset).unwrap();
    }
    state.restore_node(&mut earlier, &info).unwrap();
    assert!(earlier == info);
}
