//! Merge independent strokes, erases and native Undo on the default v6 layer.
//! Preserve record identities, including erased origins of subsequent strokes.
const HEADER: &[u8] = b"reMarkable .lines file, version=6          ";
type Id = (u8, u32);
const END: Id = (0, 0);
const ROOT: Id = (0, 1);
const LAYER: Id = (0, 11);

fn require(condition: bool) -> Option<()> {
    condition.then_some(())
}

fn tag(data: &mut &[u8], byte: u8) -> Option<()> {
    require(*data.split_off_first()? == byte)
}

fn number(data: &mut &[u8]) -> Option<u32> {
    Some(u32::from_le_bytes(data.split_off(..4)?.try_into().ok()?))
}

fn field<'a>(data: &mut &'a [u8]) -> Option<&'a [u8]> {
    let n = number(data)?;
    data.split_off(..n as usize)
}

fn block<'a>(data: &mut &'a [u8]) -> Option<(u8, u8, &'a [u8])> {
    let size = number(data)? as usize;
    let [0, min, version, kind] = data.split_off(..4)? else {
        return None;
    };
    // Framing alone also accepts blocks from newer editors.
    Some((
        *kind,
        if min <= version { *version } else { u8::MAX },
        data.split_off(..size)?,
    ))
}

pub fn framed(page: &[u8]) -> bool {
    let Some(mut data) = page.strip_prefix(HEADER) else {
        return false;
    };
    while block(&mut data).is_some() {
        if data.is_empty() {
            return true;
        }
    }
    false
}

fn body<'a>(data: &mut &'a [u8], kind: u8, version: u8) -> Option<&'a [u8]> {
    let (k, v, bytes) = block(data)?;
    (k == kind && v == version).then_some(bytes)
}

type Authors<'a> = std::collections::BTreeMap<u8, &'a [u8]>;

fn scene(bytes: &[u8]) -> Option<(Authors<'_>, &[u8])> {
    let mut data = bytes.strip_prefix(HEADER)?;
    let mut authors = Authors::new();
    while data.get(7) == Some(&9) {
        let (_, 0..=1, mut table) = block(&mut data)? else {
            return None;
        };
        let count = *table.split_off_first()?;
        require((1..128).contains(&count))?;
        for _ in 0..count {
            table = table.strip_prefix(&[12, 19, 0, 0, 0, 16])?;
            let uuid = table.split_off(..16)?;
            let slot = *table.split_off_first()?;
            tag(&mut table, 0)?;
            if slot == 0
                || uuid == [0; 16]
                || authors.values().any(|v| *v == uuid)
                || authors.insert(slot, uuid).is_some()
            {
                return None;
            }
        }
        require(table.is_empty())?;
    }
    Some((authors, data))
}

fn id(data: &mut &[u8], tag: u8) -> Option<Id> {
    require(*data.split_off_first()? == tag)?;
    let slot = *data.split_off_first()?;
    let mut clock = 0;
    for shift in (0..28).step_by(7) {
        let byte = *data.split_off_first()?;
        clock |= u32::from(byte & 127) << shift;
        if byte < 128 {
            return (shift == 0 || byte > 0).then_some((slot, clock));
        }
    }
    None
}

#[derive(Clone, Copy)]
struct Frontier {
    left: Id,
    clock: u32,
    moved: Option<Id>,
}

struct Origins {
    ranges: std::collections::BTreeMap<Id, u32>,
    clocks: [u32; 256],
}

impl Origins {
    fn new() -> Self {
        Self {
            ranges: [(END, 0)].into(),
            clocks: [13; 256],
        }
    }

    fn record(&mut self, end: Frontier, (slot, first): Id, left: Id) -> Option<()> {
        let clock = &mut self.clocks[slot as usize];
        require(self.ranges.contains_key(&left) && first > (*clock).max(left.1))?;
        if let Some(origin) = end.moved {
            let (&(author, _), &start) = self.ranges.range(origin..).next()?;
            require(author == slot && start <= origin.1)?;
        }
        *clock = end.left.1;
        self.ranges.insert(end.left, first);
        Some(())
    }
}

impl Frontier {
    const EMPTY: Self = Self {
        left: END,
        clock: 13,
        moved: None,
    };

