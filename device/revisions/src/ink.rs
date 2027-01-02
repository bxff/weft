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
    matches!(frame_info(page, reader), Some((true, _)))
}

// An unsupported header does not prove that the rest of the file is framed.
// Keep scanning to distinguish damaged input from a newer reader requirement.
fn frame_info(page: &[u8], reader: Option<crate::codec::Reader>) -> Option<(bool, usize)> {
    let mut data = page.strip_prefix(HEADER)?;
    let mut leading = true;
    let mut supported = true;
    let mut text = 0;
    loop {
        let frame = read_frame(&mut data)?;
        if let Some(reader) = reader {
            supported &= reader.accepts_header(frame.header, leading);
            leading &= crate::codec::prelude_frame(frame.header[3], frame.header[1]);
        }
        if frame.header[3] == 7 {
            text += frame.payload.len();
        }
        if data.is_empty() {
            return Some((supported, text));
        }
    }
}

pub use native::{tablet_page_compatible, tablet_text_compatible};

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
#[cfg(test)]
thread_local! {
    pub(crate) static EXTENDED_PENS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
pub(crate) use native::changes::{
    append_pens, append_projected, apply_borrowed, apply_with_runs, archive_append, covered_tail,
    held_replacement, identity_apply, identity_hash, import_snapshot, pending_successor,
    rebind_snapshot, recorded_restore, recovered_pen, selected_snapshot, snapshot_changes,
    unattached_ink, Emission, PenEdit, PenRun, Series, Shift, Trace, Translation,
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
    retired_edit, retired_erasures, uuid_string, vacant_covered_pens, EditView, LineChanges,
};
pub use native::{empty_page, guest_assets, guest_ink, Portable};
#[cfg(test)]
pub(crate) use native::{edit_lines, LINE_PROJECTIONS, PEN_READS};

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
        return Some(view.delivery_bytes().into_owned());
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

// The companion writes only the .rm. Existing 3.29 photos can survive
// unchanged, but the companion cannot install or change their asset files.
// Keep the older reader gate for every other frame, including the prelude.
#[cfg(any(test, target_arch = "wasm32"))]
fn desktop_photos(page: &[u8]) -> Option<Vec<crate::codec::Block<'_>>> {
    use crate::codec::{prelude_frame, Reader};
    let mut data = page.strip_prefix(HEADER)?;
    let mut photos = Vec::new();
    let mut leading = true;
    while !data.is_empty() {
        let frame = read_frame(&mut data)?;
        let reader = if matches!(frame.header[3], 14 | 15) {
            photos.push(frame);
            Reader::PaperPro329
        } else {
            Reader::PaperPro326
        };
        require(reader.accepts_header(frame.header, leading))?;
        leading &= prelude_frame(frame.header[3], frame.header[1]);
    }
    Some(photos)
}

/// A Mac draft only edits ink. When writing to stock, preserve its current
/// image registry and placements byte for byte, including their erases.
#[cfg(any(test, target_arch = "wasm32"))]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn desktop_photos_unchanged(base: &[u8], next: &[u8]) -> bool {
    desktop_photos(base).is_some_and(|old| desktop_photos(next).is_some_and(|new| old == new))
}

/// A translated successor is not an erase. In particular an older label
/// may not record its coordinate system. Keep it in the separate Mac draft
/// if reconciliation cannot preserve the shape or prove all marks erased.
#[cfg(any(test, target_arch = "wasm32"))]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn desktop_reconcile(before: &[u8], after: &[u8], data: &[u8]) -> Option<Vec<u8>> {
    use crate::overlay::{reconcile_overlay, Overlay};
    let result = reconcile_overlay(before, after, data)?;
    if result != data {
        let next = Overlay::read(Some(&result))?;
        let live = next
            .shapes
            .iter()
            .map(|s| &s.id)
            .collect::<std::collections::HashSet<_>>();
        let mut changes = None;
        for shape in Overlay::read(Some(data))?.shapes {
            if !live.contains(&shape.id) {
                let edits = changes
                    .get_or_insert_with(|| line_changes(before, after))
                    .as_ref()?;
                shape.projections(|id| {
                    edits.erased.contains(&id) && !edits.split.contains_key(&id)
                })?;
            }
        }
    }
    Some(result)
}

// A move followed by an erase leaves two tombstones in a file. Only the
// checkpoint remembers which move won. In that case require the complete
// canonical file (including both tombstones) and reproduce the exact
// checkpoint by replaying that file against the agreed ancestor. A missing
// mark, implicit erase or hidden rival cannot substitute for that proof.
#[cfg(any(test, target_arch = "wasm32"))]
fn desktop_matches(
    base: &[u8],
    parent: &NativeCheckpoint,
    next: &[u8],
    replay: &NativeCheckpoint,
) -> Option<()> {
    require(!replay.selected_conversion())?;
    let file = native_apply(None, &[snapshot_changes(None, next)?])?;
    if replay.normalized_hash() != file.normalized_hash() {
        require(replay.page() == file.page())?;
        let edit = snapshot_changes(Some(base), file.page())?;
        require(native_apply(Some(parent), &[edit])? == *replay)?;
    }
    Some(())
}

