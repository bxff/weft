//! The stock pixel eraser emits no moveId. A cut through a stroke leaves
//! a run immediately after its tombstone, with the old vertices between
//! interpolated cut points. Don't assign freehand ink by proximity.
use super::*;

pub(super) fn identify(old: &Page, new: &Page, names: &Table, changes: &mut LineChanges) {
    if !new
        .items
        .values()
        .any(|i| i.header == [0, 2, 2, 5] && matches!(i.value, Value::Line(_, ROOT, None)))
    {
        return;
    }
    let Some(occupied) = ranges(&old.items) else {
        return;
    };
    let mut next = HashMap::new();
    let mut used = HashSet::new();
    for (&id, row) in &new.items {
        if covering(&occupied, id).is_none() {
            next.entry(row.links.left)
                .and_modify(|v| *v = None)
                .or_insert(Some(id));
        }
    }
    let portable = |(slot, clock): Key| (uuid(names[&slot]), clock);
    for (&last, &first) in &next {
        let Some(first) = first else { continue };
        if last.0 == 0 || first.0 == 0 || !changes.erased.contains(&portable(last)) {
            continue;
        }
        let right = new.items[&first].links.right;
        // On another cut the right neighbour can still point back to the
        // first tombstone. The old fragment carries that same right link.
        if old.items.get(&last).is_none_or(|r| r.links.right != right)
            && !old.items.get(&right).is_some_and(|r| r.links.left == last)
        {
            continue;
        }
        // One gesture can slice several consecutive pens. The tablet
        // writes all their fragments together, in the original order.
        let mut rows = vec![];
        let mut id = first;
        loop {
            let item = &new.items[&id];
            if item.links.right != right
                || !matches!(item.value, Value::Line(_, ROOT, None))
                || new.unbound.contains_key(&id)
            {
                rows.clear();
                break;
            }
            rows.push(item);
            match next.get(&id) {
                None => break,
                Some(Some(follow)) if *follow == (id.0, id.1 + 1) => id = *follow,
                _ => {
                    rows.clear();
                    break;
                }
            }
        }
        let mut source = last;
        let mut found = vec![];
        while !rows.is_empty() {
            let Some(original) = old.items.get(&source) else {
                break;
            };
            let Some(start) = rows.iter().rposition(|row| length(row) == length(original)) else {
                break;
            };
            let pieces = &rows[start..];
            if source.0 == 0
                || (source != last && next.contains_key(&source))
                || !changes.erased.contains(&portable(source))
                || new.items.get(&source) != Some(&original.erase(original.header))
                || old.unbound.contains_key(&source)
                || matches_split(original, pieces).is_none()
            {
                break;
            }
            found.push((
                portable(source),
                pieces.iter().map(|p| portable(p.links.id)).collect(),
            ));
            rows.truncate(start);
            source = original.links.left;
        }
        if rows.is_empty() {
            for (from, pieces) in found {
                if used.insert(from) {
                    changes.split.insert(from, pieces);
                } else {
                    changes.split.remove(&from);
                }
            }
        }
    }
}

fn length(item: &Item) -> Option<f64> {
    let Value::Line((data, _), ..) = item.value else {
        return None;
    };
    Some(f32::from_le_bytes(data[21..25].try_into().ok()?) as f64)
}

fn xy(point: &[u8]) -> (f64, f64) {
    let read = |i| f32::from_le_bytes(point[i..i + 4].try_into().unwrap()) as f64;
    (read(0), read(4))
}

// The reader accumulates lengths and stores cut points as f32.
const EPS: f64 = 0.002;

fn brush(p: &[u8]) -> [u16; 3] {
    [
        u16::from_le_bytes([p[8], p[9]]),
        u16::from_le_bytes([p[10], p[11]]),
        p[13] as u16,
    ]
}

fn distance(a: &[u8], b: &[u8]) -> f64 {
    let ((x, y), (u, v)) = (xy(a), xy(b));
    (x - u).hypot(y - v)
}

// A cut either retains its corresponding endpoint's whole brush sample
// or interpolates it at the cut location. Range checks alone accept an
// independent pen inside a gap when speeds differ along the segment.
fn cut(a: &[u8], b: &[u8], sample: &[u8], first: bool) -> Option<f64> {
    let ((x, y), (u, v), (cx, cy)) = (xy(a), xy(b), xy(sample));
    let off = distance(a, sample);
    let t = off / distance(a, b);
    require(t <= 1.000001 && (cx - x - t * (u - x)).hypot(cy - y - t * (v - y)) <= EPS)?;
    if sample[8..] != (if first { a } else { b })[8..] {
        // Allow one integer step for interpolation and sample quantization.
        for ((lo, hi), value) in brush(a).into_iter().zip(brush(b)).zip(brush(sample)) {
            let estimate = lo as f64 + t * (hi as f64 - lo as f64);
            require(
                (lo.min(hi)..=lo.max(hi)).contains(&value) && (estimate - value as f64).abs() <= 1.,
            )?;
        }
        // Direction is circular. Constant directions must remain exact.
        let delta = b[12].wrapping_sub(a[12]) as i8;
        let error = (a[12] as f64 + t * delta as f64 - sample[12] as f64).abs();
        require(if delta == 0 {
            sample[12] == a[12]
        } else {
            error.min((256. - error).abs()) <= 1.
        })?;
    }
    Some(off)
}

// Only middle cuts: the original ends, style and every uncut sample
// (including pressure, width, speed and direction) must survive exactly.
// Walk each segment once. Multiple gaps can fall on the same segment.
fn matches_split(original: &Item, pieces: &[&Item]) -> Option<()> {
    let Value::Line((data, attr), ..) = original.value else {
        return None;
    };
    require(original.header[2] == 2 && pieces.len() >= 2)?;
    let (samples, _) = data[30..].as_chunks::<14>();
    let mut start = length(original)?;
    require(start >= 0.)?;
    let mut end = -1.;
    let mut at = 0;
    for (j, item) in pieces.iter().enumerate() {
        let Value::Line((part, extra), ..) = item.value else {
            return None;
        };
        require(
            item.parent == original.parent
                && item.header == [0, 2, 2, 5]
                && attr == extra
                && data[..21] == part[..21],
        )?;
        let ([first, inside @ .., last], []) = part[30..].as_chunks::<14>() else {
            return None;
        };
        require(j != 0 || first == samples.first()?)?;
        let offset = length(item)?;
        while offset > start + distance(samples.get(at)?, samples.get(at + 1)?) + EPS {
            start += distance(&samples[at], &samples[at + 1]);
            at += 1;
        }
        let begin = start + cut(&samples[at], &samples[at + 1], first, true)?;
        require(begin > end && (begin - offset).abs() <= EPS)?;
        for point in inside {
            require(point == samples.get(at + 1)?)?;
            start += distance(&samples[at], point);
            at += 1;
        }
        end = start + cut(&samples[at], samples.get(at + 1)?, last, false)?;
        require(end > begin)?;
        if j + 1 == pieces.len() {
            require(samples.get(at + 1..) == Some(std::slice::from_ref(last)))?;
        }
    }
    Some(())
}
