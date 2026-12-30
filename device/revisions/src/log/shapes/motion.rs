//! A lossless prediction of the editor's serialized per-shape stamps and
//! projection hints. The ordering is the native insertion order, independent
//! of the random browser IDs and the order of entries in a map.
use super::*;
mod fields;
use fields::Row;
mod paths;
pub(in crate::log) use paths::Paths;

#[derive(Serialize, Deserialize)]
struct Pose {
    scale: [f64; 2],
    shift: [f64; 2],
    // Record only the last bits lost to the browser's matrix arithmetic.
    // For a simple drag these are usually all zero and the list is empty.
    #[serde(deserialize_with = "crate::drawing_rows::read")]
    adjustments: Vec<[i32; 2]>,
    #[serde(deserialize_with = "crate::drawing_rows::read")]
    stamps: Vec<(u16, u64, Option<u64>)>,
}

#[derive(Serialize, Deserialize)]
pub(in crate::log) struct Poses {
    // No previous pose means that the old records are the paste itself.
    previous: Option<Pose>,
    next: Pose,
    clock: u64,
}

fn clock(shape: &Shape) -> Option<u64> {
    let r = shape.data["rendered"].as_array()?;
    if r.len() != 1 || r[0]["items"].as_array()?.len() != 1 {
        return None;
    }
    r[0]["items"][0]["clock"].as_u64()
}

fn number(v: f64) -> Option<Value> {
    if !v.is_finite() || v.abs() > 10_000_000. {
        return None;
    }
    Some(if v.fract() == 0. {
        (v as i64).into()
    } else {
        v.into()
    })
}

// projectionRevision('draw', identity + translation, props) in the web
// editor. Hash the original JSON, including property order and UTF-16.
fn revision(props: &str, x: f64, y: f64) -> String {
    let r = |n: f64| (n * 100. + 0.5).floor() as i64;
    let json = format!(r#"{{"v":4,"p":{props},"m":[1,0,0,1,{},{}]}}"#, r(x), r(y));
    let h = json.encode_utf16().fold(0x811c9dc5_u32, |h, c| {
        (h ^ u32::from(c)).wrapping_mul(0x01000193)
    });
    format!("{h:x}")
}

impl Pose {
    fn capture(entries: &[Entry<'_>], shapes: &[Row<'_>], previous: Option<&Pose>) -> Option<Self> {
        let scale = shapes.first()?.scale()?;
        let old = previous.map_or([1.; 2], |p| p.scale);
        let ratio = [scale[0] / old[0], scale[1] / old[1]];
        let origin = entries.first()?.origin(previous, 0)?;
        let moved = shapes.first()?.position()?;
        let shift = std::array::from_fn(|i| moved[i] - origin[i] * ratio[i]);
        let mut stamps = Vec::<(u16, u64, Option<u64>)>::new();
        let mut adjustments = vec![];
        for (i, (source, shape)) in entries.iter().zip(shapes).enumerate() {
            let p = source.origin(previous, i)?;
            let q = shape.position()?;
            let mut delta = [0; 2];
            for k in 0..2 {
                let exact = q[k].to_bits();
                let base = (p[k] * ratio[k] + shift[k]).to_bits();
                delta[k] = i32::try_from(i128::from(exact) - i128::from(base)).ok()?;
            }
            adjustments.push(delta);
            let (ts, props) = shape.stamps()?;
            match stamps.last_mut() {
                Some((n, last, t)) if *last == ts && *t == props => *n += 1,
                _ => stamps.push((1, ts, props)),
            }
        }
        if adjustments.iter().all(|d| *d == [0, 0]) {
            adjustments.clear();
        }
        Some(Self {
            scale,
            shift,
            adjustments,
            stamps,
        })
    }

    // Both transforms live in this one instruction. The second transform
    // uses the first as its origin, so dragging a resized selection does
    // not have to send its original rounding corrections a second time.
    fn position(
        &self,
        mut origin: [f64; 2],
        i: usize,
        previous: Option<&Pose>,
    ) -> Option<[f64; 2]> {
        let mut scale = self.scale;
        if let Some(first) = previous {
            origin = first.position(origin, i, None)?;
            for (v, base) in scale.iter_mut().zip(first.scale) {
                *v /= base;
            }
        }
        let adjust = if self.adjustments.is_empty() {
            [0, 0]
        } else {
            *self.adjustments.get(i)?
        };
        let mut out = [0.; 2];
        for k in 0..2 {
            let value = (origin[k] * scale[k] + self.shift[k])
                .to_bits()
                .checked_add_signed(i64::from(adjust[k]))?;
            out[k] = f64::from_bits(value);
            if !(-10_000_000.0..=10_000_000.0).contains(&out[k]) {
                return None;
            }
        }
        Some(out)
    }

    fn times(&self, count: usize) -> Option<impl Iterator<Item = (u64, Option<u64>)> + '_> {
        if !(self.adjustments.is_empty() || self.adjustments.len() == count) {
            return None;
        }
        let mut left = count;
        for &(n, ts, props) in &self.stamps {
            if n == 0 || ts > MAX_SEQ || props.is_some_and(|t| t > MAX_SEQ) {
                return None;
            }
            left = left.checked_sub(n.into())?;
        }
        (left == 0).then(|| {
            self.stamps
                .iter()
                .flat_map(|&(n, ts, p)| std::iter::repeat_n((ts, p), n.into()))
        })
    }
}

