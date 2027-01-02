//! Synchronous WASM entry points for the offline page package. No imports,
//! JS handles or host pointers. Scratch storage lives for one call. The host
//! copies every field it retains before invoking another operation.
#![cfg(target_arch = "wasm32")]

#[path = "../../device/revisions/src/codec.rs"]
pub mod codec;
use codec::{Fields, Reader};
use std::cell::RefCell;

thread_local! {
    static IO: RefCell<[Fields; 2]> = RefCell::default();
}

#[no_mangle]
pub fn prepare(numbers: usize, bytes: usize) {
    IO.with_borrow_mut(|[input, _]| {
        input.numbers.resize(numbers, 0.);
        input.bytes.resize(bytes, 0);
    });
}

#[no_mangle]
pub fn values(i: usize) -> *const f64 {
    IO.with_borrow(|io| io[i].numbers.as_ptr())
}

#[no_mangle]
pub fn data(i: usize) -> *const u8 {
    IO.with_borrow(|io| io[i].bytes.as_ptr())
}

#[no_mangle]
pub fn value_count() -> usize {
    IO.with_borrow(|io| io[1].numbers.len())
}

#[no_mangle]
pub fn byte_count() -> usize {
    IO.with_borrow(|io| io[1].bytes.len())
}

fn run(f: impl FnOnce(&Fields, &mut Fields) -> Result<(), &'static str>) -> bool {
    IO.with_borrow_mut(|[input, output]| {
        output.clear();
        match f(input, output) {
            Ok(()) => true,
            Err(message) => {
                output.clear();
                output.bytes.extend(message.as_bytes());
                false
            }
        }
    })
}

/// Generate the SDK's immutable layout constants at package build time.
#[no_mangle]
pub fn layout() -> bool {
    run(|_, output| {
        output.bytes.extend(codec::HEADER);
        let positions = codec::uuid_bytes(std::array::from_fn(|i| i as u8));
        output.numbers.extend(positions.map(f64::from));
        Ok(())
    })
}

#[no_mangle]
pub fn decode(strict: bool, previous: bool, defer_points: bool) -> bool {
    run(|input, output| {
        let reader = if previous {
            Reader::PaperPro326
        } else {
            Reader::PaperPro329
        };
        codec::decode_records(&input.bytes, reader, strict, defer_points, output)
    })
}

#[no_mangle]
pub fn unpack_samples() -> bool {
    run(|input, output| codec::unpack_samples(&input.bytes, output))
}

#[no_mangle]
pub fn encode() -> bool {
    run(codec::encode_page)
}

#[no_mangle]
pub fn clock_last(slot: f64, clock: f64, span: f64) -> f64 {
    if slot == 0. && clock >= codec::CLOCK_LIMIT as f64 {
        return 0.;
    }
    (codec::clock_end(clock as u64, span as u64) - 1) as f64
}

#[no_mangle]
pub fn reserve_clock(previous: f64, count: f64) -> f64 {
    codec::reserve_clock(&mut (previous as u64), count as u64).unwrap_or_default() as f64
}

#[no_mangle]
pub fn free_slot() -> bool {
    run(|input, output| {
        let slot = codec::next_author_slot(0, |s| input.bytes.get(s as usize) != Some(&0))
            .ok_or("No author slots remain in the page")?;
        output.numbers.push(slot.into());
        Ok(())
    })
}

#[no_mangle]
pub fn blank() -> bool {
    run(|input, output| {
        let name = input.bytes[..]
            .try_into()
            .map_err(|_| "Invalid author UUID")?;
        output.blank(&[name], None);
        Ok(())
    })
}

#[no_mangle]
pub fn layer() -> bool {
    run(|input, output| {
        let [slot, id, left_slot, left_clock] = input.numbers[..] else {
            return Err("Invalid layer IDs");
        };
        output.layer((slot, id), (left_slot, left_clock), false);
        Ok(())
    })
}

#[no_mangle]
pub fn image_corners() -> bool {
    run(|input, output| {
        let Some((coords, triangles)) = input.numbers.split_at_checked(16) else {
            return Ok(());
        };
        let mut vertices = [0_f32; 16];
        let mut indices = [0_u32; 6];
        if triangles.len() != indices.len() {
            return Ok(());
        }
        for (out, &v) in vertices.iter_mut().zip(coords) {
            *out = v as f32;
        }
        for (out, &i) in indices.iter_mut().zip(triangles) {
            if i != i as u32 as f64 {
                return Ok(());
            }
            *out = i as u32;
        }
        if let Some(corners) = codec::image_corners(&vertices, &indices) {
            output.numbers.extend(corners.map(|i| i as f64));
        }
        Ok(())
    })
}

