//! One bidirectional description of v6 records. Browser records are mutable
//! JS objects. Exchange their numeric fields in one contiguous buffer (all
//! IDs fit losslessly in f64) and strings / byte arrays in a second buffer.
//! Neither JS nor the native caller needs to interpret the wire layout.

use super::{read_frame, read_var, write_var, Reader, HEADER};
use std::collections::BTreeSet;

type Result<T> = std::result::Result<T, &'static str>;
const INVALID: &str = "Invalid native field";
const LEFTOVER: &str = "Native subblock leftover";
const OVERFLOW: &str = "Native field exceeds its record";
const UNSUPPORTED: &str = "Unsupported native block version (unrecognized or unreadable raw block)";
const MAX_CLOCK: u64 = (1 << 48) - 1;

#[derive(Default, Debug)]
pub struct Fields {
    pub numbers: Vec<f64>,
    pub bytes: Vec<u8>,
}

impl Fields {
    pub fn clear(&mut self) {
        self.numbers.clear();
        self.bytes.clear();
    }

    pub(super) fn blob(&mut self, bytes: &[u8]) {
        self.numbers.push(bytes.len() as f64);
        self.bytes.extend(bytes);
    }

    pub(super) fn record(&mut self, kind: u8, min: u8, current: u8) {
        self.numbers
            .extend([kind as f64, min as f64, current as f64, 0., 0.]);
    }

    // New records have no header extensions or trailing fields.
    fn plain(&mut self, kind: u8, min: u8, current: u8, fields: &[f64]) {
        self.record(kind, min, current);
        self.numbers.extend(fields);
        self.blob(&[]);
    }

    /// New pages, including the virtual first annotation of a PDF or EPUB,
    /// share the same registration, migration identity and system layer.
    pub(crate) fn blank(&mut self, names: &[[u8; 16]], migration: Option<([u8; 4], &[u8])>) {
        self.clear();
        self.record(9, 0, 0);
        self.numbers.push(names.len() as f64);
        for (i, name) in names.iter().enumerate() {
            self.numbers.push((i + 1) as f64);
            self.bytes.extend(name);
        }
        self.blob(&[]);

        if let Some(([_, min, current, tag], flags)) = migration {
            // Restoring a first annotation must retain its source migration
            // flags byte for byte, including fields a newer reader added.
            self.numbers
                .extend([tag as f64, min as f64, current as f64, 0., 1.]);
            self.numbers.push((3 + flags.len()) as f64);
            self.bytes.extend([0x1f, 1, 1]);
            self.bytes.extend(flags);
            self.blob(&[]);
        } else {
            self.plain(0, 1, 1, &[1., 1., 1., 1., 0.]); // migration 1:1, device, current
        }
        self.plain(10, 0, 1, &[1., 0., 0., 0., 1., 0.]); // one load
        self.layer((0., 11.), (0., 0.), true);
    }

    fn node(&mut self, slot: f64, id: f64, stamp: f64, name: &[u8]) {
        // The name is stamped independently. Visibility defaults to true.
        self.plain(
            2,
            1,
            2,
            &[slot, id, slot, stamp, name.len() as f64, 0., 0., 1., 0.],
        );
        self.bytes.extend(name);
    }

    /// Consecutive IDs name the layer, its label, its membership and, for
    /// an added layer, the selected-layer register. The SDK supplies the
    /// mutable label value without converting a JS string before save.
    pub(crate) fn layer(&mut self, (slot, id): (f64, f64), left: (f64, f64), initial: bool) {
        self.plain(1, 1, 1, &[slot, id, 0., 0., 1., 0., 1.]);
        if initial {
            self.node(0., 1., 0., b"");
        }
        self.node(slot, id, id + 1., if initial { b"Layer 1" } else { b"" });
        self.record(4, 1, 1);
        self.numbers.extend([0., 1., slot, id + 2.]); // parent, item ID
        self.numbers.extend([left.0, left.1, 0., 0.]); // adjacent origins
        self.numbers.extend([0., 1., slot, id]); // live membership and target
        self.blob(&[]);
        self.blob(&[]);
        if !initial {
            self.plain(13, 0, 1, &[slot, id + 3., slot, id, 0., 0., 0.]);
        }
    }
}

