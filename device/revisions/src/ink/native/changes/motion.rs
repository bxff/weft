//! Recreate a run of ordinary v2 pen replacements from one original
//! projection. This is a storage codec. Its result still goes through
//! normal signed-body, native-change and overlay verification.
use super::*;
mod path;
mod series;
pub(crate) use path::Trace;
pub(crate) use series::Series;

pub(crate) struct Translation<'a> {
    pub paths: &'a [Trace],
    pub previous: Option<([f64; 2], Vec<[f64; 2]>)>,
    pub next: ([f64; 2], Vec<[f64; 2]>),
}

pub(crate) struct Replacements {
    pub edit: NativeChange,
    pub before: Vec<u32>,
    pub after: Vec<u32>,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Shift {
    // A stock save may reorder the author slots without changing the
    // author UUIDs. Carry the new prelude only when it actually changed.
    #[serde(with = "serde_bytes")]
    prelude: Vec<u8>,
}

struct Lines<'a> {
    prefix: &'a [u8],
    strokes: Vec<Item<'a>>,
}

impl<'a> Lines<'a> {
    fn read(
        edit: &'a NativeChange,
        count: usize,
        moved: bool,
        assign: Option<&Table>,
    ) -> Option<Self> {
        require(!edit.initial && (1..=4096).contains(&count))?;
        let bytes = &edit.records.bytes;
        let names = authors(bytes)?;
        let slots = Slots::new(&names, assign.unwrap_or(&names))?;
        let mut data = bytes.strip_prefix(HEADER)?;
        while !data.is_empty() {
            let mut rest = data;
            if !matches!(read_block(&mut rest)?.header[3], 9 | 0) {
                break;
            }
            data = rest;
        }
        let prefix = &bytes[..bytes.len() - data.len()];
        let mut strokes = Vec::with_capacity(count);
        if moved {
            for _ in 0..count {
                let b = read_block(&mut data)?;
                require(b.header[3] == 5)?;
            }
        }
        for _ in 0..count {
            let b = read_block(&mut data)?;
            require(b.header == [0, 0, 2, 5])?;
            let (item, None) = Item::read(b.header, b.payload, &slots)? else {
                return None;
            };
            let Value::Line((pen, None), time, None) = item.value else {
                return None;
            };
            require(
                time == item.links.id
                    && pen.len() > 30
                    && (pen.len() - 30).is_multiple_of(14)
                    && item.links.right == END,
            )?;
            strokes.push(item);
        }
        require(data.is_empty())?;
        Some(Self { prefix, strokes })
    }
}

fn pen(item: Item<'_>) -> Option<&[u8]> {
    match item.value {
        Value::Line((pen, None), _, None) => Some(pen),
        _ => None,
    }
}

impl Shift {
    pub(crate) fn between(seed: &NativeChange, after: &NativeChange, count: usize) -> Option<Self> {
        let source = Lines::read(seed, count, false, None)?;
        let target = Lines::read(after, count, true, None)?;
        let prelude = if target.prefix == source.prefix {
            vec![]
        } else {
            require(target.prefix.len() <= 8192)?;
            target.prefix.to_vec()
        };
        Some(Self { prelude })
    }

    pub(crate) fn apply(
        &self,
        seed: &NativeChange,
        count: usize,
        old: u64,
        new: u64,
        m: Translation<'_>,
    ) -> Option<Replacements> {
        require(m.paths.len() == count)?;
        let remapped = if self.prelude.is_empty() {
            None
        } else {
            require(self.prelude.len() <= 8192)?;
            let mut data = self.prelude.strip_prefix(HEADER)?;
            while !data.is_empty() {
                require(matches!(read_block(&mut data)?.header[3], 9 | 0))?;
            }
            Some(authors(&self.prelude)?)
        };
        let source = Lines::read(seed, count, false, remapped.as_ref())?;
        let first = source.strokes[0].links.id;
        require(
            first.0 != 0
                && first.1 <= old
                && new < LIMIT
                && old.checked_add(count as u64)? == new
                && new + count as u64 <= LIMIT,
        )?;
        let mut out = Writer::default();
        out.data.extend(if remapped.is_some() {
            self.prelude.as_slice()
        } else {
            source.prefix
        });
        let mut hashes = Vec::with_capacity(count);
        let mut prior = Vec::new();
        let mut limits = [131_072usize; 2];
        // Each new stroke continues the author's chain. Only the very
        // first one can have a predecessor outside the run.
        let links = |clock| Links {
            id: (first.0, clock),
            left: if clock == first.1 {
                source.strokes[0].links.left
            } else {
                (first.0, clock - 1)
            },
            right: END,
            deleted: 0,
        };
        for (i, original) in source.strokes.iter().enumerate() {
            let mut item = *original;
            item.links = links(old + i as u64);
            item.erase(item.header).write(&mut out);
        }
        for (i, original) in source.strokes.iter().enumerate() {
            let mut data = pen(*original)?[..26].to_vec();
            let (next_scale, origins) = &m.next;
            let next = *origins.get(i)?;
            let stroke = m.paths[i].projection(*next_scale, &mut limits[1])?;
            match &m.previous {
                // A translation keeps the same width, direction and pressure.
                // Only compute those attributes once for both sets of points.
                Some((scale, origins)) if scale == next_scale => {
                    stroke.write(*origins.get(i)?, &mut data)?;
                    prior.push(content(&data)?);
                    stroke.translate(next, &mut data)?;
                }
                previous => {
                    if let Some((scale, origins)) = previous {
                        m.paths[i]
                            .projection(*scale, &mut limits[0])?
                            .write(*origins.get(i)?, &mut data)?;
                        prior.push(content(&data)?);
                    }
                    stroke.write(next, &mut data)?;
                }
            }
            let links = links(new + i as u64);
            hashes.push(content(&data)?);
            Item {
                header: original.header,
                parent: original.parent,
                links,
                value: Value::Line((&data, None), links.id, None),
            }
            .write(&mut out);
        }
        let evidence = Evidence {
            clock: new + count as u64 - 1,
            ..Default::default()
        };
        Some(Replacements {
            edit: NativeChange {
                rules: RULES,
                initial: false,
                records: Records {
                    bytes: out.data,
                    evidence,
                },
            },
            before: prior,
            after: hashes,
        })
    }
}

// hashStrokes in packages/sync-engine/src/apply-ops.ts. FNV is a UI
// projection hint only. The original signed digest covers every byte.
fn content(data: &[u8]) -> Option<u32> {
    let mut hash = 0x811c9dc5_u32;
    let mut mix = |n: u32| hash = (hash ^ n).wrapping_mul(0x01000193);
    mix(1);
    mix(number(&mut &data[7..])?);
    mix(number(&mut &data[2..])?);
    let samples = data.get(30..)?;
    mix((samples.len() / 14) as u32);
    for mut s in samples.chunks_exact(14) {
        mix(number(&mut s)?);
        mix(number(&mut s)?);
        let fields = number(&mut s)?;
        mix(fields >> 16);
        mix(fields & 0xffff);
        mix(s[0].into());
        mix(s[1].into());
    }
    Some(hash)
}
