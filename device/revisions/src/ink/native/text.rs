//! A run owns one clock per UTF-16 unit, deletion or formatting command.
//! Compare at character granularity, but keep intact native runs on disk.
use super::*;
use std::borrow::Cow;
mod order;
mod repeated;
pub(super) use order::TextOrder;

/// Only check new output. The bytes of an original observation stay intact
/// even when the reader would later partition a long run at an insertion.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn tablet_text_compatible(page: &[u8]) -> bool {
    let Some(mut data) = page.strip_prefix(HEADER) else {
        return false;
    };
    let mut size = 0;
    while !data.is_empty() {
        let Some(frame) = crate::codec::read_frame(&mut data) else {
            return false;
        };
        if frame.header[3] == 7 {
            size += frame.payload.len();
        }
    }
    size <= crate::codec::TEXT_BUFFER
        || projected_literals(page).unwrap_or_else(|| crate::codec::tablet_text_compatible(page))
}

fn projected_literals(page: &[u8]) -> Option<bool> {
    use crate::codec::continued_bytes;
    let mut table = authors(page)?;
    table.insert(0, [0; 16]);
    let slots = Slots::new(&table, &table)?;
    let mut remaining = MAX_RECORDS;
    let mut data = page.strip_prefix(HEADER)?;
    let mut roots = Vec::new();
    while !data.is_empty() {
        let frame = crate::codec::read_frame(&mut data)?;
        if frame.header[3] != 7 {
            continue;
        }
        remaining = remaining.checked_sub(1)?;
        let mut text = Text::read(frame.header, frame.payload, &slots, &mut remaining)?;
        for run in text.runs.0.values() {
            // A format field can hide a literal from the editable view.
            // The tablet still decodes its bytes before reading the format.
            if run.encoding == Encoding::Opaque && run.wire.len() > crate::codec::TEXT_BUFFER {
                let mut wire = run.wire;
                let mut raw = sub(&mut wire, 0x6c)?;
                if !crate::codec::safe_literal(string(&mut raw)?.as_bytes()) {
                    return Some(false);
                }
            }
            // Run::read consumes one optional UTF-8 signature. Check both
            // the raw decoder positions and the next save without it.
            if continued_bytes(0, run.value).is_none()
                || (run.encoding != Encoding::Plain && continued_bytes(3, run.value).is_none())
            {
                return Some(false);
            }
        }
        text.canonicalize_width();
        roots.push(text);
    }
    let runs = if roots.len() > 1 {
        Text::repeated(roots, &table)?.runs
    } else {
        let text = roots.pop()?;
        // An inverted first list is already a snapshot. The reader
        // copies its runs without splitting or concatenating them.
        if text.runs.stored(&table) {
            return Some(true);
        }
        TextOrder::default().arrange(text.runs, &table, None)?
    };
    let mut prior = BTreeMap::new();
    for run in runs.0.values() {
        let Links {
            id, left, right, ..
        } = run.links;
        // The reader looks up the full left ID even across another
        // writer's siblings. A split instead gives its suffix a fresh start.
        if left.0 == right.0 && left.1 < right.1 {
            prior.remove(&left.0);
        }
        if run.value.is_empty() {
            prior.remove(&id.0);
            continue;
        }
        let prefix = match prior.get(&id.0) {
            Some(&(tail, end, n)) if left == tail && right == end && id == (left.0, left.1 + 1) => {
                n
            }
            _ => 0,
        };
        let Some(used) = continued_bytes(prefix, run.value) else {
            return Some(false);
        };
        prior.insert(id.0, ((id.0, run.end() - 1), right, used));
    }
    Some(true)
}

struct Anchors<'a> {
    layers: &'a IndexMap<Key, Node<'a>>,
    styles: &'a IndexMap<Key, Register<'a>>,
}

#[derive(Clone, Copy, PartialEq)]
struct Run<'a> {
    links: Links,
    wire: &'a [u8],
    value: &'a str,
    format: Option<u32>,
    encoding: Encoding,
    len: u64,
}

#[derive(Clone, Copy, PartialEq)]
enum Encoding {
    Plain,
    // QString::fromUtf8 consumes one initial marker. It occupies no
    // character ID and belongs to the first piece of a split string.
    Utf8Bom,
    Opaque,
}

#[derive(Clone, Copy, PartialEq)]
enum Character {
    Text(u16),
    Other(Option<u32>),
    Deleted,
}

impl<'a> Run<'a> {
    fn read(mut b: &'a [u8], s: &Slots) -> Option<Self> {
        let links = Links::read(&mut b, s)?;
        let wire = b;
        let mut value = "";
        let mut format = None;
        let mut encoding = Encoding::Plain;
        if !b.is_empty() {
            let mut raw = sub(&mut b, 0x6c)?;
            require(b.is_empty())?;
            value = string(&mut raw)?;
            if let Some(decoded) = value.strip_prefix('\u{feff}') {
                encoding = if decoded.is_empty() || decoded.starts_with('\u{feff}') {
                    Encoding::Opaque
                } else {
                    Encoding::Utf8Bom
                };
                value = decoded;
            }
            if !raw.is_empty() {
                if !value.is_empty() {
                    encoding = Encoding::Opaque;
                }
                value = "";
                tag(&mut raw, 0x24)?;
                format = Some(number(&mut raw)?);
                require(raw.is_empty())?;
            }
        }
        let len = if links.deleted > 0 {
            require(value.is_empty() && format.is_none())?;
            u64::from(links.deleted)
        } else {
            value.encode_utf16().count().max(1) as u64
        };
        require(links.id.1 + len <= LIMIT)?;
        // Plain text has one canonical encoding (strict varint, flag 1,
        // UTF-8). A slice has no wire cache. Reading that exact slice back
        // must compare equal without suppressing opaque or marked values.
        let wire = if encoding == Encoding::Plain && !value.is_empty() {
            &[][..]
        } else {
            wire
        };
        Some(Self {
            links,
            wire,
            value,
            format,
            encoding,
            len,
        })
    }
    fn end(&self) -> u64 {
        self.links.id.1 + self.len
    }
    fn chars(&self) -> impl Iterator<Item = (Links, Character)> + '_ {
        let mut chars = self.value.encode_utf16();
        let (slot, start) = self.links.id;
        (start..self.end()).map(move |clock| {
            let mut l = self.links;
            l.id = (slot, clock);
            if clock > start {
                l.left = (slot, clock - 1)
            }
            if clock + 1 < self.end() {
                l.right = (slot, clock + 1)
            }
            let value = if l.deleted > 0 {
                Character::Deleted
            } else {
                chars
                    .next()
                    .map(Character::Text)
                    .unwrap_or(Character::Other(self.format))
            };
            (l, value)
        })
    }
}

