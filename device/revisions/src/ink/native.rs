//! Align the three author tables before comparing operations. A record keeps
//! its clock and origins even if the file-local author byte has changed.
mod clones;
pub(super) mod images;
mod observation;
pub(crate) use observation::{observe_from, Observation};
mod scene;
#[cfg(unix)]
pub(crate) use scene::{appended_to, extended_parent};
mod text;

use super::{block, field, number, pen_payload, require, tag, HEADER};
use images::{Placement, Registry};
use indexmap::{IndexMap, IndexSet};
use scene::acyclic;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use text::Text;

type Key = (u8, u64);
type Uuid = [u8; 16];
type Table = BTreeMap<u8, Uuid>;
const END: Key = (0, 0);
const ROOT: Key = (0, 1);
const LIMIT: u64 = (1 << 48) - 2;
const MAX_BYTES: usize = 32 << 20;

// Three input indexes and a result coexist in WASM. Bound decoded records
// separately: tiny erase records cost far more in memory than on disk.
const MAX_RECORDS: usize = MAX_BYTES / 256;

fn count(data: &mut &[u8], remaining: &mut usize) -> Option<usize> {
    let n = usize::try_from(var(data)?).ok()?;
    *remaining = remaining.checked_sub(n)?;
    Some(n)
}

fn uuid(mut wire: Uuid) -> Uuid {
    wire[..4].reverse();
    wire[4..6].reverse();
    wire[6..8].reverse();
    wire
}

pub(crate) fn uuid_string(id: Uuid) -> String {
    let raw = hex::encode(id);
    format!(
        "{}-{}-{}-{}-{}",
        &raw[..8],
        &raw[8..12],
        &raw[12..16],
        &raw[16..20],
        &raw[20..]
    )
}

fn var(data: &mut &[u8]) -> Option<u64> {
    let mut value = 0;
    for shift in (0..49).step_by(7) {
        let byte = *data.split_off_first()?;
        value |= u64::from(byte & 127) << shift;
        if byte < 128 {
            return (value < (1 << 48) && (shift == 0 || byte != 0)).then_some(value);
        }
    }
    None
}

fn sub<'a>(data: &mut &'a [u8], key: u8) -> Option<&'a [u8]> {
    tag(data, key)?;
    field(data)
}

fn authors(bytes: &[u8]) -> Option<Table> {
    let mut data = bytes.strip_prefix(HEADER)?;
    require(!data.is_empty() && bytes.len() <= MAX_BYTES)?;
    let mut slots = Table::new();
    let mut names = BTreeMap::new();
    while !data.is_empty() {
        let (kind, version, mut body) = block(&mut data)?;
        require(version != u8::MAX)?;
        if kind != 9 {
            continue;
        }
        require(version <= 1)?;
        let n = var(&mut body)?;
        require(n <= 255)?;
        let mut declared = [false; 256];
        for _ in 0..n {
            let mut entry = sub(&mut body, 12)?;
            tag(&mut entry, 16)?;
            let name: Uuid = entry.split_off(..16)?.try_into().ok()?;
            let slot = *entry.split_off_first()?;
            require(slot > 0 && !declared[slot as usize] && name != [0; 16] && entry == [0])?;
            declared[slot as usize] = true;
            require(slots.insert(slot, name).is_none_or(|old| old == name))?;
            require(names.insert(name, slot).is_none_or(|old| old == slot))?;
        }
        require(body.is_empty())?;
    }
    Some(slots)
}

// A missing author can be a real addition or a pen removed by Undo.
// Allocate in source slot order so the same journal yields identical bytes.
fn extend_authors(table: &mut Table, source: &Table) -> Option<Vec<(u8, Uuid)>> {
    let mut extra = Vec::new();
    for &name in source.values() {
        if !table.values().any(|v| *v == name) {
            let slot = (1..=255).find(|k| !table.contains_key(k))?;
            table.insert(slot, name);
            extra.push((slot, name));
        }
    }
    Some(extra)
}

struct Slots([u8; 256]);

impl Slots {
    fn new(local: &Table, target: &Table) -> Option<Self> {
        let by_uuid: BTreeMap<_, _> = target.iter().map(|(&slot, name)| (name, slot)).collect();
        let mut slots = [0; 256];
        for (&slot, name) in local {
            slots[slot as usize] = *by_uuid.get(name)?;
        }
        Some(Self(slots))
    }

    fn key(&self, data: &mut &[u8], code: u8) -> Option<Key> {
        let (key, missing) = self.stamp(data, code)?;
        missing.is_none().then_some(key)
    }

    // An older tablet could drop the author of a stroke or image timestamp.
    // Keep the original slot, never applying this exception to a real link.
    fn stamp(&self, data: &mut &[u8], code: u8) -> Option<(Key, Option<u8>)> {
        if code != 0 {
            tag(data, code)?;
        }
        let slot = *data.split_off_first()?;
        let mapped = self.0[slot as usize];
        let missing = (slot != 0 && mapped == 0).then_some(slot);
        Some(((missing.unwrap_or(mapped), var(data)?), missing))
    }
}

#[derive(Default)]
struct Writer {
    data: Vec<u8>,
    used: IndexSet<u8>,
}

impl Writer {
    fn var(&mut self, mut n: u64) {
        while n >= 128 {
            self.data.push(n as u8 | 128);
            n >>= 7;
        }
        self.data.push(n as u8);
    }
    fn key(&mut self, code: u8, (author, clock): Key) {
        if code != 0 {
            self.data.push(code)
        }
        if author != 0 {
            self.used.insert(author);
        }
        self.data.push(author);
        self.var(clock);
    }
    fn frame(&mut self, header: &[u8], write: impl FnOnce(&mut Self)) {
        let at = self.data.len();
        self.data.extend([0; 4]);
        self.data.extend(header);
        write(self);
        let size = self.data.len() - at - 4 - header.len();
        self.data[at..at + 4].copy_from_slice(&(size as u32).to_le_bytes());
    }
    fn sub(&mut self, code: u8, write: impl FnOnce(&mut Self)) {
        self.var(code.into());
        self.frame(&[], write);
    }
}