#[no_mangle]
pub fn image_origin() -> bool {
    run(|input, output| {
        let mut extra = &input.bytes[..];
        let origin = codec::image_origin(&mut extra)?;
        match input.numbers[..] {
            [] => {
                if let Some((slot, clock)) = origin {
                    output.numbers.extend([slot as f64, clock as f64]);
                }
                output.bytes.extend(extra);
            }
            [slot, clock] => {
                if slot != slot as u16 as f64
                    || clock != clock as u64 as f64
                    || clock >= ((1_u64 << 48) - 2) as f64
                    || clock == 0.
                {
                    return Err("Invalid image move origin");
                }
                output.bytes.push(0x5f);
                codec::write_var(&mut output.bytes, slot as u64);
                codec::write_var(&mut output.bytes, clock as u64);
                output.bytes.extend(extra);
            }
            _ => return Err("Invalid image move origin"),
        }
        Ok(())
    })
}

#[no_mangle]
pub fn varuint() -> bool {
    run(|input, output| {
        if let Some(value) = input.numbers.first() {
            if *value != *value as u64 as f64 || *value >= (1_u64 << 53) as f64 {
                return Err("varuint out of range");
            }
            codec::write_var(&mut output.bytes, *value as u64);
        } else {
            let mut bytes = &input.bytes[..];
            let value = codec::read_unsigned::<53>(&mut bytes).ok_or("Invalid varuint")?;
            output
                .numbers
                .extend([value as f64, (input.bytes.len() - bytes.len()) as f64]);
        }
        Ok(())
    })
}

#[path = "../../device/revisions/src/order.rs"]
pub mod order;

/// Compare two physical records without transferring a page or allocating
/// a second author table. The SDK supplies the incoming wire UUID's ordering
/// relative to the current one. All native clocks fit exactly in a JS number.
#[no_mangle]
pub fn stamp_wins(next: f64, current: f64, author_order: i32) -> bool {
    order::register_rank((author_order, next as u64)) >= order::register_rank((0, current as u64))
}

#[no_mangle]
pub fn membership_wins(next: f64, current: f64, author_order: i32) -> bool {
    order::membership_rank((author_order, next as u64))
        > order::membership_rank((0, current as u64))
}

#[no_mangle]
pub fn sequence_order(reject_cycles: bool, ranked: bool, scene: bool) -> bool {
    run(|input, output| {
        let rows = input.numbers.iter().map(|x| *x as u32).collect::<Vec<_>>();
        let order = order::sequence_order(&rows, &input.bytes, reject_cycles, ranked, scene)?;
        output.numbers.extend(order.into_iter().map(f64::from));
        Ok(())
    })
}

#[no_mangle]
pub fn frame() -> bool {
    run(|input, output| {
        if input.numbers.is_empty() {
            let (size, header) = codec::frame_header(&mut &input.bytes[..])
                .ok_or("Incomplete native block header")?;
            output.numbers.push(size as f64);
            output.numbers.extend(header.into_iter().map(f64::from));
        } else {
            let [size, extra, min, current, tag] = input.numbers[..] else {
                return Err("Invalid block header");
            };
            if [extra, min, current, tag]
                .iter()
                .any(|v| *v as u8 as f64 != *v)
            {
                return Err("Invalid block header");
            }
            output.bytes.extend((size as u32).to_le_bytes());
            output
                .bytes
                .extend([extra as u8, min as u8, current as u8, tag as u8]);
        }
        Ok(())
    })
}

#[no_mangle]
pub fn check_text_piece() -> bool {
    run(|input, _| {
        codec::safe_literal(&input.bytes)
            .then_some(())
            .ok_or("This edit would split a character on the tablet")
    })
}

#[no_mangle]
pub fn text_spans(preceding: usize) -> bool {
    run(|input, output| {
        let value =
            std::str::from_utf8(&input.bytes).map_err(|_| "Invalid Unicode in text insertion")?;
        let (gap, spans) = codec::text_spans(value, preceding)?;
        output.numbers.push(gap as u8 as f64);
        output.numbers.extend(spans.into_iter().map(|n| n as f64));
        Ok(())
    })
}