    fn line(
        &mut self,
        data: &mut &[u8],
        base: bool,
        output: Option<(&mut Vec<u8>, &[u8; 256])>,
    ) -> Option<(Id, Id, usize)> {
        let start = *data;
        let mut body = body(data, 5, 2)?;
        let record = &start[..start.len() - data.len()];
        require(id(&mut body, 0x1f)? == LAYER)?;
        let item_at = record.len() - body.len() + 1;
        let item = id(&mut body, 0x2f)?;
        let left_at = record.len() - body.len() + 1;
        let left = id(&mut body, 0x3f)?;
        if item.0 == 0
            || (!base && (item.1 <= self.clock || left != self.left))
            || id(&mut body, 0x4f)? != END
        {
            return None;
        }
        let mark = record.len() - body.len();
        tag(&mut body, 0x54)?;
        let deleted = number(&mut body)?;
        self.moved = None;
        let mut stamped = None;
        if !(base && deleted > 0 && body.is_empty()) {
            tag(&mut body, 0x6c)?;
            require(deleted == 0 && number(&mut body)? as usize == body.len())?;
            pen(&mut body)?;
            let stamp_at = record.len() - body.len() + 1;
            let stamp = id(&mut body, 0x6f)?;
            // A move already in the common prefix refers back to older ink.
            if base && !body.is_empty() {
                let moved = id(&mut body, 0x7f)?;
                self.moved = Some(moved);
                if output.is_some() || moved.0 != item.0 || moved.1 >= item.1 {
                    return None;
                }
            }
            if !body.is_empty() || (stamp != item && stamp != (0, 1)) {
                return None;
            }
            if stamp == item {
                stamped = Some(stamp_at);
            }
        }
        if let Some((out, slots)) = output {
            let pos = out.len();
            out.extend_from_slice(record);
            let author = slots[item.0 as usize];
            out[pos + item_at] = author;
            out[pos + left_at] = slots[left.0 as usize];
            if let Some(stamp) = stamped {
                out[pos + stamp] = author;
            }
        }
        let last = item.1.checked_add(deleted.saturating_sub(1))?;
        self.left = (item.0, last);
        self.clock = self.clock.max(last);
        Some((item, left, mark))
    }
}

// Pen payload in a version 2 line. A point is two floats and six bytes
// of pen samples. Reject nonfinite values before copying the wire data.
fn pen(data: &mut &[u8]) -> Option<()> {
    pen_payload(data, 2, false)
}

fn pen_payload(data: &mut &[u8], version: u8, erasers: bool) -> Option<()> {
    *data = data.strip_prefix(&[3, 0x14])?;
    let tool = number(data)?;
    require(matches!(tool, 0..=5 | 7 | 12..=18 | 21 | 23) || (erasers && matches!(tool, 6 | 8)))?;
    tag(data, 0x24)?;
    require(number(data)? <= 13)?;
    tag(data, 0x38)?;
    require(f64::from_le_bytes(data.split_off(..8)?.try_into().ok()?).is_finite())?;
    tag(data, 0x44)?;
    require(f32::from_bits(number(data)?).is_finite())?;
    tag(data, 0x5c)?;
    let points = field(data)?;
    if version == 1 {
        require(!points.is_empty() && points.len().is_multiple_of(24))?;
        for mut sample in points.chunks_exact(4) {
            require(f32::from_bits(number(&mut sample)?).is_finite())?;
        }
        return Some(());
    }
    require(version == 2 && !points.is_empty() && points.len().is_multiple_of(14))?;
    for mut xy in points.chunks_exact(14) {
        require(f32::from_bits(number(&mut xy)?).is_finite())?;
        require(f32::from_bits(number(&mut xy)?).is_finite())?;
    }
    Some(())
}

fn register<'a>(data: &mut &'a [u8], key: u8) -> Option<&'a [u8]> {
    tag(data, key)?;
    let mut value = field(data)?;
    require(id(&mut value, 0x1f)? == END)?;
    Some(value)
}