// Same v6 empty layer as RmDocument.empty. Source pages have no .rm
// until the first annotation. Every reader uses the page ID for its author.
pub(crate) fn empty_page(page: &str) -> Option<Vec<u8>> {
    let mut id = [0; 16];
    hex::decode_to_slice(page.replace('-', ""), &mut id).ok()?;
    Some(blank(&[uuid(id)]).data)
}

fn blank(names: &[Uuid]) -> Writer {
    let mut w = Writer::default();
    w.data.extend(HEADER);
    w.frame(&[0, 0, 0, 9], |w| {
        w.var(names.len() as u64);
        for (i, name) in names.iter().enumerate() {
            w.sub(12, |w| {
                w.data.push(16);
                w.data.extend(name);
                w.data.extend([i as u8 + 1, 0]);
            })
        }
    });
    w.data.extend(
        hex::decode(concat!(
        "07000000000101001f010121013100",
        "190000000000010a14010000002400000000340000000044000000005400000000",
        "10000000000101011f000b2f000031014c030000001f0001",
        "1c000000000102021f00012c0a0000001f00002c0200000000013c050000001f00002101",
        "23000000000102021f000b2c110000001f000c2c0900000007014c6179657220313c050000001f00002101",
        "1a000000000101041f00012f000d3f00004f000054000000006c04000000022f000b"
    ))
        .unwrap(),
    );
    w
}

// The desktop reader can drop ink or reject the page if a new author
// table precedes the original one. Extend the first table in place.
fn add_authors(page: &mut Vec<u8>, extra: Vec<(u8, Uuid)>) -> Option<()> {
    if extra.is_empty() {
        return Some(());
    }
    let mut data = page.strip_prefix(HEADER)?;
    let (start, end, header, n, entries) = loop {
        if data.is_empty() {
            break (HEADER.len(), HEADER.len(), &[0, 1, 1, 9][..], 0, &[][..]);
        }
        let raw = data;
        let (kind, _, mut body) = block(&mut data)?;
        if kind == 9 {
            break (
                page.len() - raw.len(),
                page.len() - data.len(),
                &raw[4..8],
                var(&mut body)?,
                body,
            );
        }
    };
    let mut w = Writer::default();
    w.frame(header, |w| {
        w.var(n + extra.len() as u64);
        w.data.extend(entries);
        for (slot, name) in extra {
            w.data.extend([12, 19, 0, 0, 0, 16]);
            w.data.extend(name);
            w.data.extend([slot, 0]);
        }
    });
    page.splice(start..end, w.data);
    Some(())
}

type Header = [u8; 4];

#[derive(Clone, Copy, PartialEq)]
struct Links {
    id: Key,
    left: Key,
    right: Key,
    deleted: u32,
}

impl Links {
    fn read(b: &mut &[u8], s: &Slots) -> Option<Self> {
        let id = s.key(b, 0x2f)?;
        let left = s.key(b, 0x3f)?;
        let right = s.key(b, 0x4f)?;
        tag(b, 0x54)?;
        let deleted = number(b)?;
        require(id != END && id.1 + u64::from(deleted.max(1)) <= LIMIT)?;
        Some(Self {
            id,
            left,
            right,
            deleted,
        })
    }
    fn write(&self, w: &mut Writer) {
        w.key(0x2f, self.id);
        w.key(0x3f, self.left);
        w.key(0x4f, self.right);
        w.data.push(0x54);
        w.data.extend(self.deleted.to_le_bytes());
    }
}

// Field 8 is an optional fixed-width pen attribute after the IDs.
// Keep it in projection equality even when the editor doesn't render it.
type Pen<'a> = (&'a [u8], Option<u32>);

