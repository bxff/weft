//! Page framing and the native reMarkable scene format.
use crate::codec::{read_block, read_frame, HEADER};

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
    let frame = read_block(data)?;
    Some((frame.header[3], frame.header[2], frame.payload))
}

pub fn framed(page: &[u8]) -> bool {
    framed_for(page, None)
}

/// Capture needs only complete frames. Installation must also respect
/// the destination reader's minimum versions, including the prelude.
pub fn framed_for(page: &[u8], reader: Option<crate::codec::Reader>) -> bool {
    let Some(mut data) = page.strip_prefix(HEADER) else {
        return false;
    };
    let mut leading = true;
    while let Some(frame) = read_frame(&mut data) {
        if let Some(reader) = reader {
            if !reader.accepts_header(frame.header, leading) {
                return false;
            }
            leading &= crate::codec::prelude_frame(frame.header[3], frame.header[1]);
        }
        if data.is_empty() {
            return true;
        }
    }
    false
}

pub use native::tablet_text_compatible;

fn pen_payload(data: &mut &[u8], version: u8, native: bool) -> Option<()> {
    *data = data.strip_prefix(&[3, 0x14])?;
    let tool = number(data)?;
    // The 3.29 writer can retain every legacy tool and color, including
    // reserved values and zero-sample lines. A proven browser pen append
    // has a narrower set and cannot contain an eraser or an empty line.
    require(if native {
        tool <= 24
    } else {
        matches!(tool, 0..=5 | 7 | 12..=18 | 21 | 23)
    })?;
    tag(data, 0x24)?;
    require(number(data)? <= if native { 17 } else { 13 })?;
    tag(data, 0x38)?;
    require(f64::from_le_bytes(data.split_off(..8)?.try_into().ok()?).is_finite())?;
    tag(data, 0x44)?;
    require(f32::from_bits(number(data)?).is_finite())?;
    tag(data, 0x5c)?;
    let points = field(data)?;
    require(native || !points.is_empty())?;
    if version == 1 {
        require(points.len().is_multiple_of(24))?;
        for mut sample in points.chunks_exact(4) {
            require(f32::from_bits(number(&mut sample)?).is_finite())?;
        }
        return Some(());
    }
    require(version >= 2 && points.len().is_multiple_of(14))?;
    for mut xy in points.chunks_exact(14) {
        require(f32::from_bits(number(&mut xy)?).is_finite())?;
        require(f32::from_bits(number(&mut xy)?).is_finite())?;
    }
    Some(())
}

mod native;
pub(crate) use native::changes::{
    append_projected, apply_borrowed, archive_append, covered_tail, held_replacement,
    identity_apply, identity_hash, import_snapshot, pending_successor, rebind_snapshot,
    recorded_restore, recovered_pen, selected_snapshot, snapshot_changes, unattached_ink,
};
#[cfg(unix)]
pub(crate) use native::changes::{covered_append, installed_tail, rebind_physical};
pub use native::changes::{
    native_apply, native_changes, native_hash, native_merge, native_restore, NativeChange,
    NativeCheckpoint,
};
#[cfg(test)]
pub(crate) use native::changes::{pending_ink, restore_annotation};
pub(crate) use native::guest_delta;
#[cfg(any(test, target_arch = "wasm32"))]
pub(crate) use native::recovered_preview;
#[cfg(unix)]
pub(crate) use native::{appended_to, erased_new, extended_parent};
pub(crate) use native::{
    binding_lines, continued_return, covered_glyph, erased_pen_layers, follow_retired,
    import_retired_erases, line_changes, live_line_origins, live_lines, live_placements,
    placement_changes, retained_join, retained_page, retained_replay, retire_lines, retired,
    retired_edit, retired_erasures, uuid_string, vacant_covered_pens, LineChanges,
};
pub use native::{empty_page, guest_assets, guest_ink, Portable};

/// Legacy pages have no v6 image bindings. A malformed v6 page must not
/// silently bypass the check as legacy data.
pub fn images(ink: &[u8]) -> Option<Vec<String>> {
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
    if native::retained_page(base) {
        let joined = native::retained_join(base, incoming, live)?;
        // Preserve the exact table and frame order of an uncontested
        // observation, even if its new authors used different slots.
        return Some(if incoming == base || incoming == live {
            live.to_vec()
        } else if live == base {
            incoming.to_vec()
        } else {
            joined
        });
    }
    if native::changes::needs_native_pair(base, incoming, live)? {
        // In particular, an erase no longer has the move link that was
        // present in the common ancestor. Recover it from that ancestor.
        let records = [
            native_changes(None, base)?,
            native_changes(Some(base), incoming)?,
            native_changes(Some(base), live)?,
        ];
        let view = identity_apply(&records)?;
        require(images_bound(view.page(), verified))?;
        return Some(view.page().to_vec());
    }
    native::merge(
        base,
        incoming,
        live,
        if observed {
            native::Origin::Mirror
        } else {
            native::Origin::Writer
        },
        verified,
    )
}

/// The Mac companion installs exactly one native drawing. The existing page
/// and the proposed edit must both replay, with no implicit conversion or
/// external image files. A failed check still leaves a usable local draft.
#[cfg(any(test, target_arch = "wasm32"))]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn desktop_edit(base: &[u8], next: &[u8]) -> bool {
    fn verify(base: &[u8], next: &[u8]) -> Option<()> {
        let mut history = Vec::with_capacity(2);
        let mut parent = None;
        for page in [(!base.is_empty()).then_some(base), Some(next)]
            .into_iter()
            .flatten()
        {
            require(framed_for(page, Some(crate::codec::Reader::PaperPro326)))?;
            require(images(page)?.is_empty())?;
            history.push(native_changes(parent, page)?);
            let replay = native_apply(None, &history)?;
            require(
                !replay.selected_conversion() && replay.normalized_hash() == native_hash(page)?,
            )?;
            parent = Some(page);
        }
        Some(())
    }
    verify(base, next).is_some()
}

#[test]
fn desktop_edit_requires_a_replayable_input_and_output() {
    let page = empty_page("7d3226c3-e7ba-4c8a-802a-9752f062c3dd").unwrap();
    assert!(desktop_edit(&[], &page));
    assert!(!desktop_edit(&page, &[]));
    assert!(!desktop_edit(&page, &page[..page.len() - 1]));
    assert!(!desktop_edit(&page[..page.len() - 1], &page));
}