// Only the default visible layer, with an optional device view.
fn layer<'a>(input: &'a [u8], authors: &Authors) -> Option<(&'a [u8], &'a [u8], u8)> {
    let mut data = input;
    let mut migration = body(&mut data, 0, 1)?;
    let (author, 1) = id(&mut migration, 0x1f)? else {
        return None;
    };
    require(authors.contains_key(&author) && migration == [0x21, 1, 0x31, 0])?;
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
    require(id(&mut tree, 0x1f)? == LAYER && id(&mut tree, 0x2f)? == END)?;
    require(tree == [0x31, 1, 0x4c, 3, 0, 0, 0, 0x1f, 0, 1])?;
    for node in [ROOT, LAYER] {
        let mut record = body(&mut data, 2, 2)?;
        require(id(&mut record, 0x1f)? == node)?;
        tag(&mut record, 0x2c)?;
        let mut label = field(&mut record)?;
        require(matches!(id(&mut label, 0x1f)?, (0, 0 | 12)))?;
        tag(&mut label, 0x2c)?;
        let [length @ 0..=125, 1, name @ ..] = field(&mut label)? else {
            return None;
        };
        require(label.is_empty() && name.len() == usize::from(*length))?;
        // The browser's TextDecoder strips a leading BOM.
        require(!std::str::from_utf8(name).ok()?.starts_with('\u{feff}'))?;
        require(register(&mut record, 0x3c)? == [0x21, 1] && record.is_empty())?;
    }
    let start = data;
    let mut group = body(&mut data, 4, 1)?;
    require(id(&mut group, 0x1f)? == ROOT && id(&mut group, 0x2f)? == (0, 13))?;
    require(id(&mut group, 0x3f)? == END && id(&mut group, 0x4f)? == END)?;
    require(group == [0x54, 0, 0, 0, 0, 0x6c, 4, 0, 0, 0, 2, 0x2f, 0, 11])?;
    Some((
        &input[..input.len() - start.len()],
        &start[..start.len() - data.len()],
        author,
    ))
}

// Only the length, deletedLength and value may differ. Compare the original
// wire fields up to the validated deletion tag, including both origins.
fn retained<'a>(side: &mut &'a [u8], original: &'a [u8], mark: usize) -> Option<&'a [u8]> {
    if let Some(rest) = side.strip_prefix(original) {
        *side = rest;
        return Some(original);
    }
    let erased = side.split_off(..mark + 5)?;
    require(
        original[mark..].starts_with(&[0x54, 0, 0, 0, 0])
            && erased[..4] == ((erased.len() - 8) as u32).to_le_bytes()
            && erased[4..mark] == original[4..mark]
            && erased[mark..] == [0x54, 1, 0, 0, 0],
    )?;
    Some(erased)
}