/// Version 2 has two floats followed by four bounded integer channels.
/// Preserve the browser reader's distinction between partial and invalid
/// records even when the caller won't need the individual points.
#[inline]
pub fn check_samples(bytes: &[u8]) -> Result<f32> {
    if !bytes.len().is_multiple_of(14) {
        return Err(LEFTOVER);
    }
    let mut bottom = f32::MIN;
    for sample in bytes.chunks_exact(14) {
        let x = f32::from_le_bytes(sample[..4].try_into().unwrap());
        let y = f32::from_le_bytes(sample[4..8].try_into().unwrap());
        if !x.is_finite() || !y.is_finite() {
            return Err(INVALID);
        }
        if y > bottom {
            bottom = y;
        }
    }
    Ok(bottom)
}

pub fn unpack_samples(bytes: &[u8], output: &mut Fields) -> Result<()> {
    output.clear();
    Stream::<true> {
        input: bytes,
        numbers: &[],
        output,
    }
    .points(2)
}

/// Decode the complete page before exposing any records. A newer required
/// version invalidates the page, even if some earlier records were readable.
pub fn decode_page(input: &[u8], reader: Reader, strict: bool, result: &mut Fields) -> Result<()> {
    decode_records(input, reader, strict, false, result)
}

pub fn decode_records(
    input: &[u8],
    reader: Reader,
    strict: bool,
    defer_points: bool,
    result: &mut Fields,
) -> Result<()> {
    result.clear();
    let mut bytes = input
        .strip_prefix(HEADER)
        .ok_or("Invalid or unsupported .rm page header")?;
    let mut prelude = true;
    while !bytes.is_empty() {
        if bytes.len() < 8 {
            if !strict {
                break;
            }
            result.clear();
            return Err("Incomplete native block header");
        }
        let Some(block) = read_frame(&mut bytes) else {
            result.clear();
            return Err("Incomplete native block header extension or payload");
        };
        let [_, min, current, kind] = block.header;
        let migration = prelude && kind == 0;
        if !reader.accepts_header(block.header, prelude) {
            result.clear();
            return Err(match kind {
                14 => "unsupported native image registry version",
                15 => "unsupported native image placement version",
                _ => UNSUPPORTED,
            });
        }
        prelude &= super::prelude_frame(kind, min);
        result
            .numbers
            .extend([kind as f64, min as f64, current as f64]);
        result.blob(block.extension);
        let values = result.numbers.len();
        let blobs = result.bytes.len();
        result.numbers.push(0.);
        let mut page = Stream::<true> {
            input: block.payload,
            numbers: &[],
            output: result,
        };
        let body = if (kind == 0 && !migration) || (reader == Reader::PaperPro326 && kind == 15) {
            Err(INVALID)
        } else {
            page.body(kind, current, defer_points)
        };
        if let Err(error) = body {
            // A bounded but unfamiliar value is safe to copy verbatim.
            // Do not expose a partly parsed sequence item or a partial table.
            result.numbers.truncate(values);
            result.bytes.truncate(blobs);
            result.numbers.push(if error == LEFTOVER { 2. } else { 1. });
            result.blob(block.payload);
            result.blob(&[]);
        } else {
            page.tail()?;
        }
    }
    Ok(())
}

pub fn encode_page(model: &Fields, result: &mut Fields) -> Result<()> {
    result.clear();
    result.bytes.extend(HEADER);
    encode_records(model, result)
}

pub(super) fn encode_records(model: &Fields, result: &mut Fields) -> Result<()> {
    let mut page = Stream::<false> {
        input: &model.bytes,
        numbers: &model.numbers,
        output: result,
    };
    while !page.numbers.is_empty() {
        let kind = page.uint(0, 255)? as u8;
        let min = page.uint(0, 255)? as u8;
        let current = page.uint(0, 255)? as u8;
        let ext = page.blob(0)?;
        let size = u8::try_from(ext.len()).map_err(|_| "Native block header extension too long")?;
        let start = page.output.bytes.len();
        page.output
            .bytes
            .extend([0, 0, 0, 0, size, min, current, kind]);
        page.output.bytes.extend(ext);
        if page.uint(0, 2)? > 0 {
            page.tail()?;
        } else {
            page.body(kind, current, false)?;
        }
        page.tail()?;
        page.fill_size(start, 4 + ext.len())?;
    }
    if !page.input.is_empty() {
        return Err(LEFTOVER);
    }
    Ok(())
}