#[derive(Clone, PartialEq)]
struct Shell<'a> {
    header: Header,
    id: Key,
    before: Cow<'a, [u8]>,
    stamp: Option<Key>,
    after: Cow<'a, [u8]>,
    clean: bool,
}

impl<'a> Shell<'a> {
    fn read(header: Header, id: Key, mut b: &'a [u8], s: &Slots) -> Option<Self> {
        let bytes = b;
        let mut xy = sub(&mut b, 0x3c)?;
        for _ in 0..2 {
            require(f64::from_le_bytes(xy.split_off(..8)?.try_into().ok()?).is_finite())?
        }
        require(xy.is_empty())?;
        tag(&mut b, 0x44)?;
        require(f32::from_bits(number(&mut b)?).is_finite())?;
        let mut shell = Self {
            header,
            id,
            before: Cow::Borrowed(bytes),
            stamp: None,
            after: Cow::Borrowed(&[]),
            clean: true,
        };
        if b.first() == Some(&0x5c) {
            let mut width = sub(&mut b, 0x5c)?;
            if width.first() == Some(&0x1c) {
                let mut reg = sub(&mut width, 0x1c)?;
                if reg.first() == Some(&0x1f) {
                    let end = b.len() + width.len();
                    shell.before = Cow::Borrowed(&bytes[..bytes.len() - reg.len() - end]);
                    shell.stamp = Some(s.key(&mut reg, 0x1f)?);
                    shell.after = Cow::Borrowed(&bytes[bytes.len() - reg.len() - end..]);
                }
                if reg.first() == Some(&0x24) {
                    tag(&mut reg, 0x24)?;
                    require(f32::from_bits(number(&mut reg)?).is_finite())?;
                }
                shell.clean = reg.is_empty();
            }
            shell.clean &= width.is_empty();
        }
        shell.clean &= b.is_empty();
        if shell.clean && shell.stamp.is_some() {
            // Field 5 contains field 1. Rebuild both lengths when a
            // remapped author varint changes width.
            shell.before = Cow::Borrowed(&bytes[..shell.before.len().checked_sub(10)?]);
        }
        Some(shell)
    }
}

#[derive(Clone, Default)]
struct Runs<'a>(IndexMap<Key, Run<'a>>);

impl PartialEq for Runs<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.0.values().eq(other.0.values())
    }
}