struct Entry<'a> {
    clock: u64,
    origin: [f64; 2],
    id: &'a str,
    old: &'a Record,
    new: &'a Record,
}
impl Entry<'_> {
    fn origin(&self, previous: Option<&Pose>, i: usize) -> Option<[f64; 2]> {
        match previous {
            Some(prior) => prior.position(self.origin, i, None),
            None => Some(self.origin),
        }
    }
}

impl Update {
    pub(in crate::log) fn pasted(&self) -> Option<usize> {
        let count = self.edits.len();
        (!self.force
            && (1..=4096).contains(&count)
            && self
                .edits
                .values()
                .all(|(a, b)| a == &Record::default() && b.deleted.is_none() && b.shape.is_some()))
        .then_some(count)
    }
}

impl Poses {
    pub(in crate::log) fn between(base: &Update, target: &Update) -> Option<Self> {
        let count = base.pasted()?;
        if target.force || target.edits.len() != count {
            return None;
        }
        let mut entries = Vec::with_capacity(count);
        let mut original = true;
        for (id, (_, seed)) in &base.edits {
            let (old, new) = target.edits.get(id)?;
            original &= seed == old;
            let shape = Row::read(seed, id)?;
            entries.push(Entry {
                id,
                clock: shape.clock()?,
                origin: shape.position()?,
                old,
                new,
            });
        }
        entries.sort_unstable_by_key(|e| e.clock);

        let mut previous = None;
        if !original {
            let prior = entries
                .iter()
                .map(|e| Row::read(e.old, e.id))
                .collect::<Option<Vec<_>>>()?;
            previous = Some(Pose::capture(&entries, &prior, None)?);
        }
        let next = entries
            .iter()
            .map(|e| Row::read(e.new, e.id))
            .collect::<Option<Vec<_>>>()?;
        let moved = Pose::capture(&entries, &next, previous.as_ref())?;
        Some(Self {
            previous,
            next: moved,
            clock: next.first()?.clock()?,
        })
    }

    pub(in crate::log) fn clocks(&self, count: usize) -> Option<(u64, u64)> {
        Some((self.clock.checked_sub(count as u64)?, self.clock))
    }

    pub(in crate::log) fn translation<'a>(
        &self,
        paths: &'a [ink::Trace],
    ) -> Option<ink::Translation<'a>> {
        let offsets = |s: &Pose, prev: Option<&Pose>| {
            paths
                .iter()
                .enumerate()
                .map(|(i, t)| s.position(t.origin(), i, prev))
                .collect::<Option<Vec<_>>>()
                .map(|v| (s.scale, v))
        };
        let prior = self.previous.as_ref();
        Some(ink::Translation {
            paths,
            previous: match prior {
                Some(p) => Some(offsets(p, None)?),
                None => None,
            },
            next: offsets(&self.next, prior)?,
        })
    }

    pub(in crate::log) fn apply(
        self,
        base: &Update,
        hashes: &[u32],
        prior_hashes: Vec<u32>,
    ) -> Option<Update> {
        let count = base.pasted()?;
        if hashes.len() != count || self.clock >= 1 << 48 {
            return None;
        }
        let (old, new) = self.clocks(count)?;
        let mut prior = match &self.previous {
            Some(pose) if prior_hashes.len() == count => Some((pose, pose.times(count)?)),
            Some(_) => return None,
            None => None,
        };
        let mut times = self.next.times(count)?;
        let mut entries = Vec::with_capacity(count);
        for (id, (_, seed)) in &base.edits {
            let row = Row::read(seed, id)?;
            entries.push((row.clock()?, id, row, seed));
        }
        entries.sort_unstable_by_key(|e| e.0);
        let mut edits = BTreeMap::new();
        for (i, (_, id, row, seed)) in entries.into_iter().enumerate() {
            let origin = row.position()?;
            let raw = seed.shape.as_deref()?;
            let before = if let Some((pose, ts)) = &mut prior {
                row.write(
                    raw,
                    pose.position(origin, i, None)?,
                    pose.scale,
                    old + i as u64,
                    ts.next()?,
                    prior_hashes[i],
                )?
            } else {
                seed.clone()
            };
            let at = self.next.position(origin, i, self.previous.as_ref())?;
            let after = row.write(
                raw,
                at,
                self.next.scale,
                new + i as u64,
                times.next()?,
                hashes[i],
            )?;
            edits.insert(id.clone(), (before, after));
        }
        Some(Update {
            edits,
            force: false,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_wrong_run_lengths_and_nonfinite_transformations() {
        let mut pose = Pose {
            scale: [1.; 2],
            shift: [3.; 2],
            adjustments: vec![],
            stamps: vec![(1, 80, None)],
        };
        assert!(pose.times(1).is_some());
        assert!(pose.times(2).is_none());
        pose.stamps = vec![(0, 80, None), (1, 80, None)];
        assert!(pose.times(1).is_none());
        pose.scale[0] = f64::NAN;
        assert!(pose.position([0., 0.], 0, None).is_none());
        pose.scale[0] = 1.;
        pose.adjustments.push([0, 0]);
        assert!(pose.position([0., 0.], 1, None).is_none());
    }
}
