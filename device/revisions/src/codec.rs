//! reMarkable page framing shared by the revision engine and browser codec.
//! A record's minimum reader controls compatibility. A newer current version
//! can add a header extension, optional fields or a completely opaque payload.

pub const HEADER: &[u8] = b"reMarkable .lines file, version=6          ";

/// Native UUIDs store their first three groups in little-endian order.
/// This permutation is its own inverse.
pub(crate) fn uuid_bytes(mut id: [u8; 16]) -> [u8; 16] {
    id[..4].reverse();
    id[4..6].reverse();
    id[6..8].reverse();
    id
}

/// Two clocks are reserved for the system's text anchors.
pub const CLOCK_LIMIT: u64 = (1 << 48) - 2;

/// Exclusive end of a scene item or text run. A live item occupies at least one clock.
pub fn clock_end(start: u64, span: u64) -> u64 {
    start.saturating_add(span.max(1))
}

/// Check the whole edit before registering an author or assigning any IDs.
pub fn reserve_clock(last: &mut u64, count: u64) -> Option<u64> {
    let first = last.checked_add(1)?;
    *last = last
        .checked_add(count)
        .filter(|&end| count > 0 && end < CLOCK_LIMIT)?;
    Some(first)
}

/// Slots are local to a page. Skip both declared and unresolved references.
pub fn next_author_slot(last: u16, occupied: impl Fn(u16) -> bool) -> Option<u16> {
    (last.checked_add(1)?..=u16::MAX).find(|&s| !occupied(s))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reader {
    PaperPro326,
    PaperPro329,
}

impl Reader {
    /// Body dispatch. Migration information (tag 0) precedes body records.
    pub fn supports(self, kind: u8, minimum: u8) -> bool {
        let supported = match kind {
            1 | 3 | 4 | 8 | 9 | 10 | 13 => 1,
            2 | 5 | 6 | 7 => 2,
            14 if self == Self::PaperPro329 => 3,
            14 => 2,
            15 if self == Self::PaperPro329 => 2,
            _ => 0,
        };
        minimum <= supported
    }

    pub(crate) fn accepts_header(self, [_, min, current, kind]: [u8; 4], leading: bool) -> bool {
        min <= current && (self.supports(kind, min) || (leading && kind == 0 && min == 1))
    }
}

/// Author tables and unfamiliar optional metadata can precede the leading
/// migration record. The first known non-table record ends this prelude.
pub fn prelude_frame(kind: u8, minimum: u8) -> bool {
    kind == 9 || (!matches!(kind, 0..=10 | 13..=15) && minimum == 0)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Block<'a> {
    /// Extension length, minimum reader, current version, block type.
    pub header: [u8; 4],
    pub extension: &'a [u8],
    pub payload: &'a [u8],
}

pub fn frame_header(data: &mut &[u8]) -> Option<(u32, [u8; 4])> {
    let fixed = data.split_off(..8)?;
    Some((
        u32::from_le_bytes(fixed[..4].try_into().ok()?),
        fixed[4..].try_into().ok()?,
    ))
}

pub fn read_frame<'a>(data: &mut &'a [u8]) -> Option<Block<'a>> {
    let mut rest = *data;
    let (size, header) = frame_header(&mut rest)?;
    let extension = rest.split_off(..header[0] as usize)?;
    let payload = rest.split_off(..size as usize)?;
    *data = rest;
    Some(Block {
        header,
        extension,
        payload,
    })
}

/// Read one frame, including the leading migration record when present.
pub fn read_block<'a>(data: &mut &'a [u8]) -> Option<Block<'a>> {
    let mut rest = *data;
    let block = read_frame(&mut rest)?;
    if !Reader::PaperPro329.accepts_header(block.header, true) {
        return None;
    }
    *data = rest;
    Some(block)
}

/// Both halves of every ID use canonical unsigned base-128. The widest
/// numeric field on the wire is a 48-bit clock, including reserved anchors.
#[inline]
pub fn read_var(data: &mut &[u8]) -> Option<u64> {
    read_unsigned::<48>(data)
}

#[inline]
pub(crate) fn read_unsigned<const BITS: u32>(data: &mut &[u8]) -> Option<u64> {
    let mut value = 0;
    for shift in (0..BITS).step_by(7) {
        let byte = *data.split_off_first()?;
        value |= u64::from(byte & 127) << shift;
        if byte < 128 {
            return (value < (1 << BITS) && (shift == 0 || byte != 0)).then_some(value);
        }
    }
    None
}

#[inline]
pub fn write_var(out: &mut Vec<u8>, mut value: u64) {
    while value >= 128 {
        out.push(value as u8 | 128);
        value >>= 7;
    }
    out.push(value as u8);
}

#[cfg(target_arch = "wasm32")]
#[path = "codec/abi.rs"]
mod abi;
#[path = "codec/page.rs"]
mod page;
pub use page::tablet_text_compatible;
pub use page::{
    decode_page, decode_text_value, encode_page, encode_text_value, scene_stamps, Fields,
};

pub fn read_id(data: &mut &[u8]) -> Option<(u16, u64)> {
    Some((u16::try_from(read_var(data)?).ok()?, read_var(data)?))
}

/// Field 5 inside an image value identifies the first placement of a moved
/// image. It is distinct from field 5 outside the value (deletion length).
pub fn image_origin(extra: &mut &[u8]) -> Result<Option<(u16, u64)>, &'static str> {
    if !extra.starts_with(&[0x5f]) {
        return Ok(None);
    }
    let mut rest = &extra[1..];
    let id = read_id(&mut rest).ok_or("Malformed image move origin")?;
    if rest.first() == Some(&0x5f) {
        return Err("Ambiguous image move origin");
    }
    *extra = rest;
    // An explicitly stored end marker denotes an unlinked placement.
    Ok((id != (0, 0)).then_some(id))
}