#[cfg(unix)]
/// Which file did the editor extend? The author table can grow at the
/// front as well as the ink at the end. Check the incoming edit too.
pub(crate) fn continued(parent: &[u8], target: &[u8], after: &[u8]) -> Option<bool> {
    merge_ink(parent, parent, target, false)?;
    let current = scene(after)?.1;
    let length = |base: &[u8]| {
        let prefix = scene(base)?.1;
        require(!current.strip_prefix(prefix)?.is_empty())?;
        merge_ink(base, base, after, false).map(|_| prefix.len())
    };
    let (old, new) = (length(parent), length(target));
    if old > new {
        // A stale editor can reuse the incoming author's clock. Only let
        // the ordinary exchange take over when both strokes fit together.
        merge_ink(parent, after, target, false)?;
    }
    (old != new).then_some(new > old)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn merge_ink(base: &[u8], draft: &[u8], live: &[u8], shared: bool) -> Option<Vec<u8>> {
    let (old, scene_bytes) = scene(base)?;
    let (prefix, group, _) = layer(scene_bytes, &old)?;
    let mut data = &scene_bytes[prefix.len() + group.len()..];
    let branch = |bytes| {
        let (authors, body) = scene(bytes)?;
        require(old.iter().all(|(k, v)| authors.get(k) == Some(v)))?;
        let mut items = body.strip_prefix(prefix)?;
        // The default group has four three-byte IDs after the block header.
        let visible = retained(&mut items, group, 8 + 4 * 3)? == group;
        Some((authors, items, visible, body.len()))
    };
    let (head, mut current, shown, length) = branch(live)?;
    let (local, mut incoming, kept, _) = branch(draft)?;
    let mut result = Vec::with_capacity(live.len());
    result.extend(&live[..live.len() - length]);
    result.extend(prefix);
    result.extend(group);
    // A previous merge can leave siblings at the same origin. Check the
    // old references separately from the frontier for the next append.
    let mut end = Frontier::EMPTY;
    let mut origins = Origins::new();
    while !data.is_empty() {
        let start = data;
        let ((slot, first), left, mark) = end.line(&mut data, true, None)?;
        require(old.contains_key(&slot))?;
        origins.record(end, (slot, first), left)?;
        let record = &start[..start.len() - data.len()];
        // Native Undo may drop the last line blocks altogether. Preserve
        // each ID as an erase so the other writer can still append after it.
        if shared && shown && kept && incoming.is_empty() != current.is_empty() {
            let other = if incoming.is_empty() {
                &mut current
            } else {
                &mut incoming
            };
            retained(other, record, mark)?;
            let start = result.len();
            result.extend_from_slice(&record[..mark + 5]);
            erase(&mut result[start..], mark)?;
            continue;
        }
        let a = retained(&mut incoming, record, mark)?;
        let b = retained(&mut current, record, mark)?;
        result.extend_from_slice(if a != record { a } else { b });
    }
    // Keep the membership when the other writer added ink through it.
    // No new stroke may come from the side that removed the layer.
    require(
        (shown || (current.is_empty() && !incoming.is_empty()))
            && (kept || (incoming.is_empty() && !current.is_empty())),
    )?;
    require(
        result
            .len()
            .checked_add(current.len())?
            .checked_add(incoming.len() + 33)?
            <= 32 * 1024 * 1024,
    )?;
    result.extend_from_slice(current);
    let writer = |mut tail: &[u8], authors: &Authors| {
        let mut cursor = end;
        let mut author = None;
        while !tail.is_empty() {
            let (slot, _) = cursor.line(&mut tail, false, None)?.0;
            require(authors.contains_key(&slot) && *author.get_or_insert(slot) == slot)?;
        }
        let added = author.is_some_and(|slot| !old.contains_key(&slot));
        require(authors.len() == old.len() + usize::from(added))?;
        Some(author)
    };
    let peer = writer(current, &head)?.map(|slot| head[&slot]);
    // A UUIDv8 may identify a cloned pen. Let the scene merge compare its
    // full identity before appending anything to that author's strokes.
    require(peer.is_none_or(|name| name[7] >> 4 != 8))?;
    let Some(slot) = writer(incoming, &local)? else {
        return Some(result);
    };
    let uuid = local[&slot];
    require(peer != Some(uuid))?;
    let slots = align(&mut result, head, &local)?;
    while !incoming.is_empty() {
        end.line(&mut incoming, false, Some((&mut result, &slots)))?;
    }
    Some(result)
}

// IDs use a one-byte slot in the file, but the author UUID is the identity.
fn align<'a>(out: &mut Vec<u8>, mut head: Authors<'a>, other: &Authors<'a>) -> Option<[u8; 256]> {
    let mut slots = [0; 256];
    let mut extra = Vec::new();
    for (&id, &uuid) in other {
        let slot = if let Some((&slot, _)) = head.iter().find(|(_, v)| **v == uuid) {
            slot
        } else {
            let slot = (1..=u8::MAX).find(|s| !head.contains_key(s))?;
            head.insert(slot, uuid);
            extra.extend([25, 0, 0, 0, 0, 0, 1, 9, 1, 0x0c, 19, 0, 0, 0, 16]);
            extra.extend(uuid);
            extra.extend([slot, 0]);
            slot
        };
        slots[id as usize] = slot;
    }
    out.splice(HEADER.len()..HEADER.len(), extra);
    Some(slots)
}

fn erase(record: &mut [u8], mark: usize) -> Option<()> {
    require(record[mark..] == [0x54, 0, 0, 0, 0])?;
    record[..4].copy_from_slice(&((mark + 5 - 8) as u32).to_le_bytes());
    record[mark + 1] = 1;
    Some(())
}

type Range = std::ops::Range<usize>;

#[derive(PartialEq)]
enum Previous {
    Absent,
    Erased,
    Matching,
}

struct Edit {
    position: usize,
    mark: usize,
    previous: Previous,
}

// Keep additions intact until older versions have been checked for Undo
// and conflicting payloads.
pub(crate) struct Observation {
    prefix: Vec<u8>,
    records: Vec<u8>,
    order: Vec<(u32, Range)>,
    reorder: bool,
    edits: std::collections::BTreeMap<Id, Edit>,
}

