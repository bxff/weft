//! Recognize two independent runs of pen strokes on an unchanged v6 layer.
//! Copy the live scene verbatim. Only the incoming writer's slot can change.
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
    ) -> Option<(u8, u32, Id)> {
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
        Some((item.0, item.1, left))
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
fn layer(mut data: &[u8], authors: &Authors) -> Option<Frontier> {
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
    let mut group = body(&mut data, 4, 1)?;
    require(id(&mut group, 0x1f)? == ROOT && id(&mut group, 0x2f)? == (0, 13))?;
    require(id(&mut group, 0x3f)? == END && id(&mut group, 0x4f)? == END)?;
    require(group == [0x54, 0, 0, 0, 0, 0x6c, 4, 0, 0, 0, 2, 0x2f, 0, 11])?;
    // A previous merge can leave siblings at the same origin. Check the
    // old references separately from the frontier for the next append.
    let mut end = Frontier {
        left: END,
        clock: 13,
    };
    let mut seen = std::collections::HashSet::from([END]);
    let mut clocks = [13; 256];
    while !data.is_empty() {
        let (slot, first, left) = end.line(&mut data, true, None)?;
        if !authors.contains_key(&slot)
            || !seen.contains(&left)
            || first <= clocks[slot as usize].max(left.1)
        {
            return None;
        }
        clocks[slot as usize] = end.left.1;
        seen.insert(end.left);
    }
    Some(end)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn merge_appends(base: &[u8], draft: &[u8], live: &[u8]) -> Option<Vec<u8>> {
    let (old, scene_bytes) = scene(base)?;
    let frontier = layer(scene_bytes, &old)?;
    let suffix = |bytes| {
        let (authors, scene) = scene(bytes)?;
        if !old.iter().all(|(k, v)| authors.get(k) == Some(v)) {
            return None;
        }
        let tail = scene.strip_prefix(scene_bytes)?;
        let mut end = frontier;
        let mut data = tail;
        let slot = end.line(&mut data, false, None)?.0;
        let author = *authors.get(&slot)?;
        if authors.len() != old.len() + usize::from(!old.contains_key(&slot)) {
            return None;
        }
        while !data.is_empty() {
            if end.line(&mut data, false, None)?.0 != slot {
                return None;
            }
        }
        Some((authors, author, tail))
    };
    let (head, peer, _) = suffix(live)?;
    let (_, writer, mut tail) = suffix(draft)?;
    if peer == writer || live.len().checked_add(tail.len() + 33)? > 32 * 1024 * 1024 {
        return None;
    }
    let mut result = HEADER.to_vec();
    let slot = if let Some((&slot, _)) = head.iter().find(|(_, uuid)| **uuid == writer) {
        slot
    } else {
        let slot = (1..=u8::MAX).find(|s| !head.contains_key(s))?;
        // One v6 AuthorIds block, prepended before any reference to this slot.
        result.extend([25, 0, 0, 0, 0, 0, 1, 9, 1, 0x0c, 19, 0, 0, 0, 16]);
        result.extend(writer);
        result.extend([slot, 0]);
        slot
    };
    result.extend(&live[HEADER.len()..]);
    let mut end = frontier;
    while !tail.is_empty() {
        end.line(&mut tail, false, Some((&mut result, slot)))?;
    }
    Some(result)
}