#[derive(Clone, Copy, PartialEq)]
enum Value<'a> {
    Empty,
    Group(Key),
    Line(Pen<'a>, Key, Option<Key>),
    Image(Placement<'a>),
    Opaque(&'a [u8]),
}

#[derive(Clone, Copy, PartialEq)]
struct Item<'a> {
    header: Header,
    parent: Key,
    links: Links,
    value: Value<'a>,
}

impl<'a> Item<'a> {
    fn read(header: Header, mut b: &'a [u8], s: &Slots) -> Option<(Self, Option<u8>)> {
        let mut unbound = None;
        let parent = s.key(&mut b, 0x1f)?;
        let links = Links::read(&mut b, s)?;
        let kind = header[3];
        let value = if b.is_empty() && matches!(kind, 4 | 5 | 8 | 15) {
            require(links.deleted > 0)?;
            Value::Empty
        } else if matches!(kind, 4 | 5 | 15) && !b.is_empty() {
            require(links.deleted == 0)?;
            let mut val = sub(&mut b, 0x6c)?;
            let value = if kind == 4 {
                tag(&mut val, 2)?;
                let node = s.key(&mut val, 0x2f)?;
                require(node != END && node != ROOT && node != parent)?;
                Value::Group(node)
            } else if kind == 15 {
                Value::Image(Placement::read(&mut val, s, &mut unbound)?)
            } else {
                let start = val;
                pen_payload(&mut val, header[2], true)?;
                let pen = &start[..start.len() - val.len()];
                let (time, missing) = s.stamp(&mut val, 0x6f)?;
                unbound = missing;
                let moved = if val.first() == Some(&0x7f) {
                    Some(s.key(&mut val, 0x7f)?)
                } else {
                    None
                };
                let attribute = if val.is_empty() {
                    None
                } else {
                    require(var(&mut val)? == 0x84)?;
                    Some(number(&mut val)?)
                };
                Value::Line((pen, attribute), time, moved)
            };
            require(val.is_empty() && b.is_empty())?;
            value
        } else {
            Value::Opaque(b)
        };
        let item = Self {
            header,
            parent,
            links,
            value,
        };
        Some((item, unbound))
    }
    fn write(&self, w: &mut Writer) {
        w.frame(&self.header, |w| {
            w.key(0x1f, self.parent);
            self.links.write(w);
            match self.value {
                Value::Empty => (),
                Value::Group(node) => w.sub(0x6c, |w| {
                    w.data.push(2);
                    w.key(0x2f, node)
                }),
                Value::Line((pen, attribute), time, moved) => w.sub(0x6c, |w| {
                    w.data.extend(pen);
                    w.key(0x6f, time);
                    if let Some(id) = moved {
                        w.key(0x7f, id)
                    }
                    if let Some(value) = attribute {
                        w.var(0x84);
                        w.data.extend(value.to_le_bytes());
                    }
                }),
                Value::Image(img) => w.sub(0x6c, |w| img.write(w)),
                Value::Opaque(raw) => w.data.extend(raw),
            }
        });
    }
    fn end(&self) -> u64 {
        self.links.id.1 + u64::from(self.links.deleted.max(1))
    }
    fn erase(&self, header: Header) -> Self {
        Self {
            header,
            links: Links {
                deleted: 1,
                ..self.links
            },
            value: Value::Empty,
            ..*self
        }
    }
}

/// A tablet can erase part of an incoming browser shape before the
/// installation receipt was committed. Require an explicit erase of a
/// newly delivered stroke and byte-identical records everywhere else.
#[cfg(unix)]
pub(crate) fn erased_new(parent: &[u8], target: &[u8], after: &[u8]) -> Option<()> {
    let table = authors(target)?;
    let slots = Slots::new(&table, &table)?;
    let prior = Page::read(parent, &Slots::new(&authors(parent)?, &table)?)?;
    let installed = Page::read(target, &slots)?;
    require(installed.same_unbound(&prior))?;
    let occupied = prior.input_ranges(&[&installed.items])?;
    installed.distinct(shared_ranges(&installed.items, &[&prior.items])?)?;
    let mut target = target.strip_prefix(HEADER)?;
    let mut after = after.strip_prefix(HEADER)?;
    let mut seen = false;
    while !target.is_empty() {
        let (original, current) = (target, after);
        let (kind, _, body) = block(&mut target)?;
        let (_, _, new) = block(&mut after)?;
        if original[..original.len() - target.len()] == current[..current.len() - after.len()] {
            continue;
        }
        require(kind == 5 && original[4..8] == current[4..8])?;
        let header = original[4..8].try_into().ok()?;
        let (stroke, None) = Item::read(header, body, &slots)? else {
            return None;
        };
        require(
            matches!(stroke.value, Value::Line(..))
                && stroke.links.id.0 != 0
                && covering(&occupied, stroke.links.id).is_none()
                && Item::read(header, new, &slots)? == (stroke.erase(header), None),
        )?;
        seen = true;
    }
    require(seen && after.is_empty())
}

pub(crate) type Portable = (Uuid, u64);
// A native Undo may remove an entire author slot. Include tombstones
// and erased ranges when checking whether an alias was used before.
pub(crate) fn unused_aliases(ink: &[u8], aliases: &[Portable]) -> Option<()> {
    let table = authors(ink)?;
    let page = Page::read(ink, &Slots::new(&table, &table)?)?;
    let spans = ranges(&page.items)?;
    let slots: BTreeMap<_, _> = table.iter().map(|(&s, &a)| (uuid(a), s)).collect();
    require(aliases.iter().all(|(name, time)| {
        slots
            .get(name)
            .is_none_or(|slot| covering(&spans, (*slot, *time)).is_none())
    }))
}

// A stock copy can publish a pen between a tablet's offline save and
// Undo. A later unrelated save may have reordered the page. Compare the
// actual records, including their authors and origins, not their positions.
pub(crate) fn offline_undo(
    base: &[u8],
    draft: &[u8],
    previous: &[u8],
    merged: &mut Vec<u8>,
) -> Option<()> {
    let table = authors(merged)?;
    let mut page = Page::read(merged, &Slots::new(&table, &table)?)?;
    let aligned = |bytes: &[u8]| {
        // Undo can remove an author from the table entirely. Extra slots
        // are local to this comparison and never written to the page.
        let names = authors(bytes)?;
        let mut target = table.clone();
        extend_authors(&mut target, &names)?;
        Slots::new(&names, &target)
    };
    let base = ranges(&Page::read(base, &aligned(base)?)?.items)?;
    let local = Page::read(draft, &aligned(draft)?)?;
    let draft = ranges(&local.items)?;
    let saved = Page::read(previous, &aligned(previous)?)?;
    let mut changed = false;
    for (&id, line) in &mut page.items {
        if matches!(line.value, Value::Line(..))
            && id.0 != 0
            && covering(&base, id).is_none()
            && saved.items.get(&id) == Some(line)
        {
            require(!page.unbound.contains_key(&id) && !saved.unbound.contains_key(&id))?;
            *line = match covering(&draft, id) {
                None => line.erase(line.header),
                Some(key) => {
                    let item = local.items.get(&key)?;
                    if !matches!(item.header[3], 5 | 8) || *item != line.erase(item.header) {
                        continue;
                    }
                    *item
                }
            };
            changed = true;
        }
    }
    if changed {
        *merged = page.write(&table, &table, merged.len())?;
    }
    Some(())
}

// Retire proven obsolete lines while keeping their original links for
// later strokes. The caller supplies either Undo or projection evidence.
pub(crate) fn retire_lines(ink: &mut Vec<u8>, mut obsolete: HashSet<Portable>) -> Option<()> {
    let table = authors(ink)?;
    let mut page = Page::read(ink, &Slots::new(&table, &table)?)?;
    for (&id, line) in &mut page.items {
        if id.0 != 0 && obsolete.remove(&(uuid(*table.get(&id.0)?), id.1)) {
            require(matches!(line.value, Value::Line(..)) && !page.unbound.contains_key(&id))?;
            *line = line.erase(line.header);
        }
    }
    require(obsolete.is_empty())?;
    *ink = page.write(&table, &table, ink.len())?;
    Some(())
}

pub(crate) type Moves<T = Portable> = HashMap<T, (T, Shift)>;

#[derive(Default)]
struct Translations {
    // Resolve the immediate predecessor even for a move we cannot prove.
    // A competing erase then has to pass the same checks as an overlay.
    repeated: HashMap<Key, Key>,
    verified: Moves<Key>,
}

impl Translations {
    fn predecessor(&self, id: Key, origin: Key) -> Key {
        self.repeated.get(&id).copied().unwrap_or(origin)
    }
}

#[derive(Default)]
pub(crate) struct LineChanges {
    pub moved: Moves,
    pub erased: HashSet<Portable>,
}

// A move must be a new line naming a single, explicitly erased predecessor.
// Align author slots and require identical origins on the tombstone. A
// partial selection, a competing successor or a changed pen stays native.
pub(crate) fn line_changes(before: &[u8], after: &[u8]) -> Option<LineChanges> {
    let names = authors(after)?;
    let old = Page::read(before, &Slots::new(&authors(before)?, &names)?)?;
    let new = Page::read(after, &Slots::new(&names, &names)?)?;
    let portable = |(slot, clock): Key| (uuid(names[&slot]), clock);
    let mut changes = LineChanges::default();
    let translations = new.translations(&old)?;
    // A hidden layer or a successor with a different pen is not a deletion.
    let mut replaced = HashSet::new();
    for (&id, item) in &new.items {
        if let Value::Line(_, _, Some(origin)) = item.value {
            replaced.insert(origin);
            replaced.insert(translations.predecessor(id, origin));
        }
    }
    let erased = old.items.iter().filter(|(id, item)| {
        id.0 != 0
            && matches!(item.value, Value::Line(..))
            && !replaced.contains(*id)
            && new
                .items
                .get(*id)
                .is_none_or(|next| matches!(next.value, Value::Empty))
    });
    let attached = new.attached(erased.clone().map(|(_, item)| item.parent))?;
    for (&id, item) in erased {
        if attached[&item.parent] {
            changes.erased.insert(portable(id));
        }
    }
    for (from, (id, delta)) in translations.verified {
        let parent = old.items[&from].parent;
        // An anchored pen uses the editor's text layout, not page coordinates.
        if parent == new.items[&id].parent
            && [&old, &new].iter().all(|page| {
                page.layers
                    .get(&parent)
                    .is_none_or(|layer| layer.target(0x7c).is_none())
            })
        {
            changes.moved.insert(portable(from), (portable(id), delta));
        }
    }
    Some(changes)
}

impl Page<'_> {
    fn translations(&self, old: &Self) -> Option<Translations> {
        let mut moves = Translations::default();
        if !self
            .items
            .values()
            .any(|i| matches!(i.value, Value::Line(_, _, Some(_))))
        {
            return Some(moves);
        }
        let occupied = ranges(&old.items)?;
        // A second move can still name the original pen. Only an
        // unambiguous incarnation in the same layer can stand in for it.
        let mut lineage = HashMap::new();
        for (&id, item) in &old.items {
            if let Value::Line(_, _, Some(origin)) = item.value {
                lineage
                    .entry((origin, item.parent))
                    .and_modify(|prior| *prior = None)
                    .or_insert(Some(id));
            }
        }
        let mut seen = HashSet::new();
        for (&id, line) in &self.items {
            let Value::Line((b, attr), time, Some(from)) = line.value else {
                continue;
            };
            let from = match old.items.get(&from).map(|i| i.value) {
                Some(Value::Line(..)) => from,
                Some(Value::Empty) if old.items.get(&from) == self.items.get(&from) => {
                    let Some(&Some(prior)) = lineage.get(&(from, line.parent)) else {
                        continue;
                    };
                    if prior != id {
                        moves.repeated.insert(id, prior);
                    }
                    prior
                }
                _ => continue,
            };
            if !seen.insert(from) {
                moves.verified.remove(&from);
                continue;
            }
            let prior = &old.items[&from];
            let Value::Line((a, previous), stamp, _) = prior.value else {
                continue;
            };
            if from.0 == 0
                || id.0 == 0
                || prior.header[2] != 2
                || line.header != prior.header
                || attr != previous
                || covering(&occupied, id).is_some()
                || self.items.get(&from) != Some(&prior.erase(prior.header))
                || old.unbound.contains_key(&from)
                || self.unbound.contains_key(&id)
                || time != stamp && (line.parent != prior.parent || time != id)
            {
                continue;
            }
            if let Some(delta) = translation(a, b) {
                moves.verified.insert(from, (id, delta));
            }
        }
        Some(moves)
    }
}