impl Runs<'_> {
    fn sorted(&self) -> Vec<&Run<'_>> {
        let mut runs: Vec<_> = self.0.values().collect();
        runs.sort_unstable_by_key(|r| r.links.id);
        runs
    }

    fn stored(&self, table: &Table) -> bool {
        crate::codec::roots::stored(
            self.0
                .keys()
                .map(|&(slot, clock)| crate::order::Id(table[&slot], clock)),
        )
    }

    fn validate(&self, old: &Self) -> Option<()> {
        for (id, run) in &old.0 {
            if run.encoding != Encoding::Plain {
                require(self.0.get(id) == Some(run))?
            }
        }
        let sorted = self.sorted();
        let mut spans = Ranges::new();
        let mut total = 0;
        for run in &sorted {
            total += run.len;
            require(total <= 500_000)?;
            spans.insert(run.links.id, run.end());
        }
        disjoint(&spans)?;
        let mut edges = Vec::new();
        let mut refs = BTreeSet::new();
        for run in &sorted {
            let l = run.links;
            for id in [l.left, l.right] {
                if id == END {
                    continue;
                }
                if old.0.get(&l.id) != Some(run) {
                    require(covering(&spans, id).is_some())?
                }
                refs.insert(id);
            }
        }
        // Interior characters without external references form simple chains.
        // Retain only junctions in the graph, even on long deletion ranges.
        for run in &sorted {
            let l = run.links;
            let mut link = l;
            let end = (l.id.0, run.end());
            for &id in refs.range(l.id..end) {
                if id == l.id {
                    continue;
                }
                edges.push(Links { right: id, ..link });
                link = Links { id, left: END, ..l };
            }
            edges.push(link);
        }
        acyclic(edges)?;
        let mut next = sorted.iter().flat_map(|r| r.chars()).peekable();
        for (prior, value) in old.sorted().iter().flat_map(|r| r.chars()) {
            while next.peek().is_some_and(|(l, _)| l.id < prior.id) {
                next.next();
            }
            let (after, current) = next.next()?;
            require(
                prior.id == after.id
                    && (current == Character::Deleted || current == value)
                    && prior.left == after.left,
            )?;
            if prior.right != after.right {
                let adjacent = (prior.id.0, prior.id.1 + 1);
                let (continuation, _) = next.peek()?;
                require(
                    prior.right == adjacent
                        && after.right == END
                        && continuation.id == adjacent
                        && continuation.left == prior.id,
                )?;
            }
        }
        Some(())
    }

    // Native left-only splits can repeat the external right boundary
    // of the original run on every piece. A full run or reciprocal
    // link has to prove the cut. The following pieces must still chain
    // to that very boundary. Never accept an unrelated new origin.
    fn split_origins(&self, changed: &BTreeMap<Key, BTreeSet<Key>>) -> Option<()> {
        if changed.is_empty() {
            return Some(());
        }
        let mut next: Option<(Links, Key)> = None;
        for run in self.sorted().into_iter().rev() {
            let links = run.links;
            let end = (links.id.0, run.end());
            let inherited = next.and_then(|(continuation, right)| {
                (continuation.id == end && continuation.left == (end.0, end.1 - 1)).then_some(right)
            });
            if let Some(origins) = changed.get(&links.id) {
                let right = inherited?;
                require(
                    origins.contains(&end)
                        && origins.iter().all(|&r| r == END || r == end || r == right),
                )?;
            }
            let right = if links.right == end {
                inherited.unwrap_or(end)
            } else {
                links.right
            };
            next = Some((links, right));
        }
        Some(())
    }

    // A deletion cuts a native string into runs. The two editors need
    // not cut at the same clocks. Keep the wire bytes for every intact run.
    fn partition(&self, cuts: &BTreeSet<Key>, stored: bool) -> Option<Self> {
        self.align(cuts, stored)?.checked_boundaries()
    }

    // An interior U+FEFF is a real character. It can begin an aligned
    // piece temporarily during an erase, never a new live wire record.
    fn checked_boundaries(self) -> Option<Self> {
        self.0
            .values()
            .all(|run| !run.wire.is_empty() || !run.value.starts_with('\u{feff}'))
            .then_some(self)
    }

    fn align(&self, cuts: &BTreeSet<Key>, stored: bool) -> Option<Self> {
        let mut result = Self::default();
        for mut run in self.0.values().copied() {
            let start = run.links.id;
            for &id in cuts.range((start.0, start.1 + 1)..(start.0, run.end())) {
                require(run.encoding != Encoding::Opaque && run.format.is_none())?;
                let len = id.1 - run.links.id.1;
                let mut front = run;
                front.len = len;
                // Display-order snapshots use the tablet's left-only split.
                front.links.right = if stored { END } else { id };
                run.len -= len;
                run.links.id = id;
                run.links.left = (id.0, id.1 - 1);
                if front.links.deleted > 0 {
                    front.links.deleted = len.try_into().ok()?;
                    run.links.deleted -= front.links.deleted;
                } else {
                    let mut units = 0;
                    let at = run.value.char_indices().find_map(|(i, ch)| {
                        let boundary = units == len;
                        units += ch.len_utf16() as u64;
                        boundary.then_some(i)
                    })?;
                    (front.value, run.value) = run.value.split_at(at);
                    run.encoding = Encoding::Plain;
                    front.wire = &[];
                    run.wire = &[];
                }
                result.0.insert(front.links.id, front);
            }
            result.0.insert(run.links.id, run);
        }
        Some(result)
    }

    fn combine(&self, old: &Self, head: &Self, table: &Table) -> Option<Self> {
        self.validate(old)?;
        if self == head || self == old {
            return Some(head.clone());
        }
        if head == old {
            if old.stored(table) {
                require(self.stored(table))?;
                let spans: Ranges = old.0.iter().map(|(&id, r)| (id, r.end())).collect();
                let previous = old.0.values().flat_map(|r| r.chars().map(|(l, _)| l.id));
                let retained = self
                    .0
                    .values()
                    .flat_map(|r| r.chars().map(|(l, _)| l.id))
                    .filter(|id| covering(&spans, *id).is_some());
                require(previous.eq(retained))?;
            }
            return Some(self.clone());
        }
        head.validate(old)?;
        let (live_order, draft_order) = (head.stored(table), self.stored(table));
        let stored = live_order || draft_order;
        let cuts = [old, self, head]
            .into_iter()
            .flat_map(|page| {
                page.0
                    .values()
                    .flat_map(|r| [r.links.id, (r.links.id.0, r.end())])
            })
            .collect();
        let spans: Ranges = old.0.iter().map(|(&id, r)| (id, r.end())).collect();
        // Partitioning here produces wire records directly. Save left-only
        // splits even in clock order. Reciprocal links are internal replay
        // evidence, and would hide the front fragment on the next read.
        let mut result = head.partition(&cuts, true)?;
        let mut edits = self.partition(&cuts, true)?;
        // Splitting a prefix can put a page in physical display order.
        // Preserve it. If both editors use display order, their shared
        // runs must occur in the same order before any peer additions.
        if draft_order && !live_order {
            std::mem::swap(&mut result, &mut edits);
        } else if draft_order && live_order {
            let prefix = |page: &Self, peer: &Self| {
                let mut ids = peer.0.keys();
                page.0
                    .keys()
                    .filter(|id| peer.0.contains_key(*id))
                    .all(|id| ids.next() == Some(id))
            };
            if !prefix(&result, &edits) {
                require(prefix(&edits, &result))?;
                std::mem::swap(&mut result, &mut edits);
            }
        }
        for (id, run) in edits.0 {
            if let Some(peer) = result.0.get(&id) {
                if peer == &run {
                    continue;
                }
                // Both inputs already validated every original character
                // and its origins. A new identity still has to agree exactly.
                require(covering(&spans, id).is_some() && peer.len == run.len)?;
                if peer.links.deleted > 0 || run.links.deleted == 0 {
                    continue;
                }
            } else if stored {
                // Deletions keep their position. Only a direct text append
                // can add to this order without guessing an insertion gap.
                let tail = result.0.last()?.1;
                require(
                    run.links.left == (tail.links.id.0, tail.end() - 1)
                        && run.links.right == END
                        && !run.value.is_empty()
                        && run.encoding == Encoding::Plain,
                )?;
            }
            result.0.insert(id, run);
        }
        if stored {
            require(result.stored(table))?;
        } else {
            result
                .0
                .sort_by_cached_key(|&(slot, clock), _| (clock, table[&slot]));
        }
        result.validate(old)?;
        Some(result)
    }
}

#[derive(Clone, PartialEq)]
pub(super) struct Text<'a> {
    shell: Shell<'a>,
    runs: Runs<'a>,
    styles: IndexMap<Key, Register<'a>>,
}

impl<'a> Text<'a> {
    // A first pen save can split runs at existing insertions and write the
    // previously implicit default width. Check the characters and origins.
    pub(super) fn reflow_of(&self, old: &Self) -> bool {
        let shell = &self.shell;
        let prior = &old.shell;
        if self.styles != old.styles
            || shell != prior
                && !(prior.clean
                    && prior.stamp.is_none()
                    && shell.clean
                    && shell.header == prior.header
                    && shell.id == prior.id
                    && shell.before.starts_with(&prior.before)
                    && shell.stamp == Some(END)
                    && shell.after.as_ref() == [0x24, 0, 0, 0, 0])
        {
            return false;
        }
        let id = |(links, value): (Links, Character)| (links.id, value);
        self.runs.validate(&old.runs).is_some()
            && self
                .runs
                .sorted()
                .into_iter()
                .flat_map(Run::chars)
                .map(id)
                .eq(old.runs.sorted().into_iter().flat_map(Run::chars).map(id))
    }

    pub(super) fn records(&self) -> usize {
        self.runs.0.len() + self.styles.len()
    }
    pub(super) fn read(
        header: Header,
        b: &'a [u8],
        s: &Slots,
        remaining: &mut usize,
    ) -> Option<Self> {
        let text = Self::decode(header, b, s, remaining)?;
        disjoint(&text.spans().collect())?;
        Some(text)
    }

