//! Stock can return a pen after an offline Undo. On a single plain layer
//! stream the common prefix and remember only the additions that need a
//! witness. Building all four Page indexes would exclude dense older pages.
use super::*;

const LAYER: Key = (0, 11);

fn body<'a>(data: &mut &'a [u8], kind: u8, version: u8) -> Option<&'a [u8]> {
    let (k, v, bytes) = block(data)?;
    (k == kind && v == version).then_some(bytes)
}

fn register<'a>(data: &mut &'a [u8], key: u8) -> Option<&'a [u8]> {
    tag(data, key)?;
    let mut value = field(data)?;
    require(value.split_off(..3)? == [0x1f, 0, 0])?;
    Some(value)
}

// Only the default visible layer, with an optional device view.
fn layer(input: &[u8], slots: &Slots) -> Option<(usize, Slot)> {
    let mut data = input;
    let mut migration = body(&mut data, 0, 1)?;
    let (author, 1) = slots.key(&mut migration, 0x1f)? else {
        return None;
    };
    require(author != 0 && migration == [0x21, 1, 0x31, 0])?;
    let mut counts = body(&mut data, 10, 1)?;
    for key in [0x14, 0x24, 0x34, 0x44, 0x54] {
        tag(&mut counts, key)?;
        number(&mut counts)?;
    }
    require(counts.is_empty())?;
    if data.get(7) == Some(&13) {
        let mut view = body(&mut data, 13, 1)?;
        require(register(&mut view, 0x1c)? == [0x2f, 0, 0])?;
        require(register(&mut view, 0x2c)? == [0x21, 1])?;
        require(register(&mut view, 0x3c)? == [0x21, 1])?;
        tag(&mut view, 0x5c)?;
        require(field(&mut view)?.len() == 8)?;
        // The device camera data after the paper size stays opaque.
    }
    let mut tree = body(&mut data, 1, 1)?;
    require(slots.key(&mut tree, 0x1f)? == LAYER && slots.key(&mut tree, 0x2f)? == END)?;
    require(tree == [0x31, 1, 0x4c, 3, 0, 0, 0, 0x1f, 0, 1])?;
    for node in [ROOT, LAYER] {
        let mut record = body(&mut data, 2, 2)?;
        require(slots.key(&mut record, 0x1f)? == node)?;
        tag(&mut record, 0x2c)?;
        let mut label = field(&mut record)?;
        require(matches!(slots.key(&mut label, 0x1f)?, (0, 0 | 12)))?;
        tag(&mut label, 0x2c)?;
        let [length @ 0..=125, 1, name @ ..] = field(&mut label)? else {
            return None;
        };
        require(label.is_empty() && name.len() == usize::from(*length))?;
        // The browser's TextDecoder strips a leading BOM.
        require(!std::str::from_utf8(name).ok()?.starts_with('\u{feff}'))?;
        require(register(&mut record, 0x3c)? == [0x21, 1] && record.is_empty())?;
    }
    let mut group = body(&mut data, 4, 1)?;
    require(slots.key(&mut group, 0x1f)? == ROOT && slots.key(&mut group, 0x2f)? == (0, 13))?;
    require(slots.key(&mut group, 0x3f)? == END && slots.key(&mut group, 0x4f)? == END)?;
    require(group == [0x54, 0, 0, 0, 0, 0x6c, 4, 0, 0, 0, 2, 0x2f, 0, 11])?;
    Some((input.len() - data.len(), author))
}

struct PlainLayer<'a> {
    authors: Table,
    slots: Slots,
    header: &'a [u8],
    migration: Uuid,
    pens: &'a [u8],
}

fn plain_layer(bytes: &[u8]) -> Option<PlainLayer<'_>> {
    let mut data = bytes.strip_prefix(HEADER)?;
    let mut count = 0;
    while data.get(7) == Some(&9) {
        let (_, _, b) = block(&mut data)?;
        let n = *b.first()?;
        require((1..128).contains(&n))?;
        count += usize::from(n);
    }
    let authors = authors(&bytes[..bytes.len() - data.len()])?;
    // This fast path compares the one-byte migration slot in situ. Larger
    // author tables use the full native reader and remapper instead.
    require(authors.len() == count && authors.keys().all(|&s| s < 128))?;
    let slots = Slots::new(&authors, &authors)?;
    let (len, author) = layer(data, &slots)?;
    let (header, pens) = data.split_at(len);
    Some(PlainLayer {
        migration: authors[&author],
        authors,
        slots,
        header,
        pens,
    })
}