// Coordinates are stored as f32. A single translation can round differently
// at each point. Intersect the shifts that could encode every observed point,
// first within one pen and then across all pens that belong to the shape.
#[derive(Clone, Copy)]
pub(crate) struct Shift {
    pub(crate) bounds: [(f64, f64); 2],
    pub(crate) delta: [f64; 2],
}

impl Shift {
    fn point(a: &[u8], b: &[u8]) -> Option<Self> {
        let mut shift = Self {
            bounds: [(0., 0.); 2],
            delta: [0.; 2],
        };
        for (axis, i) in [0, 4].into_iter().enumerate() {
            let coord = |p: &[u8]| f32::from_le_bytes(p[i..i + 4].try_into().unwrap());
            let (x, y) = (f64::from(coord(a)), coord(b));
            let d = f64::from(y) - x;
            require((x + d) as f32 == y)?;
            let bound = |neighbor| (f64::from(y) + f64::from(neighbor)) * 0.5 - x;
            let (mut lo, mut hi) = (bound(y.next_down()), bound(y.next_up()));
            if (x + lo) as f32 != y {
                lo = lo.next_up()
            }
            if (x + hi) as f32 != y {
                hi = hi.next_down()
            }
            shift.bounds[axis] = (lo, hi);
            shift.delta[axis] = d;
        }
        Some(shift)
    }