    fn decode(header: Header, mut b: &'a [u8], s: &Slots, remaining: &mut usize) -> Option<Self> {
        let id = s.key(&mut b, 0x1f)?;
        let mut body = sub(&mut b, 0x2c)?;
        let mut list = sub(&mut body, 0x1c)?;
        let mut raw = sub(&mut list, 0x1c)?;
        let mut runs = Runs::default();
        let mut total = 0;
        for _ in 0..count(&mut raw, remaining)? {
            let run = Run::read(sub(&mut raw, 0x0c)?, s)?;
            total += run.len;
            require(total <= 500_000 && runs.0.insert(run.links.id, run).is_none())?;
        }
        require(list.is_empty() && raw.is_empty())?;
        let mut paragraph = sub(&mut body, 0x2c)?;
        let mut styles_raw = sub(&mut paragraph, 0x1c)?;
        let mut styles = IndexMap::new();
        for _ in 0..count(&mut styles_raw, remaining)? {
            let target = s.key(&mut styles_raw, 0)?;
            let style = Register::read(&mut styles_raw, s, 0x2c)?;
            let Field::Raw(value) = style.value else {
                return None;
            };
            require(value.len() >= 7 && value[5] == 17 && styles.insert(target, style).is_none())?;
        }
        require(styles_raw.is_empty() && paragraph.is_empty() && body.is_empty())?;
        let shell = Shell::read(header, id, b, s)?;
        Some(Self {
            shell,
            runs,
            styles,
        })
    }

    // The old editor used scalar clocks for a whole column. The SDK
    // selects this view only when a run starts inside another string's
    // UTF-16 range. Keep that view read-only. In particular, never split
    // these bytes, reinterpret a style target, or emit surrogate halves.
    pub(super) fn retained(
        header: Header,
        b: &'a [u8],
        s: &Slots,
        remaining: &mut usize,
        table: &Table,
    ) -> Option<Self> {
        let mut text = Self::decode(header, b, s, remaining)?;
        require(header == [0, 1, 1, 7] && text.shell.id == END && !text.has_extra())?;
        let rows = &text.runs.0;
        if rows.is_empty() {
            require(text.styles.is_empty())?;
            return Some(text);
        }
        let slot = rows.first()?.0 .0;
        require(
            slot != 0
                && rows.values().all(|r| {
                    r.links.id.0 == slot
                        && r.links.id.1 > 0
                        && r.links.deleted == 0
                        && (!r.value.is_empty() || matches!(r.format, Some(1..=4)))
                })
                && !text.runs.stored(table),
        )?;
        let scalar = crate::codec::roots::scalar_view(rows.values().map(|r| {
            let (s, c) = r.links.id;
            let n = if r.value.chars().any(|ch| ch.len_utf16() > 1) {
                r.len
            } else {
                0
            };
            (s, c, n)
        }));
        if scalar {
            for run in text.runs.0.values_mut() {
                run.len = run.value.chars().count().max(1) as u64;
            }
        } else {
            require(text.split_literal(table))?;
        }
        let spans = text.spans().collect();
        disjoint(&spans)?;
        let rows = text.runs.0.values();
        require(rows.clone().all(|r| {
            [r.links.left, r.links.right]
                .into_iter()
                .all(|k| k == END || k.1 < r.links.id.1 && covering(&spans, k).is_some())
        }))?;
        let items = rows
            .map(|r| changes::sequence_item(r.links, r.len, table))
            .collect::<Vec<_>>();
        let order = crate::order::edit_slices(&items, true).ok()?;
        require(order.len() <= MAX_RECORDS)?;
        let mut styled = text
            .styles
            .keys()
            .copied()
            .filter(|k| *k != END)
            .collect::<BTreeSet<_>>();
        for run in text.runs.0.values() {
            let mut clock = run.links.id.1;
            for ch in run.value.chars() {
                if ch == '\n' {
                    styled.remove(&(slot, clock));
                }
                clock += if scalar { 1 } else { ch.len_utf16() as u64 };
            }
        }
        require(styled.is_empty())?;
        Some(text)
    }

    pub(super) fn last_utf16_clock(&self) -> u64 {
        self.runs
            .0
            .values()
            .map(|run| run.links.id.1 + run.value.encode_utf16().count().max(1) as u64 - 1)
            .max()
            .unwrap_or_default()
    }

    // 3.29 orders chronological strings by UTF-16 clock. A literal can
    // separate a single pair of units that cannot become two UTF-8 rows.
    // Only a complete original can preserve such a cut byte for byte.
    pub(super) fn split_literal(&self, table: &Table) -> bool {
        let rows = &self.runs.0;
        if rows.keys().any(|&(s, c)| s == 0 || c == 0) || self.runs.stored(table) {
            return false;
        }
        let items: Vec<_> = rows
            .values()
            .map(|r| changes::sequence_item(r.links, r.len, table))
            .collect();
        let Ok(parts) = crate::order::edit_slices(&items, true) else {
            return false;
        };
        if parts.len() > MAX_RECORDS {
            return false;
        }
        let cuts: BTreeSet<_> = parts
            .into_iter()
            .filter(|p| p.offset != 0)
            .map(|p| {
                let (s, c) = rows[p.index].links.id;
                (s, c + p.offset)
            })
            .collect();
        if cuts.is_empty() {
            return false;
        }
        let mut split = rows.values().flat_map(Run::chars).filter_map(|(l, unit)| {
            (matches!(unit, Character::Text(0xdc00..=0xdfff)) && cuts.contains(&l.id))
                .then_some(l.id)
        });
        let Some((s, c)) = split.next() else {
            return false;
        };
        split.next().is_none()
            && rows.values().any(|r| {
                let l = r.links;
                !r.value.is_empty()
                    && l.id.0 == s
                    && l.id.1 > c
                    && l.left == (s, c - 1)
                    && l.right == (s, c)
            })
    }

    // Covered pen records can coexist with unrelated text. The scene
    // range check also proves no character occupies a covered clock.
    pub(super) fn excludes(&self, keys: &BTreeSet<Key>) -> bool {
        !self.has_extra()
            && !keys.contains(&self.shell.id)
            && self.shell.stamp.is_none_or(|id| !keys.contains(&id))
            && self
                .runs
                .0
                .values()
                .all(|r| !keys.contains(&r.links.left) && !keys.contains(&r.links.right))
            && self
                .styles
                .iter()
                .all(|(k, s)| !keys.contains(k) && !keys.contains(&s.stamp))
    }

    pub(super) fn live_string(&self, start: Key) -> bool {
        self.runs.0.get(&start).is_some_and(|run| {
            run.links.deleted == 0 && !run.value.is_empty() && run.encoding != Encoding::Opaque
        })
    }

