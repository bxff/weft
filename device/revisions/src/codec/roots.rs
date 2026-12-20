//! One 3.29 text column can span several root records. Keep the payloads
//! with their readers: these selections refer back to the original rows.
//! Neither the SDK nor the native merger needs to expand all deleted clocks.
use crate::order::{register_rank, sequence_runs, Id, Item, Run};
use std::collections::{BTreeMap, BTreeSet};

/// A clock inversion witnesses a materialized text snapshot. At equal
/// clocks compare UUIDs in native wire order, never file-local author slots.
pub fn stored(ids: impl Iterator<Item = Id>) -> bool {
    !ids.map(|Id(uuid, clock)| (clock, uuid)).is_sorted()
}

/// Older browser pages allocated one clock per scalar. Their recovery
/// view uses scalar positions only when a later run begins *inside* a
/// supplementary-bearing string, irrespective of row or slot order.
/// Duplicate starts alone retain the normal UTF-16 display mode.
pub fn scalar_view(rows: impl Iterator<Item = (u16, u64, u64)> + Clone) -> bool {
    let starts: BTreeSet<_> = rows.clone().map(|(s, c, _)| (s, c)).collect();
    rows.filter(|&(_, _, n)| n > 1).any(|(s, c, n)| {
        starts
            .range((s, c.saturating_add(1))..(s, super::clock_end(c, n)))
            .next()
            .is_some()
    })
}

#[derive(Default)]
pub struct Frame {
    /// Logical interval and whether it is erased.
    pub runs: Vec<(Item, bool)>,
    /// Paragraph target and register stamp.
    pub styles: Vec<(Id, Id)>,
    pub width: Option<(Id, f32)>,
}

pub struct Projection {
    /// Frame index and slice of the original row within that frame.
    pub runs: Vec<(usize, Run)>,
    pub styles: Vec<(usize, usize)>,
    pub width: Option<usize>,
    /// A change of width recenters the original column.
    pub center: bool,
}

/// Only these parts of the first root's geometry change on consolidation.
/// A nonpositive wire width can differ from its displayed value.
pub struct Geometry {
    pub origin: Option<[f64; 2]>,
    pub legacy: Option<f32>,
}

impl Projection {
    pub fn geometry(&self, frames: &[Frame]) -> Geometry {
        let value = self
            .width
            .and_then(|i| frames.get(i)?.width)
            .map_or(0., |(_, v)| v);
        Geometry {
            origin: self.center.then_some([-f64::from(value) / 2., 234.]),
            legacy: (self.center || value > 0.).then_some(value),
        }
    }
}

/// Visible width of a root carrying a field-5 extension. Keep both raw
/// values on the wire even when neither describes a positive width.
pub fn display_width(legacy: f64, registered: f64) -> f64 {
    if registered > 0. {
        registered
    } else if legacy > 0. {
        legacy
    } else {
        0.
    }
}

fn wins(Id(a, next): Id, Id(b, current): Id) -> bool {
    register_rank((a, next)) >= register_rank((b, current))
}

pub fn assemble(frames: &[Frame]) -> Result<Projection, &'static str> {
    assemble_with_text(frames, |_, _| "")
}

/// Supply original plain strings to prove an overlap; a format command or a
/// tombstone has no string. The metadata-only API keeps ambiguous ranges held.
pub fn assemble_with_text<'a>(
    frames: &[Frame],
    text: impl Fn(usize, usize) -> &'a str,
) -> Result<Projection, &'static str> {
    let mut styles = BTreeMap::new();
    let fallback = (Id([0; 16], 0), 0.);
    let mut width = fallback;
    let mut source = None;
    let mut center = false;
    for (i, frame) in frames.iter().enumerate() {
        for (j, &(target, stamp)) in frame.styles.iter().enumerate() {
            let entry = styles.entry(target).or_insert((stamp, (i, j)));
            if wins(stamp, entry.0) {
                *entry = (stamp, (i, j));
            }
        }
        // An absent width contributes the default (0:0, 0) register.
        let next = frame.width.unwrap_or(fallback);
        if !next.1.is_finite() {
            return Err("Invalid native text width");
        }
        if i == 0 || wins(next.0, width.0) {
            center |= i != 0 && next.1 != width.1;
            width = next;
            source = frame.width.map(|_| i);
        }
    }
    Ok(Projection {
        runs: assemble_runs(frames, text)?,
        styles: styles.into_values().map(|(_, index)| index).collect(),
        width: source,
        center,
    })
}