    pub(crate) fn include(self, common: &mut Option<Self>) -> bool {
        let common = common.get_or_insert(self);
        for (i, (min, max)) in self.bounds.into_iter().enumerate() {
            let (lo, hi) = &mut common.bounds[i];
            *lo = lo.max(min);
            *hi = hi.min(max);
            if *lo > *hi {
                return false;
            }
            if common.delta[i] < *lo || common.delta[i] > *hi {
                common.delta[i] = (*lo + *hi) * 0.5;
            }
        }
        true
    }
}

// Both inputs have passed pen_payload for v2. Only x and y may differ.
fn translation(a: &[u8], b: &[u8]) -> Option<Shift> {
    require(a.get(..30)? == b.get(..30)?)?;
    let mut delta = None;
    for (p, q) in a[30..].chunks_exact(14).zip(b[30..].chunks_exact(14)) {
        require(p[8..] == q[8..] && Shift::point(p, q)?.include(&mut delta))?;
    }
    delta
}

type Projection<'a> = (Pen<'a>, Portable, Option<[u8; 32]>);

/// Compare native ownership by pen data and parent identity, independent of
/// author slots. Hidden layers still own their ink, erased links do not.
pub(crate) fn live_lines(ink: &[u8]) -> Option<HashMap<Portable, Projection<'_>>> {
    let mut table = authors(ink)?;
    let mut page = Page::read(ink, &Slots::new(&table, &table)?)?;
    scene::projection_ranges(&mut page)?;
    table.insert(0, [0; 16]);
    let portable = |(slot, clock): Key| (uuid(table[&slot]), clock);
    // The editor offsets lines by their direct parent's text anchor. Layout
    // can move when text reflows, even if the anchor and pen are unchanged.
    // Compare layout inputs once per anchored layer, ignoring anchor stamps.
    use sha2::{Digest, Sha256};
    let mut anchors = HashMap::new();
    let mut layout = None;
    for (&id, node) in &page.layers {
        let Some((slot, clock)) = node.target(0x7c) else {
            continue;
        };
        let text = layout.get_or_insert_with(|| {
            let mut w = Writer::default();
            if let Some(t) = &page.text {
                t.write(&mut w);
            }
            let mut hash = Sha256::new().chain_update(w.data);
            for slot in w.used {
                hash.update(table[&slot]);
            }
            hash.finalize()
        });
        let mut hash = Sha256::new()
            .chain_update(*text)
            .chain_update(table[&slot])
            .chain_update(clock.to_le_bytes());
        for (_, reg) in node.fields.range(0x8c..) {
            let Field::Raw(bytes) = reg.value else {
                return None;
            };
            hash.update(bytes);
        }
        anchors.insert(id, <[u8; 32]>::from(hash.finalize()));
    }
    let lines = page
        .items
        .iter()
        .filter_map(|(&id, item)| match item.value {
            Value::Line(pen, ..) if id.0 != 0 => Some((id, pen, item.parent)),
            _ => None,
        });
    let attached = page.attached(lines.clone().map(|(_, _, parent)| parent))?;
    Some(
        lines
            .filter(|(_, _, parent)| attached[parent])
            .map(|(id, pen, parent)| {
                (
                    portable(id),
                    (pen, portable(parent), anchors.get(&parent).copied()),
                )
            })
            .collect(),
    )
}

fn string<'a>(b: &mut &'a [u8]) -> Option<&'a str> {
    let len = usize::try_from(var(b)?).ok()?;
    tag(b, 1)?;
    std::str::from_utf8(b.split_off(..len)?).ok()
}

#[derive(Clone, Copy, PartialEq)]
enum Field<'a> {
    Ref(Key),
    Raw(&'a [u8]),
}

#[derive(Clone, Copy, PartialEq)]
struct Register<'a> {
    stamp: Key,
    value: Field<'a>,
}

impl<'a> Register<'a> {
    fn read(b: &mut &'a [u8], s: &Slots, kind: u8) -> Option<Self> {
        let stamp = s.key(b, 0x1f)?;
        let orig = *b;
        let value = if kind == 0x2f {
            Field::Ref(s.key(b, kind)?)
        } else {
            tag(b, kind)?;
            match kind {
                0x21 => {
                    b.split_off_first()?;
                }
                0x24 => require(f32::from_bits(number(b)?).is_finite())?,
                0x2c => {
                    field(b)?;
                }
                _ => return None,
            }
            Field::Raw(&orig[..orig.len() - b.len()])
        };
        Some(Self { stamp, value })
    }
    fn write(&self, w: &mut Writer) {
        w.key(0x1f, self.stamp);
        match self.value {
            Field::Ref(k) => w.key(0x2f, k),
            Field::Raw(bytes) => w.data.extend(bytes),
        }
    }
    fn wins(&self, base: Option<&Self>, head: Option<&Self>, table: &Table) -> Option<bool> {
        if Some(self) == base || Some(self) == head {
            return Some(false);
        }
        if let Some(old) = base {
            require(self.stamp != old.stamp && self.stamp.1 >= old.stamp.1)?
        }
        let Some(current) = head else {
            return Some(true);
        };
        require(self.stamp != current.stamp)?;
        // Equal clocks prefer the smaller UUID in native byte order.
        Some(if self.stamp.1 == current.stamp.1 {
            table[&self.stamp.0] < table[&current.stamp.0]
        } else {
            self.stamp.1 > current.stamp.1
        })
    }
}