    pub(super) fn spans(&self) -> impl Iterator<Item = (Key, u64)> + '_ {
        self.runs.0.iter().map(|(&id, r)| (id, r.end()))
    }
    pub(super) fn deleted_spans(&self) -> impl Iterator<Item = (Key, u64)> + '_ {
        self.runs
            .0
            .iter()
            .filter(|(_, r)| r.links.deleted != 0)
            .map(|(&id, r)| (id, r.end()))
    }

    pub(super) fn targets(&self, mut ids: HashSet<Key>, paragraph: bool) -> Option<()> {
        if ids.is_empty() {
            return Some(());
        }
        for (l, c) in self.runs.0.values().flat_map(Run::chars) {
            if c != Character::Deleted && (!paragraph || c == Character::Text(u16::from(b'\n'))) {
                ids.remove(&l.id);
                if ids.is_empty() {
                    return Some(());
                }
            }
        }
        None
    }

    // A deletion on either side can orphan a concurrent paragraph edit.
    fn check_styles(&self, base: Option<&Self>) -> Option<()> {
        let changed = self.styles.iter().filter_map(|(&id, style)| {
            (id != END && base.and_then(|t| t.styles.get(&id)) != Some(style)).then_some(id)
        });
        self.targets(changed.collect(), true)
    }

    pub(super) fn combine(
        &self,
        base: Option<&Self>,
        head: Option<&Self>,
        table: &Table,
    ) -> Option<Self> {
        require(self.shell.header[2] <= 1)?;
        let Some(current) = head else {
            require(base.is_none() && self.shell.clean)?;
            self.runs.validate(&Runs::default())?;
            self.check_styles(base)?;
            return Some(self.clone());
        };
        if base == head && self.shell != current.shell {
            if self.reflow_of(current) {
                return Some(self.clone());
            }
            if current.reflow_of(self) {
                return Some(current.clone());
            }
        }
        require(self.shell.id == current.shell.id && base.unwrap_or(current).shell == self.shell)?;
        let empty = Runs::default();
        let old = base.map_or(&empty, |t| &t.runs);
        let mut result = current.clone();
        result.runs = self.runs.combine(old, &current.runs, table)?;
        for (&id, style) in &self.styles {
            if style.wins(
                base.and_then(|t| t.styles.get(&id)),
                current.styles.get(&id),
                table,
            )? {
                result.styles.insert(id, *style);
            }
        }
        result.check_styles(base)?;
        Some(result)
    }

    pub(super) fn write(&self, w: &mut Writer) {
        let shell = &self.shell;
        w.frame(&shell.header, |w| {
            w.key(0x1f, shell.id);
            w.sub(0x2c, |w| {
                w.sub(0x1c, |w| {
                    w.sub(0x1c, |w| {
                        w.var(self.runs.0.len() as u64);
                        for run in self.runs.0.values() {
                            w.sub(0x0c, |w| {
                                run.links.write(w);
                                if run.wire.is_empty() && !run.value.is_empty() {
                                    w.sub(0x6c, |w| {
                                        let prefix = if run.encoding == Encoding::Utf8Bom {
                                            "\u{feff}"
                                        } else {
                                            ""
                                        };
                                        w.var((prefix.len() + run.value.len()) as u64);
                                        w.data.push(1);
                                        w.data.extend(prefix.as_bytes());
                                        w.data.extend(run.value.as_bytes());
                                    });
                                } else {
                                    w.data.extend(run.wire)
                                }
                            });
                        }
                    })
                });
                w.sub(0x2c, |w| {
                    w.sub(0x1c, |w| {
                        w.var(self.styles.len() as u64);
                        for (&target, style) in &self.styles {
                            w.key(0, target);
                            style.write(w);
                        }
                    })
                });
            });
            w.data.extend(shell.before.as_ref());
            match shell.stamp {
                Some(stamp) if shell.clean => w.sub(0x5c, |w| {
                    w.sub(0x1c, |w| {
                        w.key(0x1f, stamp);
                        w.data.extend(shell.after.as_ref());
                    })
                }),
                Some(stamp) => {
                    w.key(0x1f, stamp);
                    w.data.extend(shell.after.as_ref());
                }
                None => w.data.extend(shell.after.as_ref()),
            }
        });
    }
}

impl<'a> Text<'a> {
    // A projection with no width register may still have its empty
    // field-5 wrapper. It carries no stamp, value or unknown fields.
    pub(super) fn canonicalize_width(&mut self) {
        if self.shell.clean
            && self.shell.stamp.is_none()
            && self.shell.before.get(26..) == Some(&[0x5c, 0, 0, 0, 0][..])
        {
            self.shell.before.to_mut().truncate(26);
        }
    }

    pub(super) fn has_extra(&self) -> bool {
        !self.shell.clean
            || self.runs.0.values().any(|r| r.encoding != Encoding::Plain)
            || self.styles.values().any(|s| {
                let Field::Raw(raw) = s.value else {
                    return true;
                };
                !crate::codec::style::known(&raw[7..])
            })
    }

    // The tablet joins successive live literals before resolving peer
    // origins. Send the reciprocal links as sparse evidence, keeping the
    // original observation and every character ID intact.
    fn continuations(&self, table: &Table, unchanged: bool) -> Option<BTreeMap<Key, Links>> {
        let rows = &self.runs.0;
        if rows.len() < 3 || self.runs.stored(table) {
            return None;
        }
        let mut links = BTreeMap::new();
        for run in rows.values() {
            let l = run.links;
            let end = (l.id.0, run.end());
            let next = rows
                .get(&end)
                .filter(|r| r.links.left == (end.0, end.1 - 1));
            // The ordering engine coalesces reciprocal links in the expanded
            // replay graph. Materialized wire rows must still obey chronology.
            if l.left.1 >= l.id.1 || l.right.1 >= l.id.1 && (l.right != end || next.is_none()) {
                return None;
            }
            let Some(next) = next else {
                continue;
            };
            if !run.value.is_empty()
                && !next.value.is_empty()
                && run.encoding != Encoding::Opaque
                && next.encoding != Encoding::Opaque
                && next.links.right == l.right
            {
                links.insert(end, l);
            }
        }
        // Do not resend unaffected text on each pen edit. Retain evidence
        // only if an interior origin would actually move an existing row.
        let order = |selected: Option<&BTreeMap<Key, Links>>| {
            let items = rows
                .values()
                .map(|run| {
                    let mut l = run.links;
                    let end = (l.id.0, run.end());
                    if selected.is_some_and(|s| s.contains_key(&end)) {
                        l.right = end;
                    }
                    changes::sequence_item(l, run.len, table)
                })
                .collect::<Vec<_>>();
            crate::order::native_text_runs(&items, &[]).ok()
        };
        if links.is_empty() {
            return None;
        }
        let joined = order(Some(&links))?;
        if joined == order(None)? {
            return None;
        }
        // A pen on an already merged page can otherwise echo the entire
        // prefix again. Try only the boundaries named by another row,
        // and accept them only if every projected piece stays in order.
        if unchanged && links.len() > 1 {
            let mut shared = BTreeMap::new();
            for run in rows.values() {
                let left = run.links.left;
                let end = (left.0, left.1 + 1);
                if end != run.links.id {
                    if let Some(&l) = links.get(&end) {
                        shared.insert(end, l);
                    }
                }
            }
            if !shared.is_empty()
                && shared.len() < links.len()
                && order(Some(&shared)).as_ref() == Some(&joined)
            {
                return Some(shared);
            }
        }
        Some(links)
    }