/// On 3.29 an empty list accepts a strictly older origin. A duplicate
/// covers no new UTF-16 clocks, so the first row and its origin survive
/// either order. Display one plain copy, leaving both originals intact.
pub fn duplicate_view<'a>(frames: &[Frame], text: impl Fn(usize, usize) -> &'a str) -> bool {
    let [a, b] = frames else { return false };
    let ([(x, false)], [(y, false)]) = (a.runs.as_slice(), b.runs.as_slice()) else {
        return false;
    };
    let Id(actor, left) = match (x.left, y.left) {
        (None, Some(id)) | (Some(id), None) => id,
        _ => return false,
    };
    let value = text(0, 0);
    frames.iter().all(|f| f.width.is_none() && f.styles.is_empty())
        && x.id == y.id
        && x.id.0 != [0; 16]
        && x.right.is_none()
        && y.right.is_none()
        && actor != [0; 16]
        && actor != x.id.0
        && left > 0
        && left < x.id.1
        && !value.is_empty()
        && value.len() <= 8192 // One native UTF-8 decode buffer.
        && value == text(1, 0)
        && x.len == y.len
        && value.encode_utf16().count() as u64 == x.len
        && x.id.1.saturating_add(x.len) <= super::CLOCK_LIMIT
}

type Row = (usize, usize);

// When two isolated rows overlap, a right origin past the fragment's
// own clock makes 3.29 discard it. Check that its implicit neighbours
// and every UTF-16 unit exist in the full row before doing the same.
// An open-ended continuation can add an unseen suffix, but the reverse
// arrival order produces duplicate IDs on the first native save.
fn matching_fragment<'a>(
    frames: &[Frame],
    (a, i): Row,
    (b, j): Row,
    text: impl Fn(usize, usize) -> &'a str,
) -> bool {
    let (base, erased) = frames[a].runs[i];
    let (part, deleted) = frames[b].runs[j];
    if a == b
        || erased
        || deleted
        || base.left.is_some()
        || base.right.is_some()
        || part.left != Some(Id(part.id.0, part.id.1 - 1))
    {
        return false;
    }
    let offset = part.id.1 - base.id.1;
    let rest = base.len - offset;
    let valid = match part.right {
        Some(id) => part.len < rest && id == Id(part.id.0, part.id.1 + part.len),
        None => a < b && part.len > rest,
    };
    let whole = text(a, i).encode_utf16();
    let fragment = text(b, j).encode_utf16();
    let overlap = rest.min(part.len) as usize;
    valid
        && whole.clone().count() as u64 == base.len
        && fragment.clone().count() as u64 == part.len
        && whole
            .skip(offset as usize)
            .take(overlap)
            .eq(fragment.take(overlap))
}