#[derive(Clone, PartialEq)]
struct Node<'a> {
    header: Header,
    fields: BTreeMap<u8, Register<'a>>,
    extra: &'a [u8],
}

impl<'a> Node<'a> {
    // New scene info may include page bounds and orientation. Only copy
    // these fields verbatim when their stamps need no author remapping.
    fn check_layout(&self) -> Option<()> {
        let mut b = self.extra;
        for (code, size) in [(0x5c, 8), (0x6c, 32), (0x7c, 16), (0x8c, 16), (0x9c, 1)] {
            if b.first() != Some(&(code as u8)) {
                continue;
            }
            require(var(&mut b)? == code)?;
            let mut data = field(&mut b)?;
            if !matches!(code, 0x5c | 0x7c) {
                tag(&mut data, 0x1f)?;
                tag(&mut data, 0)?;
                var(&mut data)?;
                let value = sub(&mut data, 0x2c)?;
                require(data.is_empty())?;
                data = value;
            }
            require(
                data.len() == size
                    && (size <= 8
                        || data
                            .chunks_exact(8)
                            .all(|v| f64::from_le_bytes(v.try_into().unwrap()).is_finite())),
            )?;
        }
        require(b.is_empty())
    }

    fn read(header: Header, mut b: &'a [u8], s: &Slots) -> Option<Self> {
        let mut fields = BTreeMap::new();
        let mut read = |code: u8, kind: u8, optional: bool| -> Option<()> {
            if optional && b.first() != Some(&code) {
                return Some(());
            }
            require(var(&mut b)? == u64::from(code))?;
            let mut data = field(&mut b)?;
            let reg = Register::read(&mut data, s, kind)?;
            require(data.is_empty())?;
            if let Field::Raw(raw) = reg.value {
                if kind == 0x2c {
                    let mut label = &raw[5..];
                    string(&mut label)?;
                    require(label.is_empty())?;
                } else if kind == 0x21 {
                    require(raw[1] <= if code == 0x8c { 2 } else { 1 })?;
                }
            }
            fields.insert(code, reg);
            Some(())
        };
        if header[3] == 13 {
            read(0x1c, 0x2f, false)?;
            read(0x2c, 0x21, true)?;
            read(0x3c, 0x21, true)?;
        } else {
            read(0x2c, 0x2c, false)?;
            read(0x3c, 0x21, false)?;
            read(0x7c, 0x2f, true)?;
            read(0x8c, 0x21, true)?;
            read(0x9c, 0x24, true)?;
            read(0xac, 0x24, true)?;
            require(matches!(fields.len(), 2 | 6))?;
        }
        Some(Self {
            header,
            fields,
            extra: b,
        })
    }
    fn write(&self, w: &mut Writer, id: Option<Key>) {
        w.frame(&self.header, |w| {
            if let Some(id) = id {
                w.key(0x1f, id)
            }
            for (&code, reg) in &self.fields {
                w.sub(code, |w| reg.write(w));
            }
            w.data.extend(self.extra);
        });
    }
    fn target(&self, code: u8) -> Option<Key> {
        match self.fields.get(&code)?.value {
            Field::Ref(k) => Some(k),
            _ => None,
        }
    }
    fn combine(
        &self,
        base: Option<&Self>,
        head: &Self,
        table: &Table,
        observed: bool,
    ) -> Option<Self> {
        if self.header[3] == 13 {
            require(
                (self.header, self.extra) == (head.header, head.extra)
                    || base.is_some_and(|b| (self.header, self.extra) == (b.header, b.extra)),
            )?;
        } else {
            require(self.header == head.header && self.extra == head.extra)?;
            if observed {
                let same = |other: &Self| self.fields.range(0x7c..).eq(other.fields.range(0x7c..));
                require(same(head) || base.is_some_and(same))?;
            } else {
                require(
                    self.fields
                        .range(0x7c..)
                        .map(|(_, r)| r.value)
                        .eq(head.fields.range(0x7c..).map(|(_, r)| r.value)),
                )?;
            }
        }
        let mut result = head.clone();
        for (&code, r) in &self.fields {
            if observed && code >= 0x7c {
                continue;
            }
            if r.wins(
                base.and_then(|b| b.fields.get(&code)),
                head.fields.get(&code),
                table,
            )? {
                result.fields.insert(code, *r);
            }
        }
        Some(result)
    }
}

#[derive(Clone, Copy, PartialEq)]
struct Tree {
    header: Header,
    node: Key,
    update: u8,
    parent: Key,
}

#[derive(Clone, Copy, PartialEq)]
enum Record<'a> {
    Raw(&'a [u8]),
    Tree(Key),
    Layer(Key),
    Info,
    Text,
    Images(usize),
    Item(Key),
}

type Items<'a> = IndexMap<Key, Item<'a>>;
type Ranges = BTreeMap<Key, u64>;

fn ranges(items: &Items) -> Option<Ranges> {
    shared_ranges(items, &[])
}