    // The next writer can be offline and name the tail before seeing this
    // append. Preserve that last boundary even when neither local view
    // currently disagrees. Only accept a plain chronological extension.
    fn append_links(&self, prior: &Self, table: &Table) -> Option<BTreeMap<Key, Links>> {
        let old = &prior.runs.0;
        let rows = &self.runs.0;
        if rows.len() <= old.len()
            || self.runs.stored(table)
            || old
                .values()
                .any(|r| r.links.left.1 >= r.links.id.1 || r.links.right.1 >= r.links.id.1)
            || self.has_extra()
            || prior.has_extra()
            || !rows.values().take(old.len()).eq(old.values())
        {
            return None;
        }
        let mut last = old.last()?.1;
        require(!last.value.is_empty() && last.links.right == END)?;
        let mut links = BTreeMap::new();
        for next in rows.values().skip(old.len()) {
            let end = (last.links.id.0, last.end());
            require(
                next.links.id == end
                    && next.links.left == (end.0, end.1 - 1)
                    && next.links.right == END
                    && !next.value.is_empty(),
            )?;
            links.insert(end, last.links);
            last = next;
        }
        Some(links)
    }

    // An erase can hide a former continuation and a new peer can expose
    // one for the first time. Check both chronological observations.
    pub(super) fn signed_difference(
        &self,
        prior: Option<&Self>,
        table: &Table,
        plain_root: bool,
    ) -> Option<Result<Vec<u8>, &'static str>> {
        let mut links = prior
            .and_then(|old| old.continuations(table, old.runs == self.runs))
            .unwrap_or_default();
        if prior.is_none_or(|old| old.runs != self.runs && !old.runs.stored(table)) {
            if let Some(incoming) = self.continuations(table, false) {
                links.extend(incoming);
            }
        }
        let append = links.is_empty();
        if append {
            require(plain_root)?;
            links = self.append_links(prior?, table)?;
        }
        let mut joined = BTreeMap::new();
        let mut edit = prior.map_or_else(|| self.clone(), |old| self.difference(old));
        // Replay removes the reciprocal edge when a previous observation
        // proves a split. A new suffix has no such observation. Keep its
        // contiguous literals as one insertion so a mixture of links
        // cannot break that same word again on reopen.
        {
            let mut absorbed = BTreeSet::new();
            let mut chain = None;
            for (&end, l) in &links {
                if prior.is_some_and(|old| {
                    old.runs.0.contains_key(&l.id) || old.runs.0.contains_key(&end)
                }) {
                    continue;
                }
                let first = edit.runs.0.get(&l.id)?;
                let next = edit.runs.0.get(&end)?;
                if first.encoding != Encoding::Plain || next.encoding != Encoding::Plain {
                    continue;
                }
                let head = match chain {
                    Some((head, last)) if last == l.id => head,
                    _ => l.id,
                };
                let value = joined.entry(head).or_insert_with(|| first.value.to_owned());
                value.push_str(next.value);
                absorbed.insert(end);
                chain = Some((head, end));
            }
            edit.runs.0.retain(|id, _| !absorbed.contains(id));
            links.retain(|_, l| !absorbed.contains(&l.id) && !joined.contains_key(&l.id));
            for (id, value) in &joined {
                if !crate::codec::safe_literal(value.as_bytes()) {
                    if append {
                        return None;
                    }
                    return Some(Err("Cannot preserve text order across this UTF-8 boundary"));
                }
                let run = edit.runs.0.get_mut(id)?;
                run.value = value;
                run.len = value.encode_utf16().count() as u64;
            }
        }
        for mut current in self.runs.0.values().copied() {
            let start = current.links.id;
            let end = (start.0, current.end());
            let Some(old) = links.remove(&end) else {
                continue;
            };
            // An erase can partition the old prefix. Keep the final
            // piece at its original boundary, even if it is a tombstone.
            let left = if start == old.id {
                old.left
            } else {
                (start.0, start.1.checked_sub(1)?)
            };
            if start.1 < old.id.1
                || current.links.left != left
                || current.links.right != old.right
                || current.encoding == Encoding::Opaque
            {
                return None;
            }
            // The original retains its UTF-8 signature. Repeating it on
            // the witness would also pin every new writer slot.
            if current.encoding == Encoding::Utf8Bom
                && prior.is_some_and(|p| p.runs.0.get(&start) == Some(&current))
            {
                current.wire = &[];
                current.encoding = Encoding::Plain;
            }
            if append && current.len > 1 {
                // The earlier observation supplies the rest. A new slice
                // must begin at a scalar and cannot start with a BOM.
                // Keep at most two scalars to cover a final U+FEFF.
                let (at, _) = current
                    .value
                    .char_indices()
                    .rev()
                    .take(2)
                    .find(|&(_, ch)| ch != '\u{feff}')?;
                current.value = &current.value[at..];
                current.len = current.value.encode_utf16().count() as u64;
                current.links.id = (start.0, end.1 - current.len);
                if at > 0 {
                    current.links.left = (start.0, current.links.id.1 - 1);
                }
            }
            current.links.right = end;
            edit.runs.0.insert(current.links.id, current);
        }
        require(links.is_empty())?;
        if edit.has_extra() {
            return Some(Err("Cannot preserve text order with this page extension"));
        }
        let mut writer = Writer::default();
        edit.write(&mut writer);
        Some(Ok(writer.data))
    }

    pub(super) fn difference(&self, old: &Self) -> Self {
        let mut output = self.clone();
        output
            .runs
            .0
            .retain(|key, r| old.runs.0.get(key) != Some(r));
        output
            .styles
            .retain(|key, style| old.styles.get(key) != Some(style));
        output
    }

    // Split at observed run boundaries, not at every character. Surrogate
    // pairs remain intact. A prior scalar-count encoding that collides with
    // a UTF-16 continuation is ambiguous and stays pending.
    pub(super) fn join(
        mut texts: Vec<Self>,
        table: &Table,
        order: &mut TextOrder,
        layers: Option<&IndexMap<Key, Node<'_>>>,
    ) -> Option<Option<Self>> {
        let Some(best) = texts.iter().map(|t| &t.shell).max_by_key(|s| {
            s.stamp
                .map(|(slot, clock)| crate::order::register_rank((table[&slot], clock)))
        }) else {
            return Some(None);
        };
        let mut shell = best.clone();
        let mut styles = IndexMap::new();
        let mut conflicts = changes::Conflicts::default();
        let mut cuts = BTreeSet::new();
        for page in &texts {
            let s = &page.shell;
            require(s.id == shell.id && s.clean == shell.clean)?;
            // The native editor writes a new fallback width and position
            // together with a stamped width. Follow that register's frame.
            // Differing unstamped layouts have no comparable native edit.
            if s.before != shell.before {
                require(
                    s.clean
                        && s.before.len() == 26
                        && shell.before.len() == 26
                        && s.stamp.unwrap_or(END) != shell.stamp.unwrap_or(END),
                )?;
            }
            if s.stamp == shell.stamp || !s.clean {
                require(shell.after == s.after)?;
            }
            shell.header = s.header.max(shell.header);
            for (&key, &style) in &page.styles {
                if let Some(old) = styles.get_mut(&key) {
                    conflicts.update(key, old, style, table);
                } else {
                    styles.insert(key, style);
                }
            }
            for (id, end) in page.spans() {
                cuts.insert(id);
                cuts.insert((id.0, end));
            }
        }
        conflicts.resolved()?;
        let mut total = 0;
        let mut runs = Runs::default();
        let mut disputed = BTreeSet::new();
        let mut splits = BTreeMap::<Key, BTreeSet<Key>>::new();
        for page in texts.drain(..) {
            // A sparse edit may carry only the changed suffix of a run
            // previously split by another insertion. Keep that boundary
            // even when the unchanged prefix is absent from this delta.
            for (&(slot, start), original) in &page.runs.0 {
                for &cut in cuts.range((slot, start + 1)..(slot, original.end())) {
                    order.link_split(cut, table);
                }
            }
            for (id, mut run) in page.runs.align(&cuts, false)?.0 {
                if run.encoding != Encoding::Opaque
                    && (!run.value.is_empty() || run.links.deleted != 0)
                {
                    run.wire = &[];
                }
                if let Some(prior) = runs.0.get_mut(&id) {
                    require(prior.len == run.len && prior.links.left == run.links.left)?;
                    if prior.links.right != run.links.right {
                        let adjacent = (id.0, run.end());
                        let origins = splits.entry(id).or_default();
                        if origins.is_empty() {
                            origins.insert(prior.links.right);
                        }
                        origins.insert(run.links.right);
                        // Compare payloads against one reciprocal link.
                        // Validate every observed origin after seeing all
                        // the remaining suffixes and their final boundary.
                        order.link_split(adjacent, table);
                        prior.links.right = adjacent;
                        run.links.right = adjacent;
                    } else if let Some(origins) = splits.get_mut(&id) {
                        // An actual reciprocal link can arrive after both
                        // encodings of the materialized front fragment.
                        origins.insert(run.links.right);
                    }
                    if prior.encoding == Encoding::Opaque || run.encoding == Encoding::Opaque {
                        require(*prior == run)?;
                    } else if run.links.deleted != 0 {
                        disputed.remove(&id);
                        *prior = run;
                    } else if prior.links.deleted == 0 {
                        // A tablet save can drop the initial signature.
                        // Retain it on the original live prefix if either
                        // side still has it, independent of delivery order.
                        if run.encoding == Encoding::Utf8Bom {
                            prior.encoding = Encoding::Utf8Bom;
                        }
                        run.encoding = prior.encoding;
                        if *prior != run {
                            // A later explicit deletion covers both values.
                            // Until it arrives, neither live payload is safe.
                            disputed.insert(id);
                        }
                    }
                } else {
                    total += run.len;
                    require(total <= 500_000 && runs.0.len() < MAX_RECORDS)?;
                    runs.0.insert(id, run);
                }
            }
        }
        require(disputed.is_empty())?;
        runs.split_origins(&splits)?;
        let anchors = layers.map(|layers| Anchors {
            layers,
            styles: &styles,
        });
        let runs = order.arrange(runs.checked_boundaries()?, table, anchors)?;
        styles.sort_unstable_keys();
        Some(Some(Self {
            shell,
            runs,
            styles,
        }))
    }
}

