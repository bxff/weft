//! Align the three author tables before comparing operations. A record keeps
//! its clock and origins even if the file-local author slot has changed.
pub(super) mod changes;
#[cfg(test)]
mod clones;
mod fragments;
mod guest;
pub(crate) use guest::guest_delta;
#[cfg(any(test, target_arch = "wasm32"))]
pub(crate) use guest::recovered_preview;
pub use guest::{guest_assets, guest_ink};
pub(super) mod images;
#[cfg(test)]
mod observation;
mod retained;
pub(crate) use retained::{
    continued_return, follow_retired, import_retired_erases, retained_join, retained_page,
    retained_replay, retired_edit, retired_erasures,
};
mod scene;
#[cfg(any(test, target_arch = "wasm32"))]
pub(super) use scene::added_pens;
#[cfg(unix)]
pub(crate) use scene::{appended_to, extended_parent};
mod text;

use super::{block, field, number, pen_payload, require, tag, HEADER};
use crate::codec::{
    clock_end, next_author_slot, prelude_frame, read_id, read_var as var, uuid_bytes as uuid,
    write_var, CLOCK_LIMIT as LIMIT,
};
use images::{Placement, Registry};
use indexmap::{IndexMap, IndexSet};
use scene::acyclic;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
pub use text::{tablet_page_compatible, tablet_text_compatible};
use text::Text;

type Slot = u16;
type Key = (Slot, u64);
type Uuid = [u8; 16];
type Table = BTreeMap<Slot, Uuid>;
const END: Key = (0, 0);
const ROOT: Key = (0, 1);
const MAX_BYTES: usize = 32 << 20;

// Three input indexes and a result coexist in WASM. Bound decoded records
// separately: tiny erase records cost far more in memory than on disk.
const MAX_RECORDS: usize = MAX_BYTES / 256;

fn count(data: &mut &[u8], remaining: &mut usize) -> Option<usize> {
    let n = usize::try_from(var(data)?).ok()?;
    *remaining = remaining.checked_sub(n)?;
    Some(n)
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

fn sub<'a>(data: &mut &'a [u8], key: u8) -> Option<&'a [u8]> {
    tag(data, key)?;
    field(data)
}

fn authors(bytes: &[u8]) -> Option<Table> {
    let mut data = bytes.strip_prefix(HEADER)?;
    require(!data.is_empty() && bytes.len() <= MAX_BYTES)?;
    let mut slots = Table::new();
    let mut names = BTreeMap::new();
    let mut leading = true;
    while !data.is_empty() {
        let header = data;
        let (kind, _, mut body) = block(&mut data)?;
        require(kind != 0 || leading || header[5] == 0)?;
        // A late table can supply an otherwise unbound legacy slot.
        // It cannot relabel earlier records by overwriting the dictionary.
        leading &= prelude_frame(kind, header[5]);
        if kind != 9 {
            continue;
        }
        let n = var(&mut body)?;
        require(n <= u64::from(Slot::MAX))?;
        let mut declared = BTreeSet::new();
        for _ in 0..n {
            let mut entry = sub(&mut body, 12)?;
            tag(&mut entry, 16)?;
            let name: Uuid = entry.split_off(..16)?.try_into().ok()?;
            let slot = Slot::from_le_bytes(entry.try_into().ok()?);
            require(slot > 0 && declared.insert(slot) && name != [0; 16])?;
            if !leading && slots.contains_key(&slot) {
                continue;
            }
            require(slots.insert(slot, name).is_none_or(|old| old == name))?;
            require(names.insert(name, slot).is_none_or(|old| old == slot))?;
        }
        require(body.is_empty())?;
    }
    Some(slots)
}

// A missing author can be a real addition or a pen removed by Undo.
// Allocate in source slot order so the same journal yields identical bytes.
fn extend_authors(table: &mut Table, source: &Table) -> Option<Vec<(Slot, Uuid)>> {
    assign(table, source.values().copied(), &BTreeSet::new())
}

fn assign(
    table: &mut Table,
    names: impl IntoIterator<Item = Uuid>,
    reserved: &BTreeSet<Slot>,
) -> Option<Vec<(Slot, Uuid)>> {
    let mut present: BTreeSet<_> = table.values().copied().collect();
    let mut last = 0;
    let mut extra = Vec::new();
    for name in names {
        if present.insert(name) {
            last = next_author_slot(last, |k| table.contains_key(&k) || reserved.contains(&k))?;
            table.insert(last, name);
            extra.push((last, name));
        }
    }
    Some(extra)
}

struct Slots(Vec<Slot>, std::cell::Cell<u64>);

impl Slots {
    fn new(local: &Table, target: &Table) -> Option<Self> {
        let by_uuid = target.iter().map(|(&slot, &name)| (name, slot)).collect();
        Self::aligned(local, &by_uuid)
    }

    fn aligned(local: &Table, by_uuid: &BTreeMap<Uuid, Slot>) -> Option<Self> {
        let mut slots = vec![0; usize::from(local.keys().next_back().copied().unwrap_or(0)) + 1];
        for (&slot, name) in local {
            slots[slot as usize] = *by_uuid.get(name)?;
        }
        Some(Self(slots, std::cell::Cell::new(0)))
    }

    fn key(&self, data: &mut &[u8], code: u8) -> Option<Key> {
        let (key, missing) = self.stamp(data, code)?;
        missing.is_none().then_some(key)
    }

    // An older tablet could drop the author of a stroke or image timestamp.
    // Keep the original slot, never applying this exception to a real link.
    fn stamp(&self, data: &mut &[u8], code: u8) -> Option<(Key, Option<Slot>)> {
        if code != 0 {
            tag(data, code)?;
        }
        self.resolve(read_id(data)?)
    }

    fn resolve(&self, (slot, clock): Key) -> Option<(Key, Option<Slot>)> {
        let mapped = self.0.get(usize::from(slot)).copied().unwrap_or_default();
        let missing = (slot != 0 && mapped == 0).then_some(slot);
        require(clock < LIMIT)?;
        self.1.set(self.1.get().max(clock));
        Some(((missing.unwrap_or(mapped), clock), missing))
    }
}

#[derive(Default)]
struct Writer {
    data: Vec<u8>,
    used: IndexSet<Slot>,
    // Only for comparing layout across pages with different author tables.
    relative_slots: bool,
}