// Older files may keep individual tombstones inside a longer erase.
// Index the outer range for lookups, but preserve every original record.
// Merging is safe only if all inputs agree on both tombstones.
fn shared_ranges(items: &Items, peers: &[&Items]) -> Option<Ranges> {
    let mut spans: Ranges = items.iter().map(|(&id, item)| (id, item.end())).collect();
    let mut active = Vec::<(Key, u64)>::new();
    let mut nested = Vec::new();
    for (&id, &end) in &spans {
        while active
            .last()
            .is_some_and(|&(start, end)| id >= (start.0, end))
        {
            active.pop();
        }
        if let Some(&(outer, limit)) = active.last() {
            let (wide, inner) = (&items[&outer], &items[&id]);
            require(
                end <= limit
                    && wide.value == Value::Empty
                    && inner.value == Value::Empty
                    && wide.parent == inner.parent
                    && peers
                        .iter()
                        .all(|p| p.get(&outer) == Some(wide) && p.get(&id) == Some(inner)),
            )?;
            nested.push(id);
        }
        if end > id.1 + 1 {
            active.push((id, end));
        }
    }
    for id in nested {
        spans.remove(&id);
    }
    Some(spans)
}

fn disjoint(spans: &Ranges) -> Option<()> {
    let mut last = END;
    for (&start, &end) in spans {
        require(start >= last)?;
        last = (start.0, end);
    }
    Some(())
}

fn covering(spans: &Ranges, id: Key) -> Option<Key> {
    let (&first, &end) = spans.range(..=id).next_back()?;
    (first.0 == id.0 && end > id.1).then_some(first)
}