impl<'a> Text<'a> {
    /// A writer can reflow an old restored selection into a single run.
    /// Split only where the new author/clock range ceases to be contiguous.
    pub(super) fn rebind(&mut self, ids: &mut BTreeMap<Key, Key>) -> Option<()> {
        // A replacement can move a supplementary scalar across an old
        // author boundary. Never bind only half of its UTF-16 pair.
        for run in self.runs.0.values() {
            let mut key = run.links.id;
            for ch in run.value.chars() {
                if ch.len_utf16() == 2 {
                    let second = (key.0, key.1 + 1);
                    if ids.get(&key).map(|p| (p.0, p.1 + 1)) != ids.get(&second).copied() {
                        ids.remove(&key);
                        ids.remove(&second);
                    }
                }
                key.1 += ch.len_utf16() as u64;
            }
        }
        let mut cuts = BTreeSet::new();
        let mut next = None;
        for (&from, &to) in ids.iter() {
            if next != Some((from, to)) {
                if let Some((previous, _)) = next {
                    cuts.insert(previous);
                }
                cuts.insert(from);
            }
            next = Some(((from.0, from.1 + 1), (to.0, to.1 + 1)));
        }
        if let Some((end, _)) = next {
            cuts.insert(end);
        }
        let map = |key| ids.get(&key).copied().unwrap_or(key);
        let mut runs = Runs::default();
        for mut run in self.runs.partition(&cuts, false)?.0.into_values() {
            run.links.id = map(run.links.id);
            run.links.left = map(run.links.left);
            run.links.right = map(run.links.right);
            require(runs.0.insert(run.links.id, run).is_none())?;
        }
        self.runs = runs;
        for (key, style) in std::mem::take(&mut self.styles) {
            require(self.styles.insert(map(key), style).is_none())?;
        }
        Some(())
    }

