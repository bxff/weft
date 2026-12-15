//! Page framing and the native reMarkable scene format.
const HEADER: &[u8] = b"reMarkable .lines file, version=6          ";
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

mod native;
pub use native::empty_page;
pub(crate) use native::images::PhotoErases;
#[cfg(unix)]
pub(crate) use native::{appended_to, erased_new, extended_parent};
pub(crate) use native::{
    line_changes, live_lines, merge as reconcile, merge_recording, observe_from, offline_undo,
    retire_lines, unused_aliases, uuid_string, LineChanges, Observation, Origin, Portable,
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
