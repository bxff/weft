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
        runs: assemble_runs(frames)?,
        styles: styles.into_values().map(|(_, index)| index).collect(),
        width: source,
        center,
    })
}

type Row = (usize, usize);

fn assemble_runs(frames: &[Frame]) -> Result<Vec<(usize, Run)>, &'static str> {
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
        let interior = !active.is_empty();
        let mut origins = None;
        for (f, r) in rows {
            let (item, erased) = frames[f].runs[r];
            if item.id != id {
                continue;
            }
            if active.insert(f, r).is_some() {
                return Err("Overlapping native text IDs in one root");
            }
            // A detached partial range has no matching prefix. On 3.29
            // this can duplicate a suffix or even change on second open.
            if interior && !ended.contains(&f) {
                return Err("Unaligned native text ranges across roots");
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
    // A link into a later frame cannot safely be replayed.
    let pinned = frames
        .first()
        .is_some_and(|frame| stored(frame.runs.iter().map(|(item, _)| item.id)));
    for (f, frame) in frames.iter().enumerate() {
        for (item, _) in &frame.runs {
            for origin in [item.left, item.right].into_iter().flatten() {
                let at = spans.partition_point(|(span, _, _)| span.id <= origin);
                let Some(&(target, _, (source, _))) = at.checked_sub(1).map(|j| &spans[j]) else {
                    return Err("Missing native text origin");
                };
                if target.id.0 != origin.0
                    || origin.1 - target.id.1 >= target.len
                    || source > f
                    || (origin.0 == item.id.0
                        && (item.id.1..item.id.1 + item.len).contains(&origin.1))
                {
                    return Err("Invalid native text origin across roots");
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