#[derive(Clone, PartialEq)]
enum Opaque<'a> {
    Migration(Header, Key, &'a [u8]),
    Glyph(Item<'a>),
    Raw(&'a [u8]),
}

#[derive(Default, Clone)]
struct Page<'a> {
    order: Vec<Record<'a>>,
    opaque: Vec<Opaque<'a>>,
    format: Option<(Header, bool, &'a [u8])>,
    trees: IndexMap<Key, Tree>,
    layers: IndexMap<Key, Node<'a>>,
    info: Option<Node<'a>>,
    text: Option<Text<'a>>,
    images: Vec<Registry<'a>>,
    items: Items<'a>,
    unbound: BTreeMap<Key, u8>,
}

impl<'a> Page<'a> {
    fn same_unbound(&self, other: &Self) -> bool {
        self.unbound == other.unbound
            && self
                .unbound
                .keys()
                .all(|id| self.items[id] == other.items[id])
    }

    fn read(bytes: &'a [u8], s: &Slots) -> Option<Self> {
        let mut page = Self::default();
        let mut remaining = MAX_RECORDS;
        let mut data = bytes.strip_prefix(HEADER)?;
        while !data.is_empty() {
            let start = data;
            let (kind, _, mut b) = block(&mut data)?;
            remaining = remaining.checked_sub(if kind == 2 { 4 } else { 1 })?;
            let raw = &start[..start.len() - data.len()];
            let header: Header = raw[4..8].try_into().ok()?;
            let record = match kind {
                9 => Record::Raw(raw),
                10 => {
                    for code in [0x14, 0x24, 0x34, 0x44] {
                        tag(&mut b, code)?;
                        number(&mut b)?;
                    }
                    let folio = b.first() == Some(&0x54);
                    if folio {
                        tag(&mut b, 0x54)?;
                        number(&mut b)?;
                    }
                    require(page.format.replace((header, folio, b)).is_none())?;
                    Record::Raw(raw)
                }
                1 => {
                    let id = s.key(&mut b, 0x1f)?;
                    let node = s.key(&mut b, 0x2f)?;
                    tag(&mut b, 0x31)?;
                    let update = *b.split_off_first()?;
                    let mut sub = sub(&mut b, 0x4c)?;
                    let parent = s.key(&mut sub, 0x1f)?;
                    require(update <= 1 && b.is_empty() && sub.is_empty())?;
                    require(
                        page.trees
                            .insert(
                                id,
                                Tree {
                                    header,
                                    node,
                                    update,
                                    parent,
                                },
                            )
                            .is_none(),
                    )?;
                    Record::Tree(id)
                }
                2 => {
                    let id = s.key(&mut b, 0x1f)?;
                    require(page.layers.insert(id, Node::read(header, b, s)?).is_none())?;
                    Record::Layer(id)
                }
                13 => {
                    require(page.info.replace(Node::read(header, b, s)?).is_none())?;
                    Record::Info
                }
                7 => {
                    require(
                        page.text
                            .replace(Text::read(header, b, s, &mut remaining)?)
                            .is_none(),
                    )?;
                    Record::Text
                }
                14 => {
                    page.images
                        .push(Registry::read(header, b, s, &mut remaining)?);
                    Record::Images(page.images.len() - 1)
                }
                3..=6 | 8 | 15 => {
                    let (item, missing) = Item::read(header, b, s)?;
                    let id = item.links.id;
                    require(page.items.insert(id, item).is_none())?;
                    if kind == 3 {
                        page.opaque.push(Opaque::Glyph(item));
                    }
                    if let Some(stamp) = missing {
                        page.unbound.insert(id, stamp);
                        Record::Raw(raw)
                    } else {
                        Record::Item(id)
                    }
                }
                0 => {
                    let key = s.key(&mut b, 0x1f)?;
                    let tail = b;
                    tag(&mut b, 0x21)?;
                    require(*b.split_off_first()? <= 1)?;
                    page.opaque.push(Opaque::Migration(header, key, tail));
                    Record::Raw(raw)
                }
                _ => {
                    page.opaque.push(Opaque::Raw(raw));
                    Record::Raw(raw)
                }
            };
            page.order.push(record);
        }
        Some(page)
    }

    fn write(&self, live: &Table, target: &Table, size: usize) -> Option<Vec<u8>> {
        let mut w = Writer::default();
        let records = self.order.len()
            + self.layers.len() * 3
            + self.text.as_ref().map_or(0, Text::records)
            + self.images.iter().map(Registry::records).sum::<usize>();
        require(records <= MAX_RECORDS)?;
        w.data.reserve(size);
        w.data.extend(HEADER);
        for &record in &self.order {
            match record {
                Record::Tree(id) => {
                    let t = self.trees[&id];
                    w.frame(&t.header, |w| {
                        w.key(0x1f, id);
                        w.key(0x2f, t.node);
                        w.data.extend([0x31, t.update]);
                        w.sub(0x4c, |w| w.key(0x1f, t.parent));
                    });
                }
                Record::Images(i) => self.images[i].write(&mut w),
                Record::Layer(id) => self.layers[&id].write(&mut w, Some(id)),
                Record::Info => self.info.as_ref().unwrap().write(&mut w, None),
                Record::Text => self.text.as_ref().unwrap().write(&mut w),
                Record::Item(id) => self.items[&id].write(&mut w),
                Record::Raw(raw) => w.data.extend(raw),
            }
        }
        let extra = w
            .used
            .into_iter()
            .filter(|k| !live.contains_key(k))
            .map(|k| (k, target[&k]))
            .collect();
        add_authors(&mut w.data, extra)?;
        (w.data.len() <= MAX_BYTES).then_some(w.data)
    }

    fn input_ranges(&self, peers: &[&Items]) -> Option<Ranges> {
        let spans = shared_ranges(&self.items, peers)?;
        if spans.len() != self.items.len() {
            self.distinct(spans.clone())?;
        }
        Some(spans)
    }

    fn distinct(&self, mut spans: Ranges) -> Option<()> {
        for &id in self.layers.keys().chain(
            self.trees
                .keys()
                .filter(|id| !self.layers.contains_key(*id)),
        ) {
            if id.0 != 0 {
                require(spans.insert(id, id.1 + 1).is_none())?
            }
        }
        if let Some(text) = &self.text {
            for (id, end) in text.spans() {
                if id.0 != 0 {
                    require(spans.insert(id, end).is_none())?
                }
            }
        }
        disjoint(&spans)
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Origin<'a> {
    Writer,
    Replica {
        scope: [u8; 32],
        raw: bool,
        bare: bool,
        previous: Option<&'a [u8]>,
    },
    Mirror,
    Recheck,
    UndoWitness,
}

pub(crate) fn merge(
    base: &[u8],
    incoming: &[u8],
    live: &[u8],
    origin: Origin,
    verified: &[String],
) -> Option<Vec<u8>> {
    merge_recording(
        base,
        incoming,
        live,
        origin,
        (verified, None),
        &mut Vec::new(),
        origin == Origin::Writer,
    )
}

pub(crate) fn merge_recording(
    base: &[u8],
    incoming: &[u8],
    live: &[u8],
    origin: Origin,
    verified: (&[String], Option<&mut images::PhotoErases>),
    recorded: &mut Vec<Portable>,
    shared: bool,
) -> Option<Vec<u8>> {
    let (old, current) = (base, live);
    let previous = authors(base)?;
    let size = (live.len() + incoming.len().saturating_sub(base.len()) + 128).min(MAX_BYTES);
    let local_authors = authors(incoming)?;
    let head = authors(live)?;
    let mut table = head.clone();
    table.insert(0, [0; 16]);
    let mut live = Page::read(live, &Slots::new(&head, &table)?)?;
    let reserved: BTreeSet<_> = live.unbound.values().copied().collect();
    let names: BTreeSet<_> = previous
        .values()
        .chain(local_authors.values())
        .copied()
        .map(uuid)
        .collect();
    for name in names.into_iter().map(uuid) {
        if !table.values().any(|v| *v == name) {
            let free = (1..=255).find(|k| !table.contains_key(k) && !reserved.contains(k))?;
            table.insert(free, name);
        }
    }
    let mut base = Page::read(base, &Slots::new(&previous, &table)?)?;
    let mut local = Page::read(incoming, &Slots::new(&local_authors, &table)?)?;
    require(live.same_unbound(&base) && live.same_unbound(&local))?;
    scene::isolate_erasures(
        (&mut base, old, &previous),
        (&mut local, incoming, &local_authors),
        (&mut live, current, &head),
    )?;
    // A stock replay can contain a pen removed by an earlier offline
    // Undo. Check the full scene as if that exact pen were an addition.
    // The caller still requires byte equality with the original merge.
    let origin = if origin == Origin::UndoWitness {
        base.distinct(ranges(&base.items)?)?;
        local.distinct(ranges(&local.items)?)?;
        let mut current = ranges(&live.items)?;
        base.items.retain(|&id, pen| {
            if id.0 != 0
                && matches!(pen.value, Value::Line(_, _, None))
                && local.items.get(&id) == Some(pen)
                && !live.items.contains_key(&id)
            {
                current.insert(id, pen.end());
                recorded.push((uuid(table[&id.0]), id.1));
                return false;
            }
            true
        });
        require(!recorded.is_empty())?;
        // Account for clocks inside text runs, range erases and layer IDs.
        live.distinct(current)?;
        base.order
            .retain(|r| !matches!(r, Record::Item(key) if !base.items.contains_key(key)));
        Origin::Recheck
    } else {
        clones::align(&mut base, &mut local, &live, &mut table, origin, recorded)?;
        origin
    };
    let result = scene::merge(base, local, live, &table, origin, verified, shared)?;
    result.write(&head, &table, size)
}

#[cfg(test)]
mod tests;