/// The public tagged-stream API also exposes individual text value bodies.
pub fn decode_text_value(input: &[u8], output: &mut Fields) -> Result<()> {
    output.clear();
    let mut stream = Stream::<true> {
        input,
        numbers: &[],
        output,
    };
    stream.text_value(false)?;
    if !stream.input.is_empty() {
        return Err(LEFTOVER);
    }
    Ok(())
}

pub fn encode_text_value(input: &[u8], format: Option<u32>, output: &mut Fields) -> Result<()> {
    output.clear();
    let mut numbers = vec![input.len() as f64, format.is_some() as u8 as f64];
    if let Some(code) = format {
        numbers.push(code as f64);
    }
    numbers.push(0.); // no retained wire value
    Stream::<false> {
        input,
        numbers: &numbers,
        output,
    }
    .text_value(false)
}

const TEXT_SPLIT: &str = "Unsafe native text split";

/// For a column with unresolved layout, only reject proven character
/// damage in an individual literal. Keep unrecognized fields opaque.
pub fn tablet_text_compatible(page: &[u8]) -> bool {
    let Some(mut data) = page.strip_prefix(HEADER) else {
        return false;
    };
    let mut output = Fields::default();
    while !data.is_empty() {
        let Some(block) = read_frame(&mut data) else {
            return false;
        };
        if block.header[3] != 7 || block.payload.len() <= super::TEXT_BUFFER {
            continue;
        }
        output.clear();
        let mut root = Stream::<true> {
            input: block.payload,
            numbers: &[],
            output: &mut output,
        };
        if root.text(true) == Err(TEXT_SPLIT) {
            return false;
        }
    }
    true
}

/// Scene metadata after the original paper size remains in the SDK's
/// extraData buffer. Account for its clocks without dropping future fields.
pub fn scene_stamps(input: &[u8]) -> Result<Vec<(u16, u64)>> {
    Stream::<true> {
        input,
        numbers: &[],
        output: &mut Fields::default(),
    }
    .scene_metadata()
}

pub(super) fn scene_defaults(width: f64, height: f64) -> Result<Vec<u8>> {
    let numbers = [
        1.,
        0.,
        0.,
        0.,
        0.,
        0.,
        0., // empty camera rectangle
        1.,
        width,
        height, // legacy canvas size
        1.,
        0.,
        0.,
        width,
        height, // stamped canvas size
        1.,
        0.,
        0.,
        u32::MAX as f64, // unset orientation
    ];
    let mut output = Fields::default();
    Stream::<false> {
        input: &[],
        numbers: &numbers,
        output: &mut output,
    }
    .scene_metadata()?;
    Ok(output.bytes)
}

enum Register {
    Boolean,
    Byte,
    Float,
    Id,
    String,
    Bytes,
    Dimensions(u8),
    Orientation,
}

// The const parameter specializes this traversal to either reading a page
// into fields, or emitting a page from fields. Tags, lengths, scalar widths
// and optionality are specified once.
struct Stream<'a, const READ: bool> {
    input: &'a [u8],
    numbers: &'a [f64],
    output: &'a mut Fields,
}

impl<'a, const READ: bool> Stream<'a, READ> {
    #[inline]
    fn number(&mut self, decoded: f64) -> Result<f64> {
        let value = if READ {
            self.output.numbers.push(decoded);
            decoded
        } else {
            *self.numbers.split_off_first().ok_or(OVERFLOW)?
        };
        if value.is_finite() {
            Ok(value)
        } else {
            Err(INVALID)
        }
    }

    #[inline]
    fn uint(&mut self, decoded: u64, max: u64) -> Result<u64> {
        let v = self.number(decoded as f64)?;
        let n = v as u64;
        if n > max || v != n as f64 {
            Err(INVALID)
        } else {
            Ok(n)
        }
    }

