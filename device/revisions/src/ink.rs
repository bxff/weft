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
}

impl Frontier {
    fn line(
        &mut self,
        data: &mut &[u8],
        base: bool,
        output: Option<(&mut Vec<u8>, u8)>,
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
        if !(base && deleted > 0 && body.is_empty()) {
            tag(&mut body, 0x6c)?;
            require(deleted == 0 && number(&mut body)? as usize == body.len())?;
            pen(&mut body)?;
            let stamp_at = record.len() - body.len() + 1;
            let stamp = id(&mut body, 0x6f)?;
            // A move already in the common prefix refers back to older ink.
            if base && !body.is_empty() {
                let moved = id(&mut body, 0x7f)?;
                if moved.0 != item.0 || moved.1 >= item.1 {
                    return None;
                }
            }
            if !body.is_empty() || (stamp != item && stamp != (0, 1)) {
                return None;
            }
            if let Some((out, slot)) = output {
                let pos = out.len();
                out.extend_from_slice(record);
                out[pos + item_at] = slot;
                if left.0 == item.0 {
                    out[pos + left_at] = slot;
                }
                if stamp == item {
                    out[pos + stamp_at] = slot;
                }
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
    *data = data.strip_prefix(&[3, 0x14])?;
    require(matches!(number(data)?, 0..=5 | 7 | 12..=18 | 21 | 23))?;
    tag(data, 0x24)?;
    require(number(data)? <= 13)?;
    tag(data, 0x38)?;
    require(f64::from_le_bytes(data.split_off(..8)?.try_into().ok()?).is_finite())?;
    tag(data, 0x44)?;
    require(f32::from_bits(number(data)?).is_finite())?;
    tag(data, 0x5c)?;
    let points = field(data)?;
    require(!points.is_empty() && points.len().is_multiple_of(14))?;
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
fn layer<'a>(input: &'a [u8], authors: &Authors) -> Option<(&'a [u8], &'a [u8])> {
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
    let (prefix, group) = layer(scene_bytes, &old)?;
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
    let mut end = Frontier {
        left: END,
        clock: 13,
    };
    let mut seen = std::collections::HashSet::from([END]);
    let mut clocks = [13; 256];
    while !data.is_empty() {
        let start = data;
        let ((slot, first), left, mark) = end.line(&mut data, true, None)?;
        if !old.contains_key(&slot)
            || !seen.contains(&left)
            || first <= clocks[slot as usize].max(left.1)
        {
            return None;
        }
        clocks[slot as usize] = end.left.1;
        seen.insert(end.left);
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
            require(record[mark..].starts_with(&[0x54, 0, 0, 0, 0]))?;
            result.extend_from_slice(&((mark + 5 - 8) as u32).to_le_bytes());
            result.extend_from_slice(&record[4..mark]);
            result.extend_from_slice(&[0x54, 1, 0, 0, 0]);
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
    let Some(slot) = writer(incoming, &local)? else {
        return Some(result);
    };
    let uuid = local[&slot];
    require(peer != Some(uuid))?;
    let slot = if let Some((&slot, _)) = head.iter().find(|(_, v)| **v == uuid) {
        slot
    } else {
        let slot = (1..=u8::MAX).find(|s| !head.contains_key(s))?;
        // One v6 AuthorIds block, prepended before any reference to this slot.
        let mut author = vec![25, 0, 0, 0, 0, 0, 1, 9, 1, 0x0c, 19, 0, 0, 0, 16];
        author.extend(uuid);
        author.extend([slot, 0]);
        result.splice(HEADER.len()..HEADER.len(), author);
        slot
    };
    while !incoming.is_empty() {
        end.line(&mut incoming, false, Some((&mut result, slot)))?;
    }
    Some(result)
}
