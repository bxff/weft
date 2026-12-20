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
    ) -> Option<()> {
        let mut retained = BTreeSet::new();
        for (&key, item) in &mut page.items {
            if item.value == Value::Empty {
                continue;
            }
            if let Some(target) = desired.items.get(&key).filter(|t| t.value != Value::Empty) {
                if target.parent == item.parent
                    && target.value == item.value
                    && target.links == item.links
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
            *item = item.erase(item.header);
        }
        let order = desired
            .display_order(table)?
            .into_iter()
            .filter(|key| desired.items[key].value != Value::Empty)
            .collect::<Vec<_>>();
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
            item.links = Links {
                id,
                left: if self.anchored {
                    key
                } else {
                    prev.insert(item.parent, id).unwrap_or(END)
                },
                right: right[&key],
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
enum Mode {
    Live,
    Annotation,
    Import,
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
    rebind(bytes, aliases, false, |_, _, _| Some(()))
}

// On a v6 file read, CC14B0 finds an earlier same-layer erase by the
// incoming ID, before resolving either origin. CC3E48 treats its final
// clock as already deleted too. File order matters: the reverse order can
// retain the pen. Inspect the archived records before rebinding the left
// origin. Leave every erase and the physical receipt intact.
pub(crate) fn covered_tail(
    bytes: &[u8],
    aliases: &BTreeMap<Portable, Portable>,
) -> Option<(Vec<u8>, Portable)> {
    let names = authors(bytes)?;
    let mut page = Page::read(bytes, &Slots::new(&names, &names)?)?;
    require(page.text.is_none() && !page.opaque_bytes() && page.unbound.is_empty())?;
    page.source_placements()?;
    let mut covered = None;
    for (&start, erase) in &page.items {
        if start.0 == 0 || erase.header[3] != 5 || erase.links.deleted <= 1 {
            continue;
        }
        let key = (start.0, erase.end() - 1);
        let Some(pen) = page.items.get(&key) else {
            continue;
        };
        if !matches!(pen.value, Value::Line(..)) {
            continue;
        }
        require(
            erase.parent != ROOT
                && erase.parent == pen.parent
                && erase.links.left.1 < start.1
                && erase.links.right == END
                && pen.links.left == (key.0, key.1 - 1)
                && pen.links.right == END
                && matches!(pen.value, Value::Line(_, time, None) if time == key)
                && page.items.get_index_of(&start)? < page.items.get_index_of(&key)?
                && covered.replace(key).is_none(),
        )?;
    }
    let key = covered?;
    let parent = page.items.get(&key)?.parent;
    require(page.attached([parent])?.get(&parent) == Some(&true))?;
    let id = (uuid(*names.get(&key.0)?), key.1);
    require(!aliases.contains_key(&id) && !aliases.values().any(|&value| value == id))?;
    for item in page.items.values() {
        require(item.parent != key && item.links.left != key && item.links.right != key)?;
        match item.value {
            Value::Group(node) => require(node != key)?,
            Value::Line(_, _, origin) => require(origin != Some(key))?,
            Value::Image(p) => require(p.origin() != Some(key))?,
            _ => (),
        }
    }
    for tree in page.trees.values() {
        require(tree.node != key && tree.parent != key)?;
    }
    for node in page.layers.values().chain(page.info.iter()) {
        for value in node.fields.values() {
            require(!matches!(value.value, Field::Ref(target) if target == key))?;
        }
    }
    page.items.shift_remove(&key)?;
    page.distinct(ranges(&page.items)?)?;
    let mut rest = bytes.strip_prefix(HEADER)?;
    for record in page.order {
        let offset = bytes.len() - rest.len();
        read_block(&mut rest)?;
        if record == Record::Item(key) {
            return Some(([&bytes[..offset], rest].concat(), id));
        }
    }
    None
}

#[cfg(unix)]
mod physical;
#[cfg(unix)]
pub(crate) use physical::rebind_physical;

fn rebind<'a>(
    bytes: &'a [u8],
    aliases: &BTreeMap<Portable, Portable>,
    physical: bool,
    mut check: impl FnMut(Item<'a>, &mut Item<'a>, &mut Table) -> Option<()>,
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
    for record in &mut page.order {
        let Record::Item(key) = record else { continue };
        let raw = page.items[&*key];
        let mut item = raw;
        item.links.left = map(item.links.left);
        item.links.right = map(item.links.right);
        // A physical delta cannot infer omission as an erasure. Hold a
        // compact span crossing a remapped item instead of erasing the
        // retired ID and leaving the revived mark silently visible.
        if physical && item.links.deleted > 1 {
            let end = key.1.checked_add(u64::from(item.links.deleted))?;
            require(ids.range(*key..(key.0, end)).next().is_none())?;
        }
        // A compact erase still covers its old range. The imported
        // selection independently retires any absent replacements.
        if item.links.deleted <= 1 && map(*key) != *key {
            *key = map(*key);
            item.links.id = *key;
            item.value = match item.value {
                Value::Line(pen, ..) => Value::Line(pen, *key, None),
                Value::Image(p) => Value::Image(p.copy(*key)),
                value => value,
            };
        } else {
            match &mut item.value {
                Value::Line(_, _, Some(origin)) => *origin = map(*origin),
                Value::Image(p) => p.rebind_origin(map),
                _ => (),
            }
        }
        check(raw, &mut item, &mut table)?;
        require(items.insert(*key, item).is_none())?;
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
    mode: Mode,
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
    if current == desired {
        return Some((current.to_vec(), BTreeMap::new()));
    }
    if page.opaque_bytes() || target.opaque_bytes() {
        require(before.iter().all(|(s, u)| table.get(s) == Some(u)))?;
    }
    let mut state = Restore {
        author: slot,
        imported: mode == Mode::Import,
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
    state.restore_items(&mut page, &target, &table)?;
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