/// Return the original vertex indices of the four texture corners in
/// top-left, top-right, bottom-right, bottom-left order. Paper Pro 3.29
/// accepts either diagonal, any winding and reflected placements. It
/// reconstructs an affine rectangle, not an arbitrary UV crop or mesh.
/// This is an editing check. Decoding must preserve other layouts too.
pub fn image_corners(vertices: &[f32; 16], indices: &[u32; 6]) -> Option<[usize; 4]> {
    fn bit(value: f32) -> Option<usize> {
        if value.abs() <= 0.01 {
            Some(0)
        } else {
            ((value - 1.).abs() <= 0.01).then_some(1)
        }
    }
    if !vertices.iter().all(|v| v.is_finite()) {
        return None;
    }
    let mut corners = [usize::MAX; 4];
    for (i, xyuv) in vertices.chunks_exact(4).enumerate() {
        let (u, v) = (bit(xyuv[2])?, bit(xyuv[3])?);
        let slot = &mut corners[if v == 0 { u } else { 3 - u }];
        if *slot != usize::MAX {
            return None;
        }
        *slot = i;
    }
    // In each pair of triangles, the two omitted vertices must be opposite.
    let mut masks = [0_u8; 2];
    for (t, &index) in indices.iter().enumerate() {
        let corner = corners.iter().position(|&i| i == index as usize)?;
        masks[t / 3] |= 1 << corner;
    }
    masks.sort_unstable();
    if !matches!(masks, [7, 13] | [11, 14]) {
        return None;
    }
    let [a, b, c, d] = corners.map(|i| [vertices[i * 4], vertices[i * 4 + 1]]);
    let x = [b[0] - a[0], b[1] - a[1]];
    let y = [c[0] - b[0], c[1] - b[1]];
    let dx = (d[0] - c[0]) + x[0];
    let dy = (d[1] - c[1]) + x[1];
    let w = x[0].hypot(x[1]);
    let h = y[0].hypot(y[1]);
    let cosine = (x[0] / w) * (y[0] / h) + (x[1] / w) * (y[1] / h);
    (dx * dx + dy * dy <= 0.01 && cosine.abs() <= 0.01).then_some(corners)
}

pub(crate) const TEXT_BUFFER: usize = 8192;

/// Check interior UTF-8 decoder boundaries. An original signature can
/// precede the text. New leading markers are refused by the edit path.
pub fn continued_bytes(prefix: usize, text: &str) -> Option<usize> {
    let first = if prefix == 0 {
        TEXT_BUFFER
    } else {
        (TEXT_BUFFER - prefix % TEXT_BUFFER) % TEXT_BUFFER
    };
    for next in (first..text.len()).step_by(TEXT_BUFFER) {
        if text.get(next..)?.starts_with('\u{feff}') {
            return None;
        }
    }
    prefix.checked_add(text.len())
}

/// The initial UTF-8 signature disappears on the first native save.
/// Both the original bytes and the saved text must survive a fresh read.
pub fn safe_literal(bytes: &[u8]) -> bool {
    std::str::from_utf8(bytes).is_ok_and(|raw| {
        continued_bytes(0, raw).is_some()
            && raw
                .strip_prefix('\u{feff}')
                .is_none_or(|v| continued_bytes(0, v).is_some())
    })
}

/// Paper Pro decodes each 8 KiB of a literal with a fresh UTF-8 decoder.
/// End a new run on a scalar boundary and never expose an interior BOM
/// to a fresh decoder. Positions and the preceding span count UTF-16 units.
pub fn text_spans(mut text: &str, preceding: usize) -> Result<(bool, Vec<usize>), &'static str> {
    const UNSAFE: &str = "The tablet would drop U+FEFF at the start of this text run";
    if text.starts_with('\u{feff}') {
        return Err(UNSAFE);
    }
    // The native writer can concatenate a predecessor with consecutive
    // clocks. Leave a gap if its UTF-8 size could cross the first boundary.
    let gap =
        preceding != 0 && preceding.saturating_mul(3).saturating_add(text.len()) > TEXT_BUFFER;
    let mut lengths = Vec::new();
    while !text.is_empty() {
        let mut end = text.floor_char_boundary(TEXT_BUFFER);
        while text[end..].starts_with('\u{feff}') {
            end = text.floor_char_boundary(end - 1);
            if end == 0 {
                return Err(UNSAFE);
            }
        }
        lengths.push(text[..end].encode_utf16().count());
        text = &text[end..];
    }
    Ok((gap, lengths))
}

#[path = "codec/roots.rs"]
pub mod roots;

#[path = "codec/style.rs"]
pub mod style;

/// Inspect the fixed page header without approving, rejecting or interpreting
/// any individual record. Capture may need to retain a future version.
pub fn page_version(bytes: &[u8]) -> Option<u8> {
    let header = bytes.get(..HEADER.len())?;
    let field = header.strip_prefix(b"reMarkable .lines file, version=")?;
    let digits = field.iter().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 || field[0] == b'0' || !field[digits..].iter().all(|b| *b == b' ') {
        return None;
    }
    std::str::from_utf8(&field[..digits]).ok()?.parse().ok()
}

#[path = "codec/legacy.rs"]
mod legacy;
pub use legacy::{convert_legacy, split_lines, PageGeometry};

#[cfg(unix)]
#[path = "codec/import.rs"]
mod import;
#[cfg(unix)]
pub use import::import_lines;