impl Writer {
    fn var(&mut self, n: u64) {
        write_var(&mut self.data, n);
    }
    fn key(&mut self, code: u8, (mut author, clock): Key) {
        if code != 0 {
            self.data.push(code)
        }
        if author != 0 && (self.relative_slots || self.used.last() != Some(&author)) {
            let (i, _) = self.used.insert_full(author);
            if self.relative_slots {
                // There are at most Slot::MAX non-system authors.
                author = (i + 1) as Slot;
            }
        }
        self.var(u64::from(author));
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
pub fn empty_page(page: &str) -> Option<Vec<u8>> {
    let mut id = [0; 16];
    hex::decode_to_slice(page.replace('-', ""), &mut id).ok()?;
    new_page(&[uuid(id)], None)
}

fn new_page(names: &[Uuid], migration: Option<(Header, &[u8])>) -> Option<Vec<u8>> {
    let mut fields = crate::codec::Fields::default();
    fields.blank(names, migration);
    let mut encoded = crate::codec::Fields::default();
    crate::codec::encode_page(&fields, &mut encoded).ok()?;
    Some(encoded.bytes)
}

#[cfg(test)]
fn blank(names: &[Uuid]) -> Writer {
    Writer {
        data: new_page(names, None).unwrap(),
        used: IndexSet::from([1]), // migration ID
        ..Writer::default()
    }
}

// The desktop reader can drop ink or reject the page if a new author
// table precedes the original one. Extend the first table in place.
fn add_authors(page: &mut Vec<u8>, extra: Vec<(Slot, Uuid)>) -> Option<()> {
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
                &raw[4..8 + usize::from(raw[4])],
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
            w.data.extend(slot.to_le_bytes());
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
        require(id != END && clock_end(id.1, deleted.into()) <= LIMIT)?;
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

// Native PDF highlights carry their original text span, UTF-8 text and
// rectangles. On save, 3.29 fills omitted offsets with -1 and an omitted
// field 10 with opaque black. Keep omission for byte-sensitive older proofs.
#[derive(Clone, Copy, PartialEq)]
struct Glyph<'a> {
    start: Option<u32>,
    length: Option<u32>,
    body: &'a [u8],
    argb: Option<u32>,
}

impl<'a> Glyph<'a> {
    fn read(data: &mut &'a [u8]) -> Option<Self> {
        tag(data, 1)?;
        let mut optional = |code| {
            if data.first() == Some(&code) {
                tag(data, code)?;
                Some(Some(number(data)?))
            } else {
                Some(None)
            }
        };
        let start = optional(0x24)?;
        let length = optional(0x34)?;
        let before = *data;
        tag(data, 0x44)?;
        number(data)?;
        let mut text = sub(data, 0x5c)?;
        string(&mut text)?;
        let mut rects = sub(data, 0x6c)?;
        let count = usize::try_from(var(&mut rects)?).ok()?;
        require(
            text.is_empty()
                && rects.len() == count.checked_mul(32)?
                && rects
                    .chunks_exact(8)
                    .all(|v| f64::from_le_bytes(v.try_into().unwrap()).is_finite()),
        )?;
        let body = &before[..before.len() - data.len()];
        let argb = if data.starts_with(&[0xa4, 1]) {
            require(var(data)? == 0xa4)?;
            Some(number(data)?)
        } else {
            None
        };
        Some(Self {
            start,
            length,
            body,
            argb,
        })
    }

    fn canonicalize(&mut self) {
        self.start.get_or_insert(u32::MAX);
        self.length.get_or_insert(u32::MAX);
        self.argb.get_or_insert(0xff00_0000);
    }

    fn write(self, w: &mut Writer) {
        w.sub(0x6c, |w| {
            w.data.push(1);
            for (code, value) in [(0x24, self.start), (0x34, self.length)] {
                if let Some(v) = value {
                    w.data.push(code);
                    w.data.extend(v.to_le_bytes());
                }
            }
            w.data.extend(self.body);
            if let Some(v) = self.argb {
                w.var(0xa4);
                w.data.extend(v.to_le_bytes());
            }
        });
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Value<'a> {
    Empty,
    Group(Key),
    Line(Pen<'a>, Key, Option<Key>),
    Image(Placement<'a>),
    Glyph(Glyph<'a>),
    Opaque(&'a [u8], Option<Uuid>),
}

#[derive(Clone, Copy, PartialEq)]
struct Item<'a> {
    header: Header,
    parent: Key,
    links: Links,
    value: Value<'a>,
}

#[cfg(test)]
thread_local! {
    pub(crate) static PEN_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

impl<'a> Item<'a> {
    fn read(header: Header, mut b: &'a [u8], s: &Slots) -> Option<(Self, Option<Slot>)> {
        #[cfg(test)]
        if header[3] == 5 {
            PEN_READS.set(PEN_READS.get() + 1);
        }
        let mut unbound = None;
        let parent = s.key(&mut b, 0x1f)?;
        let links = Links::read(&mut b, s)?;
        let kind = header[3];
        let value = if b.is_empty() && matches!(kind, 3..=6 | 8 | 15) {
            require(links.deleted > 0)?;
            if kind == 6 {
                Value::Opaque(b, None)
            } else {
                Value::Empty
            }
        } else if matches!(kind, 3..=5 | 15) && !b.is_empty() {
            require(links.deleted == 0)?;
            let raw = b;
            let mut val = sub(&mut b, 0x6c)?;
            let value = if kind == 3 {
                Value::Glyph(Glyph::read(&mut val)?)
            } else if kind == 4 {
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
                    let key = s.key(&mut val, 0x7f)?;
                    (key != END).then_some(key)
                } else {
                    None
                };
                let attribute = if val.starts_with(&[0x84, 1]) {
                    require(var(&mut val)? == 0x84)?;
                    Some(number(&mut val)?)
                } else {
                    None
                };
                Value::Line((pen, attribute), time, moved)
            };
            if val.is_empty() && b.is_empty() {
                value
            } else {
                // Unknown value fields may cite additional IDs. Preserve
                // the entire value in its original author context.
                require(unbound.is_none())?;
                let asset = if let Value::Image(p) = value {
                    Some(p.asset())
                } else {
                    None
                };
                Value::Opaque(raw, asset)
            }
        } else {
            // SceneTextItem and SceneTombstoneItem share the scene ID
            // envelope. Their value, including its discriminator, is opaque.
            require(matches!(kind, 6 | 8) && !b.is_empty())?;
            if b.first() == Some(&0x6c) {
                require(!sub(&mut &*b, 0x6c)?.is_empty())?;
            }
            Value::Opaque(b, None)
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
                Value::Glyph(glyph) => glyph.write(w),
                Value::Opaque(raw, _) => w.data.extend(raw),
            }
        });
    }
    fn end(&self) -> u64 {
        clock_end(self.links.id.1, self.links.deleted.into())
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

pub type Portable = (Uuid, u64);
// A native Undo may remove an entire author slot. Include tombstones
// and erased ranges when checking whether an alias was used before.
#[cfg(unix)]
fn unused_aliases(ink: &[u8], aliases: &[Portable]) -> Option<()> {
    let table = authors(ink)?;
    let page = Page::view(ink, &Slots::new(&table, &table)?, &table)?;
    let spans = ranges(&page.items)?;
    let slots: BTreeMap<_, _> = table.iter().map(|(&s, &a)| (uuid(a), s)).collect();
    require(aliases.iter().all(|(name, time)| {
        slots
            .get(name)
            .is_none_or(|slot| covering(&spans, (*slot, *time)).is_none())
    }))
}

// Retire proven obsolete lines while keeping their original links for
// later strokes. The caller supplies either Undo or projection evidence.
pub(crate) fn retire_lines(ink: &mut Vec<u8>, mut obsolete: HashSet<Portable>) -> Option<()> {
    let table = authors(ink)?;
    let mut page = Page::view(ink, &Slots::new(&table, &table)?, &table)?;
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
    pub split: HashMap<Portable, Vec<Portable>>,
}

// A move must be a new line naming a single, explicitly erased predecessor.
// Align author slots and require identical origins on the tombstone. A
// partial selection, a competing successor or a changed pen stays native.
pub(crate) fn line_changes(before: &[u8], after: &[u8]) -> Option<LineChanges> {
    let names = authors(after)?;
    let old = Page::view(before, &Slots::new(&authors(before)?, &names)?, &names)?;
    let new = Page::view(after, &Slots::new(&names, &names)?, &names)?;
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
    if !changes.erased.is_empty() {
        fragments::identify(&old, &new, &names, &mut changes);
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

// A non-owning overlay (a group or an arrow endpoint) can follow a native
// placement across changes in geometry or layer. Its identity comes from
// the native original-ID field, never from near-equal points or an asset
// being used twice. This is deliberately separate from line_changes, which
// proves translations for shapes owning the actual stroke geometry.
type PlacementFamily = (Key, Option<Uuid>);

fn placements(page: &mut Page) -> Option<Vec<(Key, PlacementFamily)>> {
    scene::projection_ranges(page)?;
    let members = page.items.iter().filter_map(|(&id, item)| {
        let family = match item.value {
            Value::Line(_, _, origin) => (origin.unwrap_or(id), None),
            Value::Image(p) => (p.origin().unwrap_or(id), Some(p.asset())),
            _ => return None,
        };
        Some((id, family, item.parent))
    });
    let attached = page.attached(members.clone().map(|(_, _, parent)| parent))?;
    Some(
        members
            .filter_map(|(id, family, parent)| attached[&parent].then_some((id, family)))
            .collect(),
    )
}

/// The surviving stroke's declared first placement. This is evidence of
/// identity only. A translation also needs the prior geometry.
pub(crate) fn live_line_origins(ink: &[u8]) -> Option<HashMap<Portable, Portable>> {
    let table = authors(ink)?;
    let mut page = Page::view(ink, &Slots::new(&table, &table)?, &table)?;
    let mut result = HashMap::new();
    for ((slot, clock), ((first, start), asset)) in placements(&mut page)? {
        if asset.is_none() && slot != 0 && first != 0 && (slot, clock) != (first, start) {
            result.insert((uuid(table[&slot]), clock), (uuid(table[&first]), start));
        }
    }
    Some(result)
}

pub(crate) fn live_placements(ink: &[u8]) -> Option<HashSet<Portable>> {
    let mut table = authors(ink)?;
    let mut page = Page::view(ink, &Slots::new(&table, &table)?, &table)?;
    table.insert(0, [0; 16]);
    Some(
        placements(&mut page)?
            .into_iter()
            .map(|((slot, clock), _)| (uuid(table[&slot]), clock))
            .collect(),
    )
}

// A missing placement may still be in transit. Only an actual native
// tombstone (including one that covers an implicit clock) retires a claim.
// Query each requested ID, never enumerate a potentially enormous range.
pub(crate) fn retired(ink: &[u8], ids: &HashSet<Portable>) -> Option<HashSet<Portable>> {
    let mut gone = HashSet::new();
    visit_retired(ink, ids, false, |id, _, _| {
        gone.insert(id);
    })?;
    Some(gone)
}

// A v2 writer could reuse a contiguous suffix of a compact erase for a
// new glyph. Inspect the authenticated records before alias rewriting.
// A repeated old pen or a later erase of a real pen is not this case.
pub(crate) fn covered_glyph(
    before: &[u8],
    after: &[u8],
    pens: &BTreeSet<Portable>,
    suffix: &[Portable],
    signed: &[u8],
    aliases: &BTreeMap<Portable, Portable>,
) -> Option<Portable> {
    let &(author, first) = pens.first()?;
    let start = first.checked_sub(1)?;
    require(pens.len() > 1)?;
    let inspect = |bytes: &[u8], inserted: bool| {
        let mut names = authors(bytes)?;
        let page = Page::read(bytes, &Slots::new(&names, &names)?)?;
        let (&slot, _) = names.iter().find(|(_, id)| uuid(**id) == author)?;
        let erase = page.items.get(&(slot, start))?;
        require(
            erase.header[3] == 5
                && erase.value == Value::Empty
                && erase.end() == first + pens.len() as u64,
        )?;
        let mut prior = page.items.get_index_of(&(slot, start))?;
        for (i, &(writer, clock)) in pens.iter().chain(suffix).enumerate() {
            require(writer == author && clock == first + i as u64)?;
            let at = page.items.get_index_of(&(slot, clock));
            require(at.is_some() == inserted)?;
            if let Some(at) = at {
                require(at > prior)?;
                let pen = &page.items[&(slot, clock)];
                require(
                    pen.header[3] == 5
                        && pen.parent == erase.parent
                        && pen.links.left == (slot, clock - 1)
                        && pen.links.right == END
                        && matches!(pen.value,Value::Line(_,time,None) if time==(slot,clock)),
                )?;
                prior = at;
            }
        }
        names.insert(0, [0; 16]);
        let portable = |(slot, clock)| Some((uuid(*names.get(&slot)?), clock));
        Some((
            portable(erase.parent)?,
            erase.header,
            portable(erase.links.left)?,
            portable(erase.links.right)?,
        ))
    };
    let tombstone = inspect(before, false)?;
    require(inspect(after, true)? == tombstone)?;
    let ids = pens.iter().chain(suffix).copied().collect();
    let selected = live_lines(signed)?;
    for (raw, inserted) in [(before, false), (after, true)] {
        let cp = changes::identity_apply(&[changes::native_changes(None, raw)?])?;
        let gone = erased_pen_layers(cp.page(), &ids)?;
        let lines = live_lines(cp.page())?;
        require(
            pens.iter()
                .all(|id| gone.get(id) == Some(&tombstone.0) && !lines.contains_key(id)),
        )?;
        require(suffix.iter().all(|id| {
            !gone.contains_key(id)
                && if inserted {
                    lines.get(id).is_some_and(|line| {
                        line.1 == tombstone.0
                            && selected.get(aliases.get(id).unwrap_or(id)) == Some(line)
                    })
                } else {
                    !lines.contains_key(id)
                }
        }))?;
        require(
            !live_line_origins(cp.page())?
                .values()
                .any(|id| ids.contains(id)),
        )?;
    }
    Some(tombstone.0)
}

// The restored identity can be the sole retained tombstone. Prove the
// direct ID is actually vacant, including disconnected native records.
pub(crate) fn vacant_covered_pens(
    ink: &[u8],
    missing: &BTreeMap<Portable, Portable>,
    aliases: &BTreeMap<Portable, Portable>,
) -> Option<()> {
    let names = authors(ink)?;
    let page = Page::read(ink, &Slots::new(&names, &names)?)?;
    require(!page.opaque_bytes() && page.unbound.is_empty())?;
    page.source_placements()?;
    let spans = ranges(&page.items)?;
    let slots = names
        .iter()
        .map(|(&s, &u)| (uuid(u), s))
        .collect::<BTreeMap<_, _>>();
    let mut keys = Ranges::new();
    let mut targets = BTreeSet::new();
    for (&from, &to) in missing {
        require(
            aliases.get(&from) == Some(&to) && !aliases.contains_key(&to) && targets.insert(to),
        )?;
        if let Some(&slot) = slots.get(&from.0) {
            let id = (slot, from.1);
            require(covering(&spans, id).is_none())?;
            keys.insert(id, id.1 + 1);
        }
        let id = (*slots.get(&to.0)?, to.1);
        let item = page.items.get(&id)?;
        require(
            covering(&spans, id) == Some(id)
                && item.header[3] == 5
                && item.links.deleted == 1
                && item.value == Value::Empty,
        )?;
        keys.insert(id, id.1 + 1);
    }
    require(
        !aliases
            .iter()
            .any(|(a, b)| !missing.contains_key(a) && targets.contains(b)),
    )?;
    // Range occupancy misses text references and undeclared tree parents.
    if let Some(text) = &page.text {
        require(text.excludes(&keys.keys().copied().collect()))?;
    }
    for tree in page.trees.values() {
        require(!keys.contains_key(&tree.node) && !keys.contains_key(&tree.parent))?;
    }
    for node in page.layers.values().chain(page.info.iter()) {
        require(
            node.fields
                .values()
                .all(|r| !matches!(r.value, Field::Ref(id) if keys.contains_key(&id))),
        )?;
    }
    for item in page.items.values() {
        let origin = match item.value {
            Value::Group(node) => Some(node),
            Value::Line(_, _, origin) => origin,
            Value::Image(image) => image.origin(),
            _ => None,
        };
        require(
            !keys.contains_key(&item.parent) && !origin.is_some_and(|id| keys.contains_key(&id)),
        )?;
    }
    // Layer, tree and text identifiers also occupy clocks.
    page.distinct(keys)
}

// A historical browser label can only have owned a pen on its own layer.
// An erased image placement is still retired, but cannot prove this claim.
pub(crate) fn erased_pen_layers(
    ink: &[u8],
    ids: &HashSet<Portable>,
) -> Option<HashMap<Portable, Portable>> {
    let mut layers = HashMap::new();
    visit_retired(ink, ids, true, |id, item, table| {
        if id.0 == [0; 16] || !matches!(item.header[3], 5 | 8) {
            return;
        }
        let (slot, clock) = item.parent;
        if slot == 0 {
            layers.insert(id, ([0; 16], clock));
        } else if let Some(&name) = table.get(&slot) {
            layers.insert(id, (uuid(name), clock));
        }
    })?;
    Some(layers)
}

fn visit_retired(
    ink: &[u8],
    ids: &HashSet<Portable>,
    pens_only: bool,
    mut visit: impl FnMut(Portable, &Item<'_>, &Table),
) -> Option<()> {
    let table = authors(ink)?;
    let page = Page::view(ink, &Slots::new(&table, &table)?, &table)?;
    let mut slots = table
        .iter()
        .map(|(&s, &name)| (uuid(name), s))
        .collect::<BTreeMap<_, _>>();
    slots.insert([0; 16], 0);
    if pens_only {
        // The range index below collapses older tombstones nested inside
        // a compact erase. No requested pen can overlap a different kind.
        let targets = ids
            .iter()
            .filter_map(|(id, clock)| Some((*slots.get(id)?, *clock)))
            .collect::<BTreeSet<_>>();
        for (&id, item) in &page.items {
            if item.value == Value::Empty && !matches!(item.header[3], 5 | 8) {
                require(targets.range(id..(id.0, item.end())).next().is_none())?;
            }
        }
    }
    let spans = if let Some(spans) = ranges(&page.items) {
        spans
    } else {
        scene::projection_ranges(&mut page.clone())?;
        let tombstones = page
            .items
            .iter()
            .filter(|(_, item)| item.value == Value::Empty)
            .map(|(&key, &item)| (key, item))
            .collect();
        ranges(&tombstones)?
    };
    for &(name, clock) in ids {
        let Some(&slot) = slots.get(&name) else {
            continue;
        };
        let target = (slot, clock);
        if page.layers.contains_key(&target)
            || page
                .items
                .get(&target)
                .is_some_and(|i| matches!(i.value, Value::Group(_)))
        {
            continue;
        }
        if let Some(key) = covering(&spans, target) {
            let item = &page.items[&key];
            if item.value == Value::Empty && matches!(item.header[3], 5 | 8 | 15) {
                visit((name, clock), item, &table);
            }
        }
    }
    Some(())
}

pub(crate) fn placement_changes(
    before: &[u8],
    after: &[u8],
) -> Option<HashMap<Portable, Portable>> {
    fn unique(page: &mut Page) -> Option<BTreeMap<PlacementFamily, Option<Key>>> {
        let mut single = BTreeMap::new();
        for (id, family) in placements(page)? {
            single
                .entry(family)
                .and_modify(|key| *key = None)
                .or_insert(Some(id));
        }
        Some(single)
    }
    let mut names = authors(after)?;
    let previous = authors(before)?;
    let new_slots = Slots::new(&names, &names)?;
    extend_authors(&mut names, &previous)?;
    let mut old = Page::view(before, &Slots::new(&previous, &names)?, &names)?;
    let mut new = Page::view(after, &new_slots, &names)?;
    names.insert(0, [0; 16]);
    let portable = |(slot, clock): Key| (uuid(names[&slot]), clock);
    let current = unique(&mut new)?;
    let erases = ranges(&new.items)?;
    let prior = unique(&mut old)?;
    let occupied = ranges(&old.items)?;
    let mut moved = HashMap::new();
    for (family, from) in prior {
        let (Some(from), Some(&Some(to))) = (from, current.get(&family)) else {
            continue;
        };
        if from == to || to == family.0 || covering(&occupied, to).is_some() {
            continue;
        }
        let Some(id) = covering(&erases, from) else {
            continue;
        };
        let erase = &new.items[&id];
        if erase.links.deleted > 0 && erase.parent == old.items[&from].parent {
            moved.insert(portable(from), portable(to));
        }
    }
    Some(moved)
}

type Projection<'a> = (Pen<'a>, Portable, Option<[u8; 32]>);

// Compare the actual display sequences. Native replay can preserve all
// identities and samples while resolving a concurrent insertion behind a
// surviving opaque photo. Author slots and physical frame order are local.
#[cfg(any(test, target_arch = "wasm32"))]
pub(super) struct DesktopOrder(IndexMap<Portable, Portable>);

#[cfg(any(test, target_arch = "wasm32"))]
impl DesktopOrder {
    pub(super) fn read(ink: &[u8]) -> Option<Self> {
        let mut names = authors(ink)?;
        let mut page = Page::view(ink, &Slots::new(&names, &names)?, &names)?;
        scene::projection_ranges(&mut page)?;
        names.insert(0, [0; 16]);
        let portable = |(slot, clock): Key| (names[&slot], clock);
        let mut order = IndexMap::new();
        for key in page.display_order(&names)? {
            let item = &page.items[&key];
            if item.links.deleted == 0 && item.value != Value::Empty {
                order.insert(portable(key), portable(item.parent));
            }
        }
        Some(Self(order))
    }

    pub(super) fn preserves(&self, before: &Self) -> Option<()> {
        // Each parent has its own list, including group memberships.
        // A tombstoned placement has no surviving position to compare.
        let mut last = HashMap::new();
        for (id, parent) in &before.0 {
            if let Some((index, _, current)) = self.0.get_full(id) {
                require(
                    current == parent && last.insert(parent, index).is_none_or(|old| old < index),
                )?;
            }
        }
        Some(())
    }
}

#[cfg(test)]
thread_local! {
    pub(crate) static LINE_PROJECTIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[test]
fn overlay_validation_builds_one_projection_per_distinct_page() {
    let ink = include_bytes!("../../../../fixtures/ferrari-bridge-real-page.rm").as_slice();
    let (author, clock) = live_lines(ink).unwrap().into_keys().min().unwrap();
    let shapes = serde_json::json!({"shapes":[{
        "shapeId":"label","kind":"text","props":{},"state":"live",
        "x":0,"y":0,"rotation":0,"renderRevision":"r","version":{"ts":1,"actor":"web"},
        "rendered":[{"partKey":"glyph:0","contentHash":"x","items":[{
            "authorUuid":uuid_string(author),"clock":clock
        }]}]
    }]})
    .to_string();
    let separate = ink.to_vec();
    for (other, expected) in [(separate.as_slice(), 2), (ink, 1)] {
        LINE_PROJECTIONS.set(0);
        let after = crate::overlay::reconcile_overlay(ink, other, shapes.as_bytes()).unwrap();
        assert_eq!(after, shapes.as_bytes());
        assert_eq!(LINE_PROJECTIONS.get(), expected);
    }
}

#[test]
fn edit_view_agrees_with_full_ownership_and_placement_queries() {
    let mut w = Writer {
        data: tests::photo(),
        ..Default::default()
    };
    // Deliberately scramble clocks, repeat one across authors, and include
    // both a non-owning system pen and a tombstone in the same layer.
    for id in [(2, 19), (0, 17), (1, 19), (2, 16), (2, 18)] {
        tests::stroke(&mut w, id, END, 0, id == (2, 18));
    }
    let mut page = tests::read(&w.data);
    let table = authors(&w.data).unwrap();
    let Value::Line((_, attr), ..) = &mut page.items.get_mut(&(1, 19)).unwrap().value else {
        unreachable!()
    };
    *attr = Some(123);
    let mixed = page.write(&table, &table, 0).unwrap();
    let mako = include_bytes!("../../../../fixtures/mako-p1.rm");
    for bytes in [mixed.as_slice(), mako.as_slice()] {
        let owned = edit_lines(bytes).unwrap();
        let placed = live_placements(bytes).unwrap();
        let view = EditView::read(bytes, true).unwrap();
        assert_eq!(view.lines.values().map(Vec::len).sum::<usize>(), owned.len());
        for (&id, &line) in &owned {
            assert_eq!(view.line(&id), Some(line));
        }
        assert_eq!(owned.len() + view.other.len(), placed.len());
        assert!(placed.iter().all(|id| view.placed(id)));
    }
    let view = EditView::read(&mixed, true).unwrap();
    for id in [([0; 16], 17), ([2; 16], 15)] {
        assert!(view.placed(&id) && view.line(&id).is_none());
    }
    assert!(!view.placed(&([2; 16], 18)));
}

#[test]
fn edit_view_checks_unclaimed_parents_only_where_the_full_reader_does() {
    let mut w = Writer {
        data: tests::photo(),
        ..Default::default()
    };
    tests::stroke(&mut w, (1, 19), END, 0, false);
    let table = authors(&w.data).unwrap();
    let mut page = tests::read(&w.data);
    page.order.retain(|r| *r != Record::Layer((0, 11)));
    for root in [false, true] {
        if root {
            page.items.get_mut(&(1, 19)).unwrap().parent = ROOT;
        }
        let bytes = page.write(&table, &table, 0).unwrap();
        assert_eq!(edit_lines(&bytes).is_some(), root);
        assert_eq!(EditView::read(&bytes, false).is_some(), root);
        assert!(live_placements(&bytes).is_none());
        assert!(EditView::read(&bytes, true).is_none());
    }
}

/// Compare native ownership by pen data and parent identity, independent of
/// author slots. Hidden layers still own their ink, erased links do not.
pub(crate) fn live_lines(ink: &[u8]) -> Option<HashMap<Portable, Projection<'_>>> {
    #[cfg(test)]
    LINE_PROJECTIONS.set(LINE_PROJECTIONS.get() + 1);
    binding_lines(ink, false)
}

// Keep the full map as a reference for the edit and replay tests.
#[cfg(test)]
pub(crate) fn edit_lines(ink: &[u8]) -> Option<HashMap<Portable, Projection<'_>>> {
    LINE_PROJECTIONS.set(LINE_PROJECTIONS.get() + 1);
    project_lines(ink, false, true)
}

// A line can own rendered ink and also be a loose placement. Keep one
// compact entry per attached pen, including successors a move may discover
// later. An image or system pen can only be a placement. Drop the decoded
// scene, including all its tombstones, before reading the other page.
#[derive(Default)]
pub(crate) struct EditView<'a> {
    lines: BTreeMap<Uuid, Vec<(u64, Pen<'a>, Portable)>>,
    anchors: HashMap<Portable, [u8; 32]>,
    other: HashSet<Portable>,
}

impl<'a> EditView<'a> {
    pub(crate) fn read(ink: &'a [u8], placements: bool) -> Option<Self> {
        #[cfg(test)]
        LINE_PROJECTIONS.set(LINE_PROJECTIONS.get() + 1);
        let (page, table, mut anchors) = projection(ink, false, true)?;
        let portable = |(slot, clock): Key| (uuid(table[&slot]), clock);
        let mut view = Self::default();
        let members = page.items.iter().filter_map(|(&id, item)| {
            let line = match item.value {
                Value::Line(pen, ..) if id.0 != 0 => Some(pen),
                Value::Line(..) | Value::Image(_) if placements => None,
                _ => return None,
            };
            Some((id, line, item.parent))
        });
        // Validate every relevant parent chain, even for unclaimed items.
        let attached = page.attached(members.clone().map(|(_, _, parent)| parent))?;
        for (id, line, parent) in members {
            if !attached[&parent] {
                continue;
            }
            let (author, clock) = portable(id);
            if let Some(pen) = line {
                let layer = portable(parent);
                if let Some(anchor) = anchors.remove(&parent) {
                    view.anchors.insert(layer, anchor);
                }
                view.lines.entry(author).or_default().push((clock, pen, layer));
            } else {
                view.other.insert((author, clock));
            }
        }
        for lines in view.lines.values_mut() {
            lines.sort_unstable_by_key(|line| line.0);
        }
        Some(view)
    }

    pub(crate) fn line(&self, &(author, clock): &Portable) -> Option<Projection<'a>> {
        let lines = self.lines.get(&author)?;
        let index = lines.binary_search_by_key(&clock, |line| line.0).ok()?;
        let (_, pen, parent) = lines[index];
        Some((pen, parent, self.anchors.get(&parent).copied()))
    }

    pub(crate) fn placed(&self, id: &Portable) -> bool {
        self.line(id).is_some() || self.other.contains(id)
    }
}

// Only a selected, intact retained observation can prove overlay ownership
// across retired pen erases. Never use this fallback for movement, archive
// recovery, or a general identity proof. Raw erasures cannot supply a pen.
pub(crate) fn binding_lines(
    ink: &[u8],
    original: bool,
) -> Option<HashMap<Portable, Projection<'_>>> {
    project_lines(ink, original, false)
}

fn project_lines(
    ink: &[u8],
    original: bool,
    portable_layout: bool,
) -> Option<HashMap<Portable, Projection<'_>>> {
    let (page, table, anchors) = projection(ink, original, portable_layout)?;
    let portable = |(slot, clock): Key| (uuid(table[&slot]), clock);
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

// Only a new edit can compare the original file to a renumbered replay.
// Historical imports and recovery must reproduce their original decisions.
fn projection(
    ink: &[u8],
    original: bool,
    portable_layout: bool,
) -> Option<(Page<'_>, Table, HashMap<Key, [u8; 32]>)> {
    let mut table = authors(ink)?;
    let mut page = Page::view(ink, &Slots::new(&table, &table)?, &table).or_else(|| {
        require(original)?;
        let page = retained::read(ink)?;
        require(
            page.order
                .iter()
                .any(|r| matches!(r, Record::Raw(row) if row[7] == 5)),
        )?;
        Some(page)
    })?;
    scene::projection_ranges(&mut page)?;
    table.insert(0, [0; 16]);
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
            // Slot numbers are local to the native file. Replaying a signed
            // change can renumber every author without changing the text.
            // Encode slots in encounter order, then include the corresponding
            // author identities in the same order below.
            let portable_layout =
                portable_layout && page.text.as_ref().is_some_and(|t| !t.has_extra());
            let mut w = Writer {
                relative_slots: portable_layout,
                ..Writer::default()
            };
            if let Some(t) = &mut page.text {
                if portable_layout {
                    t.write_layout(&table, &mut w);
                } else {
                    t.write(&mut w);
                }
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
    Some((page, table, anchors))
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
            // Only the two system text anchors may use reserved clocks.
            let mut probe = *b;
            tag(&mut probe, kind)?;
            if var(&mut probe)? == 0 {
                let clock = var(&mut probe)?;
                if clock >= LIMIT {
                    *b = probe;
                    return Some(Self {
                        stamp,
                        value: Field::Ref((0, clock)),
                    });
                }
            }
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
        Some(changes::prefer(self.stamp, current.stamp, table))
    }
}

#[derive(Clone, PartialEq)]
struct Node<'a> {
    header: Header,
    fields: BTreeMap<u8, Register<'a>>,
    extra: &'a [u8],
}

impl<'a> Node<'a> {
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
            // Camera, sheet size and orientation. Only fields 6, 8 and 9
            // are stamped. They can carry a nonzero, remappable author.
            for (code, size) in [(0x5c, 8), (0x6c, 32), (0x7c, 16), (0x8c, 16), (0x9c, 1)] {
                if b.first() != Some(&code) {
                    continue;
                }
                require(var(&mut b)? == u64::from(code))?;
                let mut body = field(&mut b)?;
                let register = if matches!(code, 0x5c | 0x7c) {
                    Register {
                        stamp: END,
                        value: Field::Raw(body),
                    }
                } else {
                    let reg = Register::read(&mut body, s, 0x2c)?;
                    require(body.is_empty())?;
                    reg
                };
                let Field::Raw(raw) = register.value else {
                    return None;
                };
                let data = if matches!(code, 0x5c | 0x7c) {
                    raw
                } else {
                    &raw[5..]
                };
                if code == 0x9c {
                    let mut orientation = data;
                    u32::try_from(var(&mut orientation)?).ok()?;
                    require(orientation.is_empty())?;
                } else {
                    require(
                        data.len() == size
                            && (size <= 8
                                || data.chunks_exact(8).all(|v| {
                                    f64::from_le_bytes(v.try_into().unwrap()).is_finite()
                                })),
                    )?;
                }
                fields.insert(code, register);
            }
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
    // xochitl 3.29 writes the same sheet dimensions three times. Field 8
    // carries the stamp, 7 carries its two doubles and 5 carries the rounded
    // integers for older readers. Only a proven matching fallback may
    // follow that stamp across a resize. Never invent a size or a stamp.
    fn bind_size(&mut self) -> Option<()> {
        let (stamp, dimensions) = if let Some(reg) = self.fields.get(&0x8c) {
            let Field::Raw(raw) = reg.value else {
                return None;
            };
            (reg.stamp, raw.get(5..)?)
        } else if let Some(reg) = self.fields.get(&0x7c) {
            let Field::Raw(raw) = reg.value else {
                return None;
            };
            (END, raw)
        } else {
            return Some(());
        };
        if let Some(reg) = self.fields.get_mut(&0x7c) {
            require(reg.value == Field::Raw(dimensions))?;
            reg.stamp = stamp;
        }
        if let Some(reg) = self.fields.get_mut(&0x5c) {
            let Field::Raw(raw) = reg.value else {
                return None;
            };
            for (d, i) in dimensions.chunks_exact(8).zip(raw.chunks_exact(4)) {
                require(
                    f64::from_le_bytes(d.try_into().ok()?).round()
                        == f64::from(i32::from_le_bytes(i.try_into().ok()?)),
                )?;
            }
            reg.stamp = stamp;
        }
        Some(())
    }

    fn observe(&mut self, node: Self, table: &Table) -> Option<()> {
        // The native reader gives an exact stamp tie to the later physical
        // row within a file. Refuse to collapse unfamiliar per-row data.
        require(
            self.header[0] == 0
                && node.header[0] == 0
                && self.extra.is_empty()
                && node.extra.is_empty(),
        )?;
        if self.header[3] == 13 {
            // Missing optional fields can reset an older zero-clock value.
            // A different layout needs its original frames and a new reader.
            require(self.fields.keys().eq(node.fields.keys()))?;
        }
        self.header[1] = self.header[1].max(node.header[1]);
        self.header[2] = self.header[2].max(node.header[2]);
        for (code, field) in node.fields {
            if self
                .fields
                .get(&code)
                .is_none_or(|old| !changes::prefer(old.stamp, field.stamp, table))
            {
                self.fields.insert(code, field);
            }
        }
        Some(())
    }

    fn write(&self, w: &mut Writer, id: Option<Key>) {
        w.frame(&self.header, |w| {
            if let Some(id) = id {
                w.key(0x1f, id)
            }
            for (&code, reg) in &self.fields {
                w.sub(code, |w| match reg.value {
                    Field::Raw(bytes) if self.header[3] == 13 && matches!(code, 0x5c | 0x7c) => {
                        w.data.extend(bytes)
                    }
                    _ => reg.write(w),
                });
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

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
enum Record<'a> {
    Raw(&'a [u8]),
    Unknown(&'a [u8]),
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
    extensions: BTreeMap<Record<'a>, &'a [u8]>,
    opaque: Vec<Opaque<'a>>,
    format: Option<(Header, bool, &'a [u8])>,
    trees: IndexMap<Key, Tree>,
    layers: IndexMap<Key, Node<'a>>,
    info: Option<Node<'a>>,
    text: Option<Text<'a>>,
    images: Vec<Registry<'a>>,
    items: Items<'a>,
    unbound: BTreeMap<Key, Slot>,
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
        Self::parse(bytes, s, None, None)
    }

    // Keep byte-sensitive historical proofs conservative on duplicate
    // records. A fresh native observation can instead integrate repeated
    // register frames in the physical order the reader saw them.
    fn view(bytes: &'a [u8], s: &Slots, table: &Table) -> Option<Self> {
        let page = Self::parse(bytes, s, Some(table), None)?;
        if page.opaque.iter().any(|o| matches!(o, Opaque::Raw(_))) {
            page.check_anchors()?;
        }
        Some(page)
    }

    fn parse(
        bytes: &'a [u8],
        s: &Slots,
        table: Option<&Table>,
        mut retained: Option<&mut retained::Frames>,
    ) -> Option<Self> {
        let mut page = Self::default();
        let mut roots = Vec::new();
        let mut remaining = MAX_RECORDS;
        let mut data = bytes.strip_prefix(HEADER)?;
        let mut leading = true;
        while !data.is_empty() {
            let start = data;
            let (kind, _, mut b) = block(&mut data)?;
            remaining = remaining.checked_sub(if kind == 2 { 4 } else { 1 })?;
            let raw = &start[..start.len() - data.len()];
            let header: Header = raw[4..8].try_into().ok()?;
            let migration = leading && kind == 0;
            leading &= prelude_frame(kind, header[1]);
            let record = match kind {
                9 if leading => Record::Raw(raw),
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
                    let node = Node::read(header, b, s)?;
                    if let Some(current) = page.layers.get_mut(&id) {
                        current.observe(node, table?)?;
                    } else {
                        page.layers.insert(id, node);
                    }
                    Record::Layer(id)
                }
                13 => {
                    let mut info = Node::read(header, b, s)?;
                    if table.is_some() {
                        info.bind_size()?;
                    }
                    if let Some(current) = &mut page.info {
                        current.observe(info, table?)?;
                    } else {
                        page.info = Some(info);
                    }
                    Record::Info
                }
                7 => {
                    let mut text = if let Some(context) = &mut retained {
                        require(roots.is_empty())?;
                        Text::retained(header, b, s, &mut remaining, &context.names)?
                    } else {
                        Text::read(header, b, s, &mut remaining)?
                    };
                    if table.is_some() {
                        text.canonicalize_width();
                    }
                    roots.push(text);
                    Record::Text
                }
                14 => {
                    page.images
                        .push(Registry::read(header, b, s, &mut remaining)?);
                    Record::Images(page.images.len() - 1)
                }
                3..=6 | 8 | 15 => {
                    let Some((mut item, missing)) = Item::read(header, b, s) else {
                        retained.as_deref_mut()?.retired(&page, header, b)?;
                        page.order.push(Record::Raw(raw));
                        continue;
                    };
                    if table.is_some() {
                        if let Value::Glyph(glyph) = &mut item.value {
                            glyph.canonicalize()
                        }
                    }
                    let id = item.links.id;
                    require(page.items.insert(id, item).is_none())?;
                    if kind == 3 {
                        page.opaque.push(Opaque::Glyph(item));
                    }
                    if kind == 6 {
                        // The 3.29 reader retains SceneTextItem as an
                        // unknown block. Reserve the SDK-visible IDs above,
                        // but keep the complete frame and original slots.
                        page.opaque.push(Opaque::Raw(raw));
                        Record::Unknown(raw)
                    } else if let Some(stamp) = missing {
                        page.unbound.insert(id, stamp);
                        if table.is_some() {
                            Record::Item(id)
                        } else {
                            Record::Raw(raw)
                        }
                    } else {
                        Record::Item(id)
                    }
                }
                0 if migration => {
                    let key = s.key(&mut b, 0x1f)?;
                    let tail = b;
                    tag(&mut b, 0x21)?;
                    require(*b.split_off_first()? <= 1)?;
                    page.opaque.push(Opaque::Migration(header, key, tail));
                    Record::Raw(raw)
                }
                _ => {
                    page.opaque.push(Opaque::Raw(raw));
                    Record::Unknown(raw)
                }
            };
            if header[0] != 0 && !matches!(record, Record::Raw(_) | Record::Unknown(_)) {
                page.extensions
                    .insert(record, &raw[8..8 + usize::from(header[0])]);
            }
            page.order.push(record);
        }
        page.text = if roots.len() > 1 {
            Some(Text::repeated(roots, table?)?)
        } else {
            roots.pop()
        };
        Some(page)
    }

    fn record_count(&self) -> usize {
        self.order.len()
            + self.layers.len() * 3
            + self.text.as_ref().map_or(0, Text::records)
            + self.images.iter().map(Registry::records).sum::<usize>()
    }

    fn write(&self, live: &Table, target: &Table, size: usize) -> Option<Vec<u8>> {
        let mut w = Writer::default();
        require(self.record_count() <= MAX_RECORDS)?;
        w.data.reserve(size);
        w.data.extend(HEADER);
        let mut emitted_text = false;
        let mut emitted_info = false;
        for &record in &self.order {
            if record == Record::Text && std::mem::replace(&mut emitted_text, true)
                || record == Record::Info && std::mem::replace(&mut emitted_info, true)
            {
                continue;
            }
            let at = w.data.len();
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
                Record::Raw(raw) | Record::Unknown(raw) => w.data.extend(raw),
            }
            require(w.data.len() <= MAX_BYTES)?;
            if !matches!(record, Record::Raw(_) | Record::Unknown(_)) {
                let extension = self.extensions.get(&record).copied().unwrap_or_default();
                require(extension.len() == usize::from(w.data[at + 4]))?;
                if !extension.is_empty() {
                    w.data.splice(at + 8..at + 8, extension.iter().copied());
                }
            }
        }
        // An unassigned legacy timestamp may not acquire an author as a
        // side effect of extending a different author's table.
        let reserved = self.unbound.values().copied().collect::<BTreeSet<_>>();
        require(reserved.iter().all(|s| !target.contains_key(s)))?;
        let extra = w
            .used
            .into_iter()
            .filter(|k| !live.contains_key(k) && !reserved.contains(k))
            .map(|k| Some((k, *target.get(&k)?)))
            .collect::<Option<Vec<_>>>()?;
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

    fn distinct(&self, spans: Ranges) -> Option<()> {
        self.check_ranges(spans, RangeUse::Identity)
    }

    fn check_ranges(&self, mut spans: Ranges, usage: RangeUse) -> Option<()> {
        let mut occupied = None;
        for &id in self.layers.keys().chain(
            self.trees
                .keys()
                .filter(|id| !self.layers.contains_key(*id)),
        ) {
            if id.0 != 0 {
                if let Some(end) = spans.insert(id, id.1 + 1) {
                    require(
                        usage == RangeUse::Recovered
                            && end == id.1 + 1
                            && occupied.replace(id).is_none(),
                    )?;
                }
            }
        }
        if usage == RangeUse::Recovered {
            self.recovered_layer(occupied?)?;
        }
        if let Some(text) = &self.text {
            // 3.29 looks up each scene list separately from root text.
            // Prove the scene is unambiguous on its own before omitting
            // live pens or complete layer IDs from the temporary index.
            // The output keeps every record.
            if usage == RangeUse::Display && !self.opaque_bytes() {
                disjoint(&spans)?;
                let live: Ranges = text
                    .spans()
                    .filter(|&(id, _)| id.0 != 0 && text.live_string(id))
                    .collect();
                let interior = |id| covering(&live, id).filter(|&start| start != id);
                let mut later = Vec::new();
                for (&id, item) in &self.items {
                    match item.value {
                        Value::Line(..) if item.header[3] == 5 && interior(id).is_some() => {
                            spans.remove(&id);
                        }
                        Value::Group(node)
                            if item.header[3] == 4
                                && self.layers.contains_key(&node)
                                && self.trees.contains_key(&node) =>
                        {
                            let Some(start) = interior(node) else {
                                continue;
                            };
                            if interior(id) == Some(start) {
                                spans.remove(&id);
                            } else if id.0 == node.0 && id.1 >= live[&start] {
                                // Keep the later membership in the index so
                                // its own ID must be disjoint from every run.
                                later.push(node);
                            } else {
                                continue;
                            }
                            spans.remove(&node);
                        }
                        _ => (),
                    }
                }
                if !later.is_empty() {
                    // Every edge to the root must have a unique membership
                    // and a matching tree declaration, including ancestors.
                    let attached = self.attached(later)?;
                    require(attached.values().all(|&live| live))?;
                    for item in self.items.values() {
                        if let Value::Group(node) = item.value {
                            if attached.contains_key(&node) {
                                require(self.trees.get(&node)?.parent == item.parent)?;
                            }
                        }
                    }
                }
            }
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
enum RangeUse {
    Identity,
    Display,
    Recovered,
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Origin {
    Writer,
    #[cfg(test)]
    Replica {
        scope: [u8; 32],
        raw: bool,
        bare: bool,
    },
    Mirror,
    Recheck,
    UndoWitness,
}

pub(super) fn merge(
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

fn merge_recording(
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
    assign(&mut table, names.into_iter().map(uuid), &reserved)?;
    let mut base = Page::read(base, &Slots::new(&previous, &table)?)?;
    let mut local = Page::read(incoming, &Slots::new(&local_authors, &table)?)?;
    require(live.same_unbound(&base) && live.same_unbound(&local))?;
    require(local.extensions == base.extensions || local.extensions == live.extensions)?;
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
        #[cfg(test)]
        clones::align(&mut base, &mut local, &live, &mut table, origin, recorded)?;
        origin
    };
    let result = scene::merge(base, local, live, &table, origin, verified, shared)?;
    result.write(&head, &table, size)
}

#[cfg(test)]
mod tests;
