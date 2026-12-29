// A native save can omit old erasures that still anchor the signed sequence.
// Compare what each reader actually displays without removing those anchors.
use super::*;

#[derive(Clone, Copy)]
struct Bounds {
    left: f32,
    top: f32,
    right: f32,
    bottom: f32,
}

impl Bounds {
    fn sample(p: &[u8]) -> Option<Self> {
        let x = f32::from_le_bytes(p[..4].try_into().ok()?);
        let y = f32::from_le_bytes(p[4..8].try_into().ok()?);
        // v2 widths are quarter units. Pad the radius on both axes for
        // caps, antialiasing and rounding. Reject imprecise coordinates.
        require(x.abs() <= 1_000_000. && y.abs() <= 1_000_000.)?;
        let r = f32::from(u16::from_le_bytes([p[10], p[11]])) / 8. + 4.;
        Some(Self {
            left: x - r,
            top: y - r,
            right: x + r,
            bottom: y + r,
        })
    }

    fn union(self, b: Self) -> Self {
        Self {
            left: self.left.min(b.left),
            top: self.top.min(b.top),
            right: self.right.max(b.right),
            bottom: self.bottom.max(b.bottom),
        }
    }

    fn apart(self, b: Self) -> bool {
        self.right < b.left || b.right < self.left || self.bottom < b.top || b.bottom < self.top
    }
}

struct Stroke {
    bounds: Bounds,
    segments: Vec<Bounds>,
}

impl Stroke {
    fn read(item: &Item, budget: &mut usize) -> Option<Self> {
        // Only plain black v2 marker and fineliner records have a proven
        // footprint here. The page reader already checked the payload.
        let Value::Line((raw, None), _, _) = item.value else {
            return None;
        };
        require(
            matches!(item.header, [0, 0 | 2, 2, 5])
                && matches!(raw.get(2..11)?, [16 | 17, 0, 0, 0, 0x24, 0, 0, 0, 0]),
        )?;
        let mut points = raw.get(30..)?.chunks_exact(14);
        *budget = budget.checked_sub(points.len())?;
        let mut last = Bounds::sample(points.next()?)?;
        let mut bounds = last;
        let mut segments = Vec::with_capacity(points.len().max(1));
        for p in points {
            let next = Bounds::sample(p)?;
            segments.push(last.union(next));
            bounds = bounds.union(next);
            last = next;
        }
        if segments.is_empty() {
            segments.push(last);
        }
        Some(Self { bounds, segments })
    }

    fn separate(&self, other: &Self, budget: &mut usize) -> Option<()> {
        *budget = budget.checked_sub(1)?;
        if self.bounds.apart(other.bounds) {
            return Some(());
        }
        *budget = budget.checked_sub(self.segments.len().checked_mul(other.segments.len())?)?;
        require(
            self.segments
                .iter()
                .all(|a| other.segments.iter().all(|&b| a.apart(b))),
        )
    }
}

// Insertion sort visits each inverted pair once. The shared budget limits
// inversions, decoded samples and segment tests across every layer and reader.
fn compare(
    wanted: &[Key],
    actual: &mut [Key],
    mut inversion: impl FnMut(Key, Key) -> Option<()>,
) -> Option<()> {
    if actual == wanted {
        return Some(());
    }
    let ranks: HashMap<_, _> = wanted.iter().copied().zip(0..).collect();
    for i in 1..actual.len() {
        let mut j = i;
        while j > 0 && ranks.get(&actual[j - 1])? > ranks.get(&actual[j])? {
            inversion(actual[j - 1], actual[j])?;
            actual.swap(j - 1, j);
            j -= 1;
        }
    }
    require(actual == wanted)
}