#[no_mangle]
pub fn text_value(read: bool) -> bool {
    run(|input, output| {
        if read {
            codec::decode_text_value(&input.bytes, output)
        } else {
            let code = input.numbers.first().map(|v| *v as u32);
            codec::encode_text_value(&input.bytes, code, output)
        }
    })
}

#[no_mangle]
pub fn style(require_known: bool) -> bool {
    run(|input, output| {
        if require_known && !codec::style::known(&input.bytes) {
            return Err("Unsupported native paragraph properties");
        }
        match input.numbers[..] {
            [] => {
                for (key, value) in codec::style::properties(&input.bytes) {
                    output.numbers.extend([key as f64, value as f64]);
                }
            }
            [size, depth] => {
                output.bytes =
                    codec::style::encode(size as u32, (depth >= 0.).then_some(depth as u32));
            }
            [at, mode, depth] => {
                let (previous, changes) = input
                    .bytes
                    .split_at_checked(at as usize)
                    .ok_or("Invalid paragraph style")?;
                let indent = (mode != 0.).then_some((mode == 2.).then_some(depth as u32));
                output.bytes = codec::style::update(previous, changes, indent);
            }
            _ => return Err("Invalid paragraph style"),
        }
        Ok(())
    })
}

#[no_mangle]
pub fn version() -> bool {
    run(|input, output| {
        output
            .numbers
            .push(codec::page_version(&input.bytes).unwrap_or(0) as f64);
        Ok(())
    })
}

#[no_mangle]
pub fn convert(width: f64, height: f64, landscape: bool) -> bool {
    run(|input, output| {
        let fields: &[f64; 16] = input
            .numbers
            .as_slice()
            .try_into()
            .map_err(|_| "Missing conversion author")?;
        let uuid = fields.map(|n| n as u8);
        let geometry = codec::PageGeometry {
            width,
            height,
            landscape,
        };
        output.bytes = codec::convert_legacy(&input.bytes, uuid, geometry)?;
        Ok(())
    })
}

#[no_mangle]
pub fn split_lines() -> bool {
    run(|input, output| {
        for page in codec::split_lines(&input.bytes)? {
            output.numbers.push(page.len() as f64);
            output.bytes.extend(page);
        }
        Ok(())
    })
}

#[no_mangle]
pub fn scene_stamps() -> bool {
    run(|input, output| {
        for (slot, clock) in codec::scene_stamps(&input.bytes)? {
            output.numbers.extend([slot as f64, clock as f64]);
        }
        Ok(())
    })
}

/// Pure scalar operation: callers may still be copying a decoded page.
#[no_mangle]
pub fn text_width(legacy: f64, registered: f64) -> f64 {
    codec::roots::display_width(legacy, registered)
}

/// One (dense author index, clock) pair per physical run. Missing author
/// slots display as the system UUID, as for the other read-only projections.
#[no_mangle]
pub fn stored_text_order() -> bool {
    run(|input, output| {
        let authors = input.bytes.as_chunks::<16>().0;
        let ids = input.numbers.chunks_exact(2).map(|id| {
            let uuid = authors.get(id[0] as usize).copied().unwrap_or_default();
            order::Id(uuid, id[1] as u64)
        });
        output.numbers.push(f64::from(codec::roots::stored(ids)));
        Ok(())
    })
}

#[no_mangle]
pub fn scalar_view() -> bool {
    run(|input, output| {
        let rows = input
            .numbers
            .chunks_exact(3)
            .map(|r| (r[0] as u16, r[1] as u64, r[2] as u64));
        output
            .numbers
            .push(f64::from(codec::roots::scalar_view(rows)));
        Ok(())
    })
}

/// Three (author index, clock) pairs and a width per native text run.
/// The reader returns split positions in the original UTF-16 strings.
#[no_mangle]
pub fn check_text_ids(splits: bool) -> bool {
    use order::{Id, Item};
    run(|input, output| {
        let authors = input.bytes.as_chunks::<16>().0;
        let id = |r: &[f64]| {
            Ok::<_, &'static str>(Id(
                *authors.get(r[0] as usize).ok_or("Missing text author")?,
                r[1] as u64,
            ))
        };
        let mut rows = Vec::with_capacity(input.numbers.len() / 7);
        for r in input.numbers.chunks_exact(7) {
            let key = id(r)?;
            let left = id(&r[2..])?;
            let right = id(&r[4..])?;
            let len = (r[6] as u64).max(1);
            // Erases can split a run without reserving any new clocks.
            // Match the native reader's bound on the whole existing span.
            if key.1 == 0
                || codec::clock_end(key.1, len) > codec::CLOCK_LIMIT
                || left.1 >= codec::CLOCK_LIMIT
                || right.1 >= codec::CLOCK_LIMIT
            {
                return Err("Invalid native text clock");
            }
            rows.push(Item {
                id: key,
                left: (left != Id([0; 16], 0)).then_some(left),
                right: (right != Id([0; 16], 0)).then_some(right),
                len,
            })
        }
        for run in order::edit_slices(&rows, splits)? {
            if run.offset != 0 {
                output.numbers.extend([run.index as f64, run.offset as f64]);
            }
        }
        Ok(())
    })
}