/// A divergent tombstone can mean a stale erase, a restore or a different
/// operation using the same clock. Leave that decision to the full scene.
pub(crate) fn observe_from(base: &[u8], current: &[u8], incoming: &[u8]) -> Option<Observation> {
    use std::collections::HashMap;
    const LIMIT: usize = 32 << 20;
    require(current.len().max(incoming.len()) <= LIMIT)?;
    let (head, a) = scene(current)?;
    let (other, b) = scene(incoming)?;
    let (prefix, group, author) = layer(a, &head)?;
    let mut a = &a[prefix.len() + group.len()..];
    let (right, link, migrated) = layer(b, &other)?;
    // Migration ID is the first field after the block header and tag.
    require(
        head.get(&author) == other.get(&migrated)
            && group == link
            && prefix[..9] == right[..9]
            && prefix[10..] == right[10..],
    )?;
    let mut b = &b[right.len() + link.len()..];
    // An unchanged run can include moves and range tombstones. Keep its
    // bytes in place and index only the origins a later stroke can use.
    let mut common = Origins::new();
    let mut cursor = Frontier::EMPTY;
    while !a.is_empty() && !b.is_empty() {
        let mut tail = a;
        let ((slot, first), left, _) = cursor.line(&mut tail, true, None)?;
        let Some(rest) = b.strip_prefix(&a[..a.len() - tail.len()]) else {
            break;
        };
        if head.get(&slot) != other.get(&slot) {
            break;
        }
        require(head.contains_key(&slot))?;
        common.record(cursor, (slot, first), left)?;
        a = tail;
        b = rest;
    }
    let mut local = [0; 256];
    for &slot in head.keys() {
        local[slot as usize] = slot;
    }
    // Keep a single writer's native layout when it extended the page.
    // Repacking the author table alone would trigger another stock upload.
    let mut result;
    let remote =
        if a.is_empty() && !b.is_empty() && head.iter().all(|(k, v)| other.get(k) == Some(v)) {
            result = incoming[..incoming.len() - b.len()].to_vec();
            let mut slots = local;
            for &slot in other.keys() {
                slots[slot as usize] = slot;
            }
            slots
        } else {
            result = current[..current.len() - a.len()].to_vec();
            align(&mut result, head, &other)?
        };
    let mut positions = HashMap::<Id, (usize, bool)>::new();
    let mut records = Vec::new();
    let mut order = Vec::<(u32, std::ops::Range<usize>)>::new();
    let mut edits = std::collections::BTreeMap::new();
    let mut output = common.clocks;
    let mut reorder = false;
    for (mut data, slots, second) in [(a, local, false), (b, remote, true)] {
        let mut cursor = Frontier::EMPTY;
        let mut seen = common.clocks;
        let mapped = |(slot, clock): Id| {
            let author = slots[slot as usize];
            (author != 0).then_some((author, clock))
        };
        while !data.is_empty() {
            let start = records.len();
            let (item, left, mark) = cursor.line(&mut data, true, Some((&mut records, &slots)))?;
            let key = mapped(item)?;
            let clock = &mut seen[key.0 as usize];
            require(cursor.left == item && item.1 > left.1.max(*clock))?;
            *clock = item.1;
            if left != END && !common.ranges.contains_key(&mapped(left)?) {
                require(positions.get(&mapped(left)?)?.1 == second)?;
            }
            let range = start..records.len();
            if let Some((slot, seen)) = positions.get_mut(&key) {
                require(*seen != second)?;
                *seen = second;
                require(records[order[*slot].1.clone()] == records[range])?;
            } else {
                // A head-only tombstone stays intact. An incoming erase
                // without a matching ID needs the three-way policy.
                require(!second || range.len() > mark + 5)?;
                if second {
                    edits.insert(
                        key,
                        Edit {
                            position: order.len(),
                            mark,
                            previous: Previous::Absent,
                        },
                    );
                }
                let last = &mut output[key.0 as usize];
                reorder |= key.1 < *last;
                *last = key.1;
                positions.insert(key, (order.len(), second));
                order.push((item.1, range));
            }
        }
    }
    let mut page = Observation {
        prefix: result,
        records,
        order,
        reorder,
        edits,
    };
    // A checkpoint overlap needs either an exact comparison or an explicit
    // pending conflict. Never treat the checkpoint itself as an Undo.
    require(page.check(base) && page.edits.values().all(|e| e.previous == Previous::Absent))?;
    Some(page)
}