#[cfg(any(test, target_arch = "wasm32"))]
fn desktop_branch(base: &[u8], next: &[u8], parent: &NativeCheckpoint) -> Option<NativeChange> {
    let edit = snapshot_changes(Some(base), next)?;
    let replay = native_apply(Some(parent), std::slice::from_ref(&edit))?;
    desktop_matches(base, parent, next, &replay)?;
    Some(edit)
}

/// Check a stock return. Stock can change both placements and the set of
/// photos. The host verifies the files against the current index and checks
/// every surviving name against the retained digest before calling this.
#[cfg(any(test, target_arch = "wasm32"))]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn desktop_received(base: &[u8], next: &[u8]) -> bool {
    fn verify(base: &[u8], next: &[u8]) -> Option<()> {
        desktop_photos(next)?;
        images(next)?;
        if base.is_empty() {
            let initial = snapshot_changes(None, next)?;
            let replay = native_apply(None, &[initial])?;
            return require(!replay.selected_conversion());
        }
        let parent = native_apply(None, &[snapshot_changes(None, base)?])?;
        desktop_branch(base, next, &parent)?;
        native::DesktopOrder::read(next)?.preserves(&native::DesktopOrder::read(base)?)
    }
    verify(base, next).is_some()
}

/// A local pen edit must leave the stock photo records unchanged.
#[cfg(any(test, target_arch = "wasm32"))]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn desktop_edit(base: &[u8], next: &[u8]) -> bool {
    let original = if base.is_empty() { HEADER } else { base };
    desktop_photos_unchanged(original, next)
        && images(original).is_some_and(|names| images(next).as_ref() == Some(&names))
        && desktop_received(base, next)
}

/// Explicitly copy additions out of an older, unbound Mac draft. Every
/// projection must belong to a new pen, never to the desktop drawing.
#[cfg(any(test, target_arch = "wasm32"))]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn desktop_can_copy(base: &[u8], draft: &[u8], overlay: &[u8]) -> bool {
    let Some(added) = native::added_pens(base, draft) else {
        return false;
    };
    if !overlay.is_empty() {
        use crate::overlay::{reconcile_overlay, Overlay};
        let Some(local) = Overlay::read(Some(overlay)) else {
            return false;
        };
        if local
            .shapes
            .iter()
            .any(|shape| shape.copied_with(&added).is_none())
            || reconcile_overlay(draft, draft, overlay).as_deref() != Some(overlay)
        {
            return false;
        }
    }
    desktop_edit(base, draft)
}

/// Describe visible differences for review only. A line is shared when
/// portable ID, samples, layer and anchor agree. Counts cannot prove ancestry.
#[cfg(any(test, target_arch = "wasm32"))]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn desktop_differences(draft: &[u8], desktop: &[u8]) -> Option<Vec<u32>> {
    let local = live_lines(draft)?;
    let remote = if desktop.is_empty() {
        Default::default()
    } else {
        live_lines(desktop)?
    };
    let shared = local
        .iter()
        .filter(|(key, value)| remote.get(key) == Some(value))
        .count();
    Some(vec![
        (local.len() - shared) as u32,
        (remote.len() - shared) as u32,
    ])
}

/// Preserve the desktop's physical order and author slots. Independently
/// replay both branches from the exact ancestor and require the same native
/// result. No guessed base or whole-file winner for conflicting branches.
#[cfg(any(test, target_arch = "wasm32"))]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn desktop_merge(base: &[u8], draft: &[u8], live: &[u8]) -> Option<Vec<u8>> {
    let parent = native_apply(None, &[snapshot_changes(None, base)?])?;
    require(desktop_photos_unchanged(base, draft) && images(base)? == images(draft)?)?;
    let local = desktop_branch(base, draft, &parent)?;
    let remote = desktop_branch(base, live, &parent)?;
    let replay = native_apply(Some(&parent), &[local, remote])?;
    // A photo moved even before this fork still has a native origin link.
    // Identity replay can renumber that photo's slots. Always materialize
    // photos in the desktop's slot table, then check against native replay.
    let photos = images(live)?;
    let merged = if desktop_photos(live)?.is_empty() {
        merge_scene(base, draft, live, false, &photos)?
    } else {
        native::merge(base, draft, live, native::Origin::Writer, &photos)?
    };
    require(desktop_photos_unchanged(live, &merged) && images(&merged)? == photos)?;
    desktop_matches(base, &parent, &merged, &replay)?;
    let order = native::DesktopOrder::read(&merged)?;
    let ancestor = native::DesktopOrder::read(base)?;
    for branch in [draft, live] {
        let before = native::DesktopOrder::read(branch)?;
        before.preserves(&ancestor)?;
        order.preserves(&before)?;
    }
    Some(merged)
}

#[test]
fn desktop_edit_requires_a_replayable_input_and_output() {
    let page = empty_page("7d3226c3-e7ba-4c8a-802a-9752f062c3dd").unwrap();
    assert!(desktop_edit(&[], &page));
    assert!(!desktop_edit(&page, &[]));
    assert!(!desktop_edit(&page, &page[..page.len() - 1]));
    assert!(!desktop_edit(&page[..page.len() - 1], &page));
}