/// A single transfer carries the plain text followed by the UUID table.
/// Dense author index zero is the system UUID. Negative lengths are erasures.
#[no_mangle]
pub fn roots() -> bool {
    use codec::roots::{assemble_with_text, Frame};
    use order::{Id, Item};
    run(|input, output| {
        let mut numbers = input.numbers.iter();
        let next = |it: &mut std::slice::Iter<'_, f64>| {
            it.next().copied().ok_or("Invalid native root layout")
        };
        let (mut data, authors) = input
            .bytes
            .split_at_checked(next(&mut numbers)? as usize)
            .ok_or("Truncated text authors")?;
        let authors = authors.as_chunks::<16>().0;
        let mut contents = Vec::new();
        let id = |it: &mut std::slice::Iter<'_, f64>| {
            let actor = authors
                .get(next(it)? as usize)
                .ok_or("Missing text author")?;
            Ok::<_, &'static str>(Id(*actor, next(it)? as u64))
        };
        let origin = [next(&mut numbers)?, next(&mut numbers)?];
        let legacy = next(&mut numbers)?;
        let mut frames = Vec::new();
        while let Some(&runs) = numbers.next() {
            let styles = next(&mut numbers)? as usize;
            let mut frame = Frame::default();
            if next(&mut numbers)? != 0. {
                frame.width = Some((id(&mut numbers)?, next(&mut numbers)? as f32));
            }
            let mut strings = Vec::new();
            for _ in 0..runs as usize {
                let key = id(&mut numbers)?;
                let left = id(&mut numbers)?;
                let right = id(&mut numbers)?;
                let len = next(&mut numbers)?;
                let bytes = data
                    .split_off(..next(&mut numbers)? as usize)
                    .ok_or("Truncated text run")?;
                strings.push(std::str::from_utf8(bytes).map_err(|_| "Invalid text run")?);
                frame.runs.push((
                    Item {
                        id: key,
                        left: (left != Id([0; 16], 0)).then_some(left),
                        right: (right != Id([0; 16], 0)).then_some(right),
                        len: len.abs() as u64,
                    },
                    len < 0.,
                ));
            }
            for _ in 0..styles {
                frame.styles.push((id(&mut numbers)?, id(&mut numbers)?));
            }
            frames.push(frame);
            contents.push(strings);
        }
        if codec::roots::duplicate_view(&frames, |f, r| contents[f][r]) {
            // The native watermark is per physical slot. Two slots can
            // contain the same UUID in a malformed author dictionary.
            let actor = frames[0].runs[0].0.id.0;
            if authors.iter().filter(|&&a| a == actor).count() != 1 {
                return Err("Ambiguous native text author");
            }
            // The first root is a read-only view. Do not consolidate originals.
            output.bytes.push(1);
            return Ok(());
        }
        let view = assemble_with_text(&frames, |f, r| contents[f][r])?;
        let geometry = view.geometry(&frames);
        let legacy = geometry.legacy.map_or(legacy, f64::from);
        let width = view
            .width
            .and_then(|i| frames[i].width)
            .map_or(legacy, |(_, value)| text_width(legacy, f64::from(value)));
        let out = &mut output.numbers;
        out.extend(geometry.origin.unwrap_or(origin));
        out.extend([
            legacy,
            width,
            view.width.map_or(-1., |i| i as f64),
            view.styles.len() as f64,
        ]);
        for (frame, style) in view.styles {
            out.extend([frame as f64, style as f64]);
        }
        for (frame, run) in view.runs {
            out.extend([
                frame as f64,
                run.index as f64,
                run.offset as f64,
                run.len as f64,
            ]);
        }
        Ok(())
    })
}