    #[inline]
    fn blob(&mut self, length: usize) -> Result<&'a [u8]> {
        let n = self.uint(length as u64, u32::MAX as u64)?;
        let bytes = self.input.split_off(..n as usize).ok_or(OVERFLOW)?;
        if READ {
            self.output.bytes.extend(bytes);
        }
        Ok(bytes)
    }

    #[inline]
    fn tail(&mut self) -> Result<usize> {
        let bytes = self.blob(self.input.len())?;
        if !READ {
            self.output.bytes.extend(bytes);
        }
        Ok(bytes.len())
    }

    #[inline]
    fn read<const N: usize>(&mut self) -> Result<[u8; N]> {
        self.input
            .split_off(..N)
            .ok_or(OVERFLOW)?
            .try_into()
            .map_err(|_| INVALID)
    }

    #[inline]
    fn literal(&mut self, value: u8) -> Result<()> {
        if READ {
            if self.input.split_off_first() != Some(&value) {
                return Err(INVALID);
            }
        } else {
            self.output.bytes.push(value);
        }
        Ok(())
    }

    // Known tags use one or two bytes.
    #[inline]
    fn tag(&mut self, tag: u8) -> Result<()> {
        self.literal(tag)?;
        if tag >= 128 {
            self.literal(1)?;
        }
        Ok(())
    }

    #[inline]
    fn has(&mut self, tag: u8) -> Result<bool> {
        let present =
            self.input.first() == Some(&tag) && (tag < 128 || self.input.get(1) == Some(&1));
        Ok(self.uint(present as u64, 1)? != 0)
    }

    #[inline]
    fn var(&mut self, max: u64) -> Result<u64> {
        let decoded = if READ {
            read_var(&mut self.input).ok_or(INVALID)?
        } else {
            0
        };
        let n = self.uint(decoded, max)?;
        if !READ {
            write_var(&mut self.output.bytes, n);
        }
        Ok(n)
    }

    fn count(&mut self) -> Result<usize> {
        let n = self.var(u32::MAX as u64)? as usize;
        // Each counted element must consume at least one byte or field.
        if n > if READ {
            self.input.len()
        } else {
            self.numbers.len()
        } {
            return Err(OVERFLOW);
        }
        Ok(n)
    }

    #[inline]
    fn id(&mut self, tag: u8) -> Result<(u16, u64)> {
        if tag != 0 {
            self.tag(tag)?;
        }
        let slot = self.var(u16::MAX as u64)?;
        let clock = self.var(MAX_CLOCK)?;
        Ok((slot as u16, clock))
    }

    #[inline]
    fn integer<const N: usize>(&mut self, max: u64) -> Result<u64> {
        let mut data = [0; 8];
        if READ {
            data[..N].copy_from_slice(&self.read::<N>()?);
        }
        let n = self.uint(u64::from_le_bytes(data), max)?;
        if !READ {
            self.output.bytes.extend(&n.to_le_bytes()[..N]);
        }
        Ok(n)
    }

    #[inline]
    fn int(&mut self, tag: u8) -> Result<()> {
        if tag != 0 {
            self.tag(tag)?;
        }
        self.integer::<4>(u32::MAX as u64)?;
        Ok(())
    }

    #[inline]
    fn boolean(&mut self, tag: u8) -> Result<()> {
        self.tag(tag)?;
        self.integer::<1>(1)?;
        Ok(())
    }

    #[inline]
    fn float(&mut self) -> Result<()> {
        let value = if READ {
            f32::from_le_bytes(self.read()?)
        } else {
            0.
        };
        let value = self.number(value as f64)? as f32;
        if !value.is_finite() {
            return Err(INVALID);
        }
        if !READ {
            self.output.bytes.extend(value.to_le_bytes());
        }
        Ok(())
    }

    #[inline]
    fn double(&mut self) -> Result<()> {
        let value = if READ {
            f64::from_le_bytes(self.read()?)
        } else {
            0.
        };
        let value = self.number(value)?;
        if !READ {
            self.output.bytes.extend(value.to_le_bytes());
        }
        Ok(())
    }

    fn fill_size(&mut self, at: usize, header: usize) -> Result<()> {
        let bytes = &mut self.output.bytes;
        let size = u32::try_from(bytes.len() - at - 4 - header).map_err(|_| OVERFLOW)?;
        bytes[at..at + 4].copy_from_slice(&size.to_le_bytes());
        Ok(())
    }

    #[inline]
    fn sub(&mut self, tag: u8, body: impl FnOnce(&mut Self) -> Result<()>) -> Result<()> {
        self.tag(tag)?;
        if READ {
            let size = u32::from_le_bytes(self.read()?) as usize;
            let field = self.input.split_off(..size).ok_or(OVERFLOW)?;
            let rest = std::mem::replace(&mut self.input, field);
            body(self)?;
            if !self.input.is_empty() {
                return Err(LEFTOVER);
            }
            self.input = rest;
        } else {
            let start = self.output.bytes.len();
            self.output.bytes.extend([0; 4]);
            body(self)?;
            self.fill_size(start, 0)?;
        }
        Ok(())
    }

    fn string(&mut self) -> Result<&'a [u8]> {
        let n = if READ {
            let len = super::read_unsigned::<32>(&mut self.input).ok_or(INVALID)? as usize;
            self.literal(1)?;
            len
        } else {
            0
        };
        let bytes = self.blob(n)?;
        std::str::from_utf8(bytes).map_err(|_| INVALID)?;
        if !READ {
            write_var(&mut self.output.bytes, bytes.len() as u64);
            self.literal(1)?;
            self.output.bytes.extend(bytes);
        }
        Ok(bytes)
    }

    fn lww(&mut self, tag: u8, field: Register) -> Result<(u16, u64)> {
        let mut stamp = (0, 0);
        self.sub(tag, |s| {
            stamp = s.id(0x1f)?;
            match field {
                Register::Boolean => s.boolean(0x21)?,
                Register::Byte => {
                    s.tag(0x21)?;
                    s.integer::<1>(255)?;
                }
                Register::Float => {
                    s.tag(0x24)?;
                    s.float()?;
                }
                Register::Id => {
                    s.id(0x2f)?;
                }
                Register::String => s.sub(0x2c, |s| s.string().map(drop))?,
                Register::Bytes => s.sub(0x2c, |s| s.tail().map(drop))?,
                Register::Dimensions(count) => s.sub(0x2c, |s| {
                    for _ in 0..count {
                        s.double()?;
                    }
                    Ok(())
                })?,
                Register::Orientation => s.sub(0x2c, |s| s.var(u32::MAX as u64).map(drop))?,
            }
            Ok(())
        })?;
        Ok(stamp)
    }

    fn scene_metadata(&mut self) -> Result<Vec<(u16, u64)>> {
        let mut stamps = Vec::new();
        if self.has(0x6c)? {
            stamps.push(self.lww(0x6c, Register::Dimensions(4))?);
        }
        if self.has(0x7c)? {
            self.sub(0x7c, |s| {
                s.double()?;
                s.double()
            })?;
        }
        if self.has(0x8c)? {
            stamps.push(self.lww(0x8c, Register::Dimensions(2))?);
        }
        if self.has(0x9c)? {
            stamps.push(self.lww(0x9c, Register::Orientation)?);
        }
        Ok(stamps)
    }

    fn body(&mut self, tag: u8, version: u8, defer_points: bool) -> Result<()> {
        match tag {
            0 => {
                self.id(0x1f)?;
                self.boolean(0x21)?;
                if self.has(0x31)? {
                    self.boolean(0x31)?;
                }
            }
            1 => {
                self.id(0x1f)?;
                self.id(0x2f)?;
                self.boolean(0x31)?;
                self.sub(0x4c, |s| s.id(0x1f).map(drop))?;
            }
            2 => {
                self.id(0x1f)?;
                self.lww(0x2c, Register::String)?;
                self.lww(0x3c, Register::Boolean)?;
                if self.has(0x7c)? {
                    self.lww(0x7c, Register::Id)?;
                    self.lww(0x8c, Register::Byte)?;
                    self.lww(0x9c, Register::Float)?;
                    self.lww(0xac, Register::Float)?;
                }
            }
            3..=6 | 8 | 15 => {
                self.id(0x1f)?;
                self.links()?;
                if self.has(0x6c)? {
                    self.sub(0x6c, |s| s.item(tag, version, defer_points))?;
                }
            }
            7 => self.text(false)?,
            9 => {
                let mut slots = BTreeSet::new();
                for _ in 0..self.count()? {
                    self.sub(0x0c, |s| {
                        s.literal(16)?;
                        s.uuid()?;
                        if !slots.insert(s.integer::<2>(65535)?) {
                            return Err(INVALID);
                        }
                        Ok(())
                    })?;
                }
            }
            10 => {
                self.int(0x14)?;
                self.int(0x24)?;
                self.int(0x34)?;
                self.int(0x44)?;
                if self.has(0x54)? {
                    self.int(0x54)?;
                }
            }
            13 => {
                self.lww(0x1c, Register::Id)?;
                for tag in [0x2c, 0x3c] {
                    if self.has(tag)? {
                        self.lww(tag, Register::Boolean)?;
                    }
                }
                if self.has(0x5c)? {
                    self.sub(0x5c, |s| {
                        s.int(0)?;
                        s.int(0)
                    })?;
                }
            }
            14 => self.sub(0x1c, |s| {
                for _ in 0..s.count()? {
                    s.sub(0x0c, |s| {
                        s.uuid()?;
                        s.lww(0x1c, Register::String)?;
                        s.lww(0x2c, Register::Bytes).map(drop)
                    })?;
                }
                Ok(())
            })?,
            _ => return Err(INVALID),
        }
        Ok(())
    }

    fn uuid(&mut self) -> Result<()> {
        let id = self.input.split_off(..16).ok_or(OVERFLOW)?;
        self.output.bytes.extend(id);
        Ok(())
    }

    fn links(&mut self) -> Result<()> {
        self.id(0x2f)?;
        self.id(0x3f)?;
        self.id(0x4f)?;
        self.int(0x54)
    }

    fn item(&mut self, tag: u8, version: u8, defer_points: bool) -> Result<()> {
        match tag {
            3 => {
                self.literal(1)?;
                if self.has(0x24)? {
                    self.int(0x24)?;
                }
                if self.has(0x34)? {
                    self.int(0x34)?;
                }
                self.int(0x44)?;
                self.sub(0x5c, |s| s.string().map(drop))?;
                self.sub(0x6c, |s| {
                    for _ in 0..s.count()? {
                        for _ in 0..4 {
                            s.double()?;
                        }
                    }
                    Ok(())
                })?;
            }
            4 => {
                self.literal(2)?;
                self.id(0x2f)?;
            }
            5 => {
                self.literal(3)?;
                self.int(0x14)?;
                self.int(0x24)?;
                self.tag(0x38)?;
                self.double()?;
                self.tag(0x44)?;
                self.float()?;
                self.sub(0x5c, |s| {
                    // The negative count is a private Fields tag, never
                    // written to a file. All other fields, including the
                    // move origin and trailing bytes, use the usual codec.
                    if version >= 2
                        && (if READ {
                            defer_points
                        } else {
                            s.numbers.first() == Some(&-1.)
                        })
                    {
                        s.number(-1.)?;
                        let bytes = s.blob(s.input.len())?;
                        // Keep the extent alongside the private sample blob.
                        // It cannot change a file or override its coordinates.
                        let bottom = f64::from(check_samples(bytes)?);
                        if s.number(bottom)? != bottom {
                            return Err(INVALID);
                        }
                        if !READ {
                            s.output.bytes.extend(bytes);
                        }
                        Ok(())
                    } else {
                        s.points(version)
                    }
                })?;
                self.id(0x6f)?;
                if self.has(0x7f)? {
                    self.id(0x7f)?;
                }
            }
            6 | 8 => {
                // The discriminator belongs to the opaque value.
                if self.tail()? == 0 {
                    return Err(INVALID);
                }
                return Ok(());
            }
            15 => {
                self.literal(7)?;
                self.lww(0x1c, Register::Bytes)?;
                self.id(0x2f)?;
                self.sub(0x3c, |s| {
                    for _ in 0..s.count()? {
                        s.float()?;
                    }
                    Ok(())
                })?;
                self.sub(0x4c, |s| {
                    for _ in 0..s.count()? {
                        s.int(0)?;
                    }
                    Ok(())
                })?;
                if READ {
                    super::image_origin(&mut &*self.input)?;
                }
            }
            _ => return Err(INVALID),
        }
        self.tail()?;
        Ok(())
    }

    fn points(&mut self, version: u8) -> Result<()> {
        let stride = if version == 1 { 24 } else { 14 };
        let count = self.uint((self.input.len() / stride) as u64, u32::MAX as u64)? as usize;
        if READ && !self.input.len().is_multiple_of(stride) {
            return Err(LEFTOVER);
        }
        if !READ && count > self.numbers.len() / 6 {
            return Err(OVERFLOW);
        }
        if READ {
            self.output.numbers.reserve(count * 6);
        }
        for _ in 0..count {
            self.float()?;
            self.float()?;
            if version == 1 {
                use std::f64::consts::TAU;
                // Always bind x, y, speed, width, direction, pressure.
                // The first v6 layout put direction before width.
                if READ {
                    let [speed, angle, width, pressure] = [
                        f32::from_le_bytes(self.read()?) as f64,
                        f32::from_le_bytes(self.read()?) as f64,
                        f32::from_le_bytes(self.read()?) as f64,
                        f32::from_le_bytes(self.read()?) as f64,
                    ];
                    self.number(speed * 4.)?;
                    self.number(width * 4.)?;
                    self.number(255. * angle / TAU)?;
                    self.number(pressure * 255.)?;
                } else {
                    let speed = self.number(0.)? / 4.;
                    let width = self.number(0.)? / 4.;
                    let angle = self.number(0.)? * TAU / 255.;
                    let pressure = self.number(0.)? / 255.;
                    for x in [speed, angle, width, pressure] {
                        let x = x as f32;
                        if !x.is_finite() {
                            return Err(INVALID);
                        }
                        self.output.bytes.extend(x.to_le_bytes());
                    }
                }
            } else if READ {
                self.integer::<2>(65535)?;
                self.integer::<2>(65535)?;
                self.integer::<1>(255)?;
                self.integer::<1>(255)?;
            } else {
                // Historically browser drawing tools supplied fractional packed
                // widths. Match DataView integer conversion on these samples.
                for _ in 0..2 {
                    let value = self.number(0.)?;
                    if !(0.0..65536.).contains(&value) {
                        return Err(INVALID);
                    }
                    self.output.bytes.extend((value as u16).to_le_bytes());
                }
                for _ in 0..2 {
                    let value = self.number(0.)?;
                    if !(0.0..256.).contains(&value) {
                        return Err(INVALID);
                    }
                    self.output.bytes.push(value as u8);
                }
            }
        }
        Ok(())
    }

    fn text(&mut self, checking: bool) -> Result<()> {
        self.id(0x1f)?;
        self.sub(0x2c, |s| {
            s.sub(0x1c, |s| {
                s.sub(0x1c, |s| {
                    for _ in 0..s.count()? {
                        s.sub(0x0c, |s| {
                            let row = s.text_row(checking);
                            if READ && checking {
                                // Skip an unknown row within its declared length.
                                // A later known literal can still be unsafe.
                                s.input = &[];
                                s.output.clear();
                                if row != Err(TEXT_SPLIT) {
                                    return Ok(());
                                }
                            }
                            row
                        })?;
                    }
                    Ok(())
                })
            })?;
            s.sub(0x2c, |s| {
                s.sub(0x1c, |s| {
                    let mut seen = BTreeSet::new();
                    for _ in 0..s.count()? {
                        if !seen.insert(s.id(0)?) {
                            return Err(INVALID);
                        }
                        s.id(0x1f)?;
                        s.sub(0x2c, |s| {
                            s.literal(17)?;
                            s.integer::<1>(255)?;
                            s.tail()?;
                            Ok(())
                        })?;
                    }
                    Ok(())
                })
            })
        })?;
        self.sub(0x3c, |s| {
            s.double()?;
            s.double()
        })?;
        self.tag(0x44)?;
        self.float()?;
        if self.has(0x5c)? {
            self.sub(0x5c, |s| {
                if s.has(0x1c)? {
                    s.sub(0x1c, |s| {
                        if s.has(0x1f)? {
                            s.id(0x1f)?;
                        }
                        if s.has(0x24)? {
                            s.tag(0x24)?;
                            s.float()?;
                        }
                        s.tail()?;
                        Ok(())
                    })?;
                }
                s.tail()?;
                Ok(())
            })?;
        }
        Ok(())
    }

    fn text_row(&mut self, checking: bool) -> Result<()> {
        self.links()?;
        if self.has(0x6c)? {
            self.sub(0x6c, |s| s.text_value(checking))?;
        }
        Ok(())
    }

    fn text_value(&mut self, checking: bool) -> Result<()> {
        // Keep exact bytes when a decoded JS string would omit a UTF-8 BOM,
        // or a format code would mask a non-empty native text payload.
        let start = self.output.bytes.len();
        let original = self.input;
        let text = self.string()?;
        if checking && !super::safe_literal(text) {
            return Err(TEXT_SPLIT);
        }
        let format = self.has(0x24)?;
        if format {
            self.int(0x24)?;
        }
        if READ {
            let keep = text.starts_with(&[0xef, 0xbb, 0xbf]) || (format && !text.is_empty());
            self.output.blob(if keep { original } else { &[] });
        } else {
            let raw = self.blob(0)?;
            if !raw.is_empty() {
                self.output.bytes.truncate(start);
                self.output.bytes.extend(raw);
            }
        }
        Ok(())
    }
}