pub(super) fn verify(
    signed: &[u8],
    observed: &[u8],
    result: &[u8],
    fresh: &BTreeSet<Portable>,
) -> Option<()> {
    fn parse<'a>(bytes: &'a [u8], table: &Table) -> Option<Page<'a>> {
        let page = Page::read(bytes, &Slots::new(&authors(bytes)?, table)?)?;
        require(page.extensions.is_empty() && page.unbound.is_empty() && !page.opaque_bytes())?;
        page.valid_ranges(RangeUse::Identity)?;
        page.verify_placements()?;
        Some(page)
    }

    let mut table = authors(result)?;
    table.insert(0, SYSTEM);
    let prior = parse(signed, &table)?;
    let saved = parse(observed, &table)?;
    let replay = parse(result, &table)?;
    let old = ordering(&prior, &table, true)?;
    let wanted = ordering(&saved, &table, true)?;
    require(old == ordering(&prior, &table, false)? && wanted == ordering(&saved, &table, false)?)?;
    let new = |&(slot, clock): &Key| fresh.contains(&(uuid(table[&slot]), clock));
    let mut budget = 512 * 1024;
    let mut cache = HashMap::new();
    for physical in [true, false] {
        let actual = ordering(&replay, &table, physical)?;
        require(actual.keys().eq(wanted.keys()))?;
        for (layer, mut row) in actual {
            let target = wanted.get(&layer)?;
            let retained = old.get(&layer)?.iter().filter(|k| {
                replay
                    .items
                    .get(*k)
                    .is_some_and(|item| item.value != Value::Empty)
            });
            require(
                row.iter().filter(|k| !new(k)).eq(retained)
                    && row
                        .iter()
                        .filter(|k| new(k))
                        .eq(target.iter().filter(|k| new(k))),
            )?;
            compare(target, &mut row, |a, b| {
                for id in [a, b] {
                    if let std::collections::hash_map::Entry::Vacant(slot) = cache.entry(id) {
                        let item = saved.items.get(&id)?;
                        require(
                            replay.items.get(&id) == Some(item)
                                && prior.items.get(&id).is_none_or(|old| old == item),
                        )?;
                        slot.insert(Stroke::read(item, &mut budget)?);
                    }
                }
                cache.get(&a)?.separate(cache.get(&b)?, &mut budget)
            })?;
        }
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pen(points: &[(f32, f32)]) -> Vec<u8> {
        let mut raw = vec![3, 0x14, 17, 0, 0, 0, 0x24, 0, 0, 0, 0, 0x38];
        raw.extend(1f64.to_le_bytes());
        raw.extend([0x44, 0, 0, 0, 0, 0x5c]);
        raw.extend(((points.len() * 14) as u32).to_le_bytes());
        for (x, y) in points {
            raw.extend(x.to_le_bytes());
            raw.extend(y.to_le_bytes());
            raw.extend([0, 0, 16, 0, 0, 128]);
        }
        raw
    }

    fn line(raw: &[u8]) -> Item<'_> {
        Item {
            header: [0, 2, 2, 5],
            parent: (0, 11),
            links: Links {
                id: (1, 20),
                left: END,
                right: END,
                deleted: 0,
            },
            value: Value::Line((raw, None), ROOT, None),
        }
    }

    #[test]
    fn segment_bounds_reject_crossings_near_misses_and_exhausted_work() {
        let stroke = |points: &[(f32, f32)]| Stroke::read(&line(&pen(points)), &mut 100).unwrap();
        let corner = stroke(&[(-20., -20.), (-20., 20.), (20., 20.)]);
        let inside = stroke(&[(0., -5.), (0., 5.)]);
        let near = stroke(&[(-10., -5.), (-10., 5.)]);
        let crossing = stroke(&[(-40., 0.), (0., 0.)]);
        assert!(!corner.bounds.apart(inside.bounds));
        assert!(corner.separate(&inside, &mut 3).is_some());
        assert!(corner.separate(&inside, &mut 2).is_none());
        assert!(corner.separate(&near, &mut 100).is_none());
        assert!(corner.separate(&crossing, &mut 100).is_none());
    }

    #[test]
    fn only_known_unmodified_black_pens_can_exchange_positions() {
        let mut raw = pen(&[(10., 10.)]);
        let mut item = line(&raw);
        item.value = Value::Line((&raw, Some(1)), ROOT, None);
        assert!(Stroke::read(&item, &mut 10).is_none());
        item.value = Value::Group((1, 30));
        assert!(Stroke::read(&item, &mut 10).is_none());
        raw[2] = 6;
        assert!(Stroke::read(&line(&raw), &mut 10).is_none());
        raw[2] = 16;
        assert!(Stroke::read(&line(&raw), &mut 10).is_some());
        raw[7] = 1;
        assert!(Stroke::read(&line(&raw), &mut 10).is_none());
    }

    #[test]
    fn every_inversion_requires_proof_including_non_adjacent_pairs() {
        let [a, b, c] = [(1, 1), (1, 2), (1, 3)];
        let mut pairs = Vec::new();
        compare(&[a, b, c], &mut [c, b, a], |x, y| {
            pairs.push((x, y));
            Some(())
        })
        .unwrap();
        assert_eq!(pairs, [(c, b), (c, a), (b, a)]);
        assert!(compare(&[a, b, c], &mut [c, b, a], |x, y| require((x, y) != (c, a))).is_none());
        assert!(compare(&[a, b], &mut [a, c], |_, _| Some(())).is_none());
    }
}