fn line<'a>(data: &mut &'a [u8], slots: &Slots) -> Option<Item<'a>> {
    let start = *data;
    let (5, 2, b) = block(data)? else { return None };
    let (item, None) = Item::read(start[4..8].try_into().ok()?, b, slots)? else {
        return None;
    };
    let Links {
        id, left, right, ..
    } = item.links;
    require(
        item.parent == LAYER
            && id.0 != 0
            && right == END
            && id.1.max(left.1) < 1 << 28
            && item.end() <= 1 << 32,
    )?;
    match item.value {
        Value::Empty => (),
        Value::Line((pen, None), time, origin) => {
            require(
                (time == id || time == ROOT)
                    && !matches!(u32::from_le_bytes(pen[2..6].try_into().ok()?), 6 | 8),
            )?;
            if let Some(key) = origin {
                require(key.0 == id.0 && key.1 < id.1)?
            }
        }
        _ => return None,
    }
    Some(item)
}

#[derive(PartialEq)]
enum Previous {
    Absent,
    Erased,
    Matching,
}

pub(crate) struct Observation {
    prefix: Vec<u8>,
    table: Table,
    records: Vec<u8>,
    order: Vec<(u64, std::ops::Range<usize>)>,
    reorder: bool,
    edits: BTreeMap<Key, (usize, Previous)>,
}

pub(crate) fn observe_from(base: &[u8], current: &[u8], incoming: &[u8]) -> Option<Observation> {
    require(current.len().max(incoming.len()) <= MAX_BYTES)?;
    let mut a = plain_layer(current)?;
    let mut b = plain_layer(incoming)?;
    // Only the author slot of the migration stamp may differ.
    require(
        a.migration == b.migration
            && a.header[..9] == b.header[..9]
            && a.header[10..] == b.header[10..],
    )?;
    // Only the last clock of a range may anchor the next stroke.
    let mut origins = BTreeMap::from([(END, 0)]);
    let mut clocks = [13; 256];
    while !a.pens.is_empty() && !b.pens.is_empty() {
        let mut next = a.pens;
        let item = line(&mut next, &a.slots)?;
        let Links { id, left, .. } = item.links;
        let Some(tail) = b.pens.strip_prefix(&a.pens[..a.pens.len() - next.len()]) else {
            break;
        };
        if a.authors.get(&id.0) != b.authors.get(&id.0) {
            break;
        }
        let last = &mut clocks[id.0 as usize];
        require(origins.contains_key(&left) && id.1 > (*last).max(left.1))?;
        if let Value::Line(_, _, Some(from)) = item.value {
            let (&(slot, _), &start) = origins.range(from..).next()?;
            require(slot == id.0 && start <= from.1)?;
        }
        *last = item.end() - 1;
        origins.insert((id.0, *last), id.1);
        a.pens = next;
        b.pens = tail;
    }
    // Keep the exact author's native layout on a one-sided extension.
    let mut prefix;
    let mut table = a.authors;
    if a.pens.is_empty()
        && !b.pens.is_empty()
        && table.iter().all(|(k, v)| b.authors.get(k) == Some(v))
    {
        prefix = incoming[..incoming.len() - b.pens.len()].to_vec();
        table = b.authors;
    } else {
        prefix = current[..current.len() - a.pens.len()].to_vec();
        let extra = extend_authors(&mut table, &b.authors)?;
        if !extra.is_empty() {
            add_authors(&mut prefix, extra)?;
            // A larger author table can move this page outside the plain format.
            plain_layer(&prefix)?;
        }
        b.slots = Slots::new(&b.authors, &table)?;
    }
    // Compare by aligned identity and encoded item. Record offsets keep
    // long sequences of tiny tombstones affordable on the tablet.
    let mut tail = HashMap::<Key, (usize, bool)>::new();
    let mut records = Writer::default();
    let mut order = Vec::<(u64, std::ops::Range<usize>)>::new();
    let mut edits = BTreeMap::new();
    let mut output = clocks;
    let mut reorder = false;
    for (mut data, slots, remote) in [(a.pens, a.slots, false), (b.pens, b.slots, true)] {
        let mut seen = clocks;
        while !data.is_empty() {
            let item = line(&mut data, &slots)?;
            let Links { id, left, .. } = item.links;
            let clock = &mut seen[id.0 as usize];
            require(
                item.end() == id.1 + 1
                    && id.1 > left.1.max(*clock)
                    && !matches!(item.value, Value::Line(_, _, Some(_))),
            )?;
            *clock = id.1;
            if !origins.contains_key(&left) {
                let (_, source) = tail.get(&left)?;
                require(*source == remote)?;
            }
            let start = records.data.len();
            item.write(&mut records);
            let range = start..records.data.len();
            if let Some((old, source)) = tail.get_mut(&id) {
                require(
                    *source != remote && records.data[order[*old].1.clone()] == records.data[range],
                )?;
                records.data.truncate(start);
                *source = remote;
            } else {
                // A new erase requires three-way evidence from the full scene.
                require(!remote || item.value != Value::Empty)?;
                let last = &mut output[id.0 as usize];
                reorder |= id.1 < *last;
                *last = id.1;
                if remote {
                    edits.insert(id, (order.len(), Previous::Absent));
                }
                tail.insert(id, (order.len(), remote));
                order.push((id.1, range));
            }
        }
    }
    let mut page = Observation {
        prefix,
        table,
        records: records.data,
        order,
        reorder,
        edits,
    };
    require(
        page.check(base)
            && page
                .edits
                .values()
                .all(|(_, state)| *state == Previous::Absent),
    )?;
    Some(page)
}