fn assemble_runs<'a>(
    frames: &[Frame],
    text: impl Fn(usize, usize) -> &'a str,
) -> Result<Vec<(usize, Run)>, &'static str> {
    // Sweep endpoints by actor, never by character. A later snapshot may
    // split a row into prefix, tombstone and suffix. For shared clocks an
    // erasure takes precedence, otherwise keep the first payload.
    let mut events: BTreeMap<Id, Vec<Row>> = BTreeMap::new();
    for (f, frame) in frames.iter().enumerate() {
        for (r, (item, _)) in frame.runs.iter().enumerate() {
            let end = item
                .id
                .1
                .checked_add(item.len)
                .ok_or("Invalid text range")?;
            if item.len == 0 || item.id.1 == 0 || end > (1 << 48) - 2 {
                return Err("Invalid native text range");
            }
            events.entry(item.id).or_default().push((f, r));
            events.entry(Id(item.id.0, end)).or_default().push((f, r));
        }
    }
    let count = frames.iter().map(|f| f.runs.len()).sum::<usize>();
    let mut redundant = None;
    let mut active = BTreeMap::new();
    let mut deleted = BTreeMap::new();
    let mut spans: Vec<(Item, Row, Row)> = Vec::new();
    let mut iter = events.into_iter().peekable();
    while let Some((id, rows)) = iter.next() {
        let mut ended = BTreeSet::new();
        for &(f, r) in &rows {
            if frames[f].runs[r].0.id != id {
                active.remove(&f);
                deleted.remove(&f);
                ended.insert(f);
            }
        }
        let interior = active.first_key_value().map(|(&f, &r)| (f, r));
        let mut origins = None;
        for (f, r) in rows {
            let (item, erased) = frames[f].runs[r];
            if item.id != id {
                continue;
            }
            if let Some(base) = interior.filter(|_| !ended.contains(&f)) {
                if count != 2 || !matching_fragment(frames, base, (f, r), &text) {
                    return Err("Unaligned native text ranges across roots");
                }
                if item.right.is_some() {
                    redundant = Some(f);
                    continue;
                }
            }
            if active.insert(f, r).is_some() {
                return Err("Overlapping native text IDs in one root");
            }
            let links = (item.left, item.right);
            if origins.replace(links).is_some_and(|prior| prior != links) {
                return Err("Conflicting native text origins across roots");
            }
            if erased {
                deleted.insert(f, r);
            }
        }
        let Some((&frame, &row)) = active.first_key_value() else {
            continue;
        };
        let first = (frame, row);
        let (f, r) = deleted.first_key_value().map_or(first, |(&f, &r)| (f, r));
        let mut item = frames[f].runs[r].0;
        let (end, _) = iter.peek().ok_or("Unterminated native text range")?;
        let len = end.1 - id.1;
        if let Some((prev, row, prior)) = spans.last_mut() {
            if *row == (f, r) && *prior == first {
                prev.len += len;
                continue;
            }
        }
        if id != item.id {
            item.left = Some(Id(id.0, id.1 - 1));
        }
        item.id = id;
        item.len = len;
        spans.push((item, (f, r), first));
    }

    // A clock inversion in the first root witnesses a physical snapshot.
    // Later roots instead replay chronologically, even if inverted.
    // Do not infer missing or late origins from the final concatenated list.
    let pinned = frames
        .first()
        .is_some_and(|frame| stored(frame.runs.iter().map(|(item, _)| item.id)));
    for (f, frame) in frames.iter().enumerate() {
        if redundant == Some(f) {
            continue;
        }
        for (item, erased) in &frame.runs {
            for origin in [item.left, item.right].into_iter().flatten() {
                let at = spans.partition_point(|(span, _, _)| span.id <= origin);
                let Some(&(target, _, (source, index))) = at.checked_sub(1).map(|j| &spans[j])
                else {
                    // With a single contributing list, a missing predecessor
                    // just before its first ID resolves to the start. Keep its
                    // original ID and require the known, adjacent right edge.
                    let first = spans[0].0.id;
                    if frame.runs.len() == count
                        && !pinned
                        && !*erased
                        && item.left == Some(origin)
                        && item.right == Some(first)
                        && origin.1 > 0
                        && origin == Id(first.0, first.1 - 1)
                        && first.0 == item.id.0
                        && first.1 < item.id.1
                    {
                        continue;
                    }
                    return Err("Missing native text origin");
                };
                if target.id.0 != origin.0
                    || origin.1 - target.id.1 >= target.len
                    || (origin.0 == item.id.0
                        && (item.id.1..item.id.1 + item.len).contains(&origin.1))
                {
                    return Err("Invalid native text origin across roots");
                }
                if source > f {
                    // An isolated left-only tail can arrive before its
                    // unbounded parent. The first open places the parent by
                    // UUID. A reopen uses the resolved left edge instead.
                    if count != 2
                        || *erased
                        || frames[source].runs[index].1
                        || item.right.is_some()
                        || target.left.is_some()
                        || target.right.is_some()
                        || target.id.0 >= item.id.0
                        || target.id.1 + target.len > item.id.1
                    {
                        return Err("Invalid native text origin across roots");
                    }
                }
            }
        }
    }
    let mut stored = Vec::new();
    if pinned {
        for (i, &(_, _, (f, r))) in spans.iter().enumerate() {
            if f == 0 {
                stored.push((r, i));
            }
        }
    }
    stored.sort_unstable();
    let stored = stored.into_iter().map(|(_, i)| i).collect::<Vec<_>>();
    let items = spans.iter().map(|s| s.0).collect::<Vec<_>>();
    // An inverted snapshot may physically precede its left origin. Check
    // for real cycles without imposing physical order on those links.
    if pinned {
        let first = frames[0].runs.iter().map(|row| row.0).collect::<Vec<_>>();
        sequence_runs(&first, &[])?;
    }
    let mut out = Vec::new();
    for run in sequence_runs(&items, &stored)? {
        let (span, (f, index), _) = spans[run.index];
        let offset = span.id.1 - frames[f].runs[index].0.id.1 + run.offset;
        out.push((
            f,
            Run {
                index,
                offset,
                len: run.len,
            },
        ));
    }
    Ok(out)
}