impl Observation {
    // Before checking Undo, an earlier observation must reproduce the
    // accepted page exactly, including its author slots and wire order.
    pub fn matches(&self, live: &[u8]) -> bool {
        !self.reorder && live.strip_prefix(self.prefix.as_slice()) == Some(self.records.as_slice())
    }

    pub fn exclude(&mut self, draft: &[u8]) -> Option<()> {
        self.verify(draft)?;
        self.edits.retain(|_, e| e.previous == Previous::Absent);
        Some(())
    }

    pub fn check(&mut self, previous: &[u8]) -> bool {
        self.verify(previous).is_some()
    }

    pub fn finish(mut self) -> Option<Vec<u8>> {
        for edit in self.edits.into_values() {
            let record = &mut self.order[edit.position].1;
            if edit.previous != Previous::Absent {
                // A historical tombstone alone has no pen data to compare.
                require(edit.previous == Previous::Matching)?;
                // An old line can still be the left origin of a new stroke.
                record.end = record.start + edit.mark + 5;
                erase(&mut self.records[record.clone()], edit.mark)?;
            }
        }
        let tail: usize = self.order.iter().map(|(_, r)| r.len()).sum();
        require(self.prefix.len() + tail <= 32 << 20)?;
        self.prefix.reserve(tail);
        // Each accepted left origin has a strictly smaller clock.
        if self.reorder {
            self.order.sort_by_key(|(clock, _)| *clock);
        }
        for (_, range) in self.order {
            self.prefix.extend_from_slice(&self.records[range]);
        }
        Some(self.prefix)
    }

    fn verify(&mut self, previous: &[u8]) -> Option<()> {
        let (head, _) = scene(&self.prefix)?;
        let (authors, data) = scene(previous)?;
        let (prefix, group, _) = layer(data, &authors)?;
        let mut data = &data[prefix.len() + group.len()..];
        let mut slots = [0; 256];
        for (id, uuid) in authors {
            if let Some((&slot, _)) = head.iter().find(|(_, v)| **v == uuid) {
                slots[id as usize] = slot;
            }
        }
        let mut mapped = Vec::new();
        let mut cursor = Frontier::EMPTY;
        while !data.is_empty() {
            let mut before = data;
            let ((author, clock), _, mark) = cursor.line(&mut data, true, None)?;
            let slot = slots[author as usize];
            let key = (slot, clock);
            let Some((_, edit)) = self.edits.range_mut(key..=(slot, cursor.left.1)).next() else {
                continue;
            };
            require(cursor.left.1 == clock && mark == edit.mark)?;
            mapped.clear();
            cursor.line(&mut before, true, Some((&mut mapped, &slots)))?;
            let line = &self.records[self.order[edit.position].1.clone()];
            let mut older = &mapped[..];
            retained(&mut older, line, mark)?;
            require(older.is_empty())?;
            if mapped.len() == line.len() {
                edit.previous = Previous::Matching;
            } else if edit.previous != Previous::Matching {
                edit.previous = Previous::Erased;
            }
        }
        Some(())
    }
}

mod native;
#[cfg(unix)]
pub(crate) use native::{appended_to, erased_new};
pub(crate) use native::{
    live_lines, merge as reconcile, merge_recording, moves, unused_aliases, uuid_string, Moves,
    Origin, Portable,
};

/// Legacy pages have no v6 image bindings. A malformed v6 page must not
/// silently bypass the check as legacy data.
pub(crate) fn images(ink: &[u8]) -> Option<Vec<String>> {
    if !ink.starts_with(b"reMarkable .lines file, version=6") {
        return Some(Vec::new());
    }
    native::images::bindings(ink)
}

pub(crate) fn images_bound(ink: &[u8], assets: &[String]) -> bool {
    images(ink).is_some_and(|files| files.iter().all(|file| assets.contains(file)))
}

/// Merge a complete scene. An observed tablet checkpoint may omit unchanged
/// records. Only an exact predecessor can prove an Undo by physical omission.
/// The caller must have verified each asset filename against its revision.
pub fn merge_scene(
    base: &[u8],
    incoming: &[u8],
    live: &[u8],
    observed: bool,
    verified: &[String],
) -> Option<Vec<u8>> {
    native::merge(
        base,
        incoming,
        live,
        if observed {
            Origin::Mirror
        } else {
            Origin::Writer
        },
        verified,
    )
}