impl Observation {
    pub fn check(&mut self, previous: &[u8]) -> bool {
        self.verify(previous).is_some()
    }

    fn verify(&mut self, previous: &[u8]) -> Option<()> {
        let mut old = plain_layer(previous)?;
        old.authors
            .retain(|_, name| self.table.values().any(|v| v == name));
        let slots = Slots::new(&old.authors, &self.table)?;
        // An older save can lack an unrelated pen's author. Inspect its
        // recorded ID first. Only a named, fully mapped pen is evidence.
        let raw = Slots((0..128).collect(), std::cell::Cell::new(0));
        let current = Slots::new(&self.table, &self.table)?;
        while !old.pens.is_empty() {
            let mut start = old.pens;
            let pen = line(&mut old.pens, &raw)?;
            let (slot, clock) = pen.links.id;
            let author = slots.0.get(usize::from(slot)).copied().unwrap_or_default();
            let Some((_, (index, state))) = self
                .edits
                .range_mut((author, clock)..=(author, pen.end() - 1))
                .next()
            else {
                continue;
            };
            let older = line(&mut start, &slots)?;
            let new = line(&mut &self.records[self.order[*index].1.clone()], &current)?;
            if older == new {
                *state = Previous::Matching;
            } else {
                require(older == new.erase(new.header))?;
                if *state != Previous::Matching {
                    *state = Previous::Erased;
                }
            }
        }
        Some(())
    }

    pub fn finish(mut self) -> Option<Vec<u8>> {
        let slots = Slots::new(&self.table, &self.table)?;
        let mut erased = Writer::default();
        for (index, state) in self.edits.into_values() {
            if state == Previous::Absent {
                continue;
            }
            // A historical erase alone does not prove the payload. Keep a
            // confirmed pen as a tombstone for newer strokes linked to it.
            require(state == Previous::Matching)?;
            let range = &mut self.order[index].1;
            let pen = line(&mut &self.records[range.clone()], &slots)?;
            erased.data.clear();
            pen.erase(pen.header).write(&mut erased);
            range.end = range.start + erased.data.len();
            self.records[range.clone()].copy_from_slice(&erased.data);
        }
        let size: usize = self.order.iter().map(|(_, r)| r.len()).sum();
        require(self.prefix.len() + size <= MAX_BYTES)?;
        self.prefix.reserve(size);
        if self.reorder {
            // Every accepted left origin has a strictly smaller clock.
            self.order.sort_by_key(|(clock, _)| *clock);
        }
        for (_, range) in self.order {
            self.prefix.extend_from_slice(&self.records[range]);
        }
        Some(self.prefix)
    }
}