    pub(super) fn restore(
        current: Option<Self>,
        target: Option<&Self>,
        table: &Table,
        restore: &mut changes::Restore,
    ) -> Option<Self> {
        let mut out = if let Some(current) = current {
            current
        } else {
            Self {
                shell: target?.shell.clone(),
                runs: Runs::default(),
                styles: IndexMap::new(),
            }
        };
        require(!out.has_extra() && target.is_none_or(|t| !t.has_extra()))?;
        if let Some(t) = target {
            require(t.shell.id == out.shell.id)?;
            if t.shell.after != out.shell.after || t.shell.before != out.shell.before {
                require(t.shell.before.len() == 26 && out.shell.before.len() == 26)?;
                out.shell.before = t.shell.before.clone();
                out.shell.after = if t.shell.stamp.is_some() {
                    t.shell.after.clone()
                } else {
                    // An old file may only have the field-4 fallback.
                    let mut width = t.shell.before[21..].to_vec();
                    width[0] = 0x24;
                    Cow::Owned(width)
                };
                out.shell.stamp = Some(restore.next()?);
            }
        }
        let mut observed = TextOrder::default();
        observed.observe(&out, table);
        let desired = if let Some(t) = target {
            let mut layout = TextOrder::default();
            layout.observe(t, table);
            layout.arrange(t.runs.clone(), table, None)?
        } else {
            Runs::default()
        };
        let mut cuts: BTreeSet<Key> = out
            .spans()
            .chain(desired.0.iter().map(|(&id, r)| (id, r.end())))
            .flat_map(|(start, end)| [start, (start.0, end)])
            .collect();
        // A peer may have erased only a suffix of a run we erased in full.
        // Give each replacement the same original neighbors in both cases.
        // A supplementary character spans two clocks but one record.
        if restore.anchored {
            for run in desired.0.values().filter(|r| r.links.deleted == 0) {
                let (slot, mut clock) = run.links.id;
                for ch in run.value.chars() {
                    // A leading FEFF is a byte-order marker on the wire.
                    // Keep an interior character attached to its predecessor.
                    if ch != '\u{feff}' {
                        cuts.insert((slot, clock));
                        require(cuts.len() <= MAX_RECORDS)?;
                    }
                    clock += ch.len_utf16() as u64;
                }
            }
        }
        let (mut live, desired, mut replace) = match (
            out.runs.partition(&cuts, false),
            desired.partition(&cuts, false),
        ) {
            (Some(live), Some(wanted)) => (live, wanted, false),
            // A past run boundary falls inside a new Unicode scalar.
            // Retire the old whole runs and write the desired ones afresh.
            _ if restore.imported => (out.runs.clone(), desired, true),
            _ => return None,
        };
        if restore.imported {
            // Independently retained runs cannot change their relative order.
            let shared = |id: &&Key| {
                live.0.get(*id).is_some_and(|r| r.links.deleted == 0)
                    && desired.0.get(*id).is_some_and(|r| r.links.deleted == 0)
            };
            replace |= live
                .0
                .keys()
                .filter(shared)
                .ne(desired.0.keys().filter(shared));
        }
        let mut retained = BTreeSet::new();
        for (&id, run) in &mut live.0 {
            if run.links.deleted != 0 {
                continue;
            }
            if let Some(same) = desired
                .0
                .get(&id)
                .filter(|r| !replace && r.links.deleted == 0)
            {
                if run.len == same.len && run.value == same.value && run.format == same.format {
                    retained.insert(id);
                    continue;
                }
                require(restore.imported)?;
            }
            run.links.deleted = u32::try_from(run.len).ok()?;
            run.wire = &[];
            run.value = "";
            run.format = None;
        }
        let mut order = desired
            .0
            .values()
            .filter(|r| r.links.deleted == 0)
            .copied()
            .collect::<Vec<_>>();
        let mut next = END;
        // Bind a replacement to its original deleted run even if a peer
        // retained the preceding characters. Count UTF-16 positions across
        // the entire target so a partial restore uses the same identities.
        for run in order.iter_mut().rev() {
            if !retained.contains(&run.links.id) {
                if restore.anchored {
                    let erased = live.0.get(&run.links.id)?;
                    require(erased.links.deleted > 0 && erased.len == run.len)?;
                }
                run.links.right = next;
            }
            if restore.anchored || retained.contains(&run.links.id) {
                next = run.links.id;
            }
        }
        let mut prev = END;
        for mut run in order {
            if !retained.contains(&run.links.id) {
                let id = restore.allocate(run.links.id, run.len)?;
                run.links.left = if restore.anchored {
                    (run.links.id.0, run.end() - 1)
                } else {
                    prev
                };
                run.links.id = id;
                require(live.0.insert(id, run).is_none())?;
            } else if restore.anchored {
                restore.skip_text(run.len)?;
            }
            prev = (run.links.id.0, run.end() - 1);
        }
        let mut wanted = BTreeMap::new();
        if let Some(t) = target {
            for (&key, style) in &t.styles {
                wanted.insert(restore.map(key), style.value);
            }
        }
        for &key in out.styles.keys() {
            if key == END || retained.contains(&key) {
                wanted
                    .entry(key)
                    .or_insert(Field::Raw(&[0x2c, 2, 0, 0, 0, 0x11, 1]));
            }
        }
        for (key, value) in wanted {
            if out.styles.get(&key).is_none_or(|r| r.value != value) {
                out.styles.insert(
                    key,
                    Register {
                        stamp: restore.next()?,
                        value,
                    },
                );
            }
        }
        out.runs = live;
        let joined = Self::join(vec![out], table, &mut observed, None)??;
        if restore.anchored {
            let actual = joined
                .runs
                .0
                .values()
                .filter(|r| r.links.deleted == 0)
                .flat_map(|r| r.chars())
                .map(|(link, ch)| (link.id, ch));
            let wanted = desired
                .0
                .values()
                .filter(|r| r.links.deleted == 0)
                .flat_map(|r| r.chars())
                .map(|(link, ch)| (restore.map(link.id), ch));
            require(actual.eq(wanted))?;
        }
        Some(joined)
    }
}
