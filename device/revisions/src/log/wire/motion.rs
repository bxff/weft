//! A move can refer directly to one immutable paste object. It never needs a
//! previous revision or an ancestor chain to open. Signatures, receipts,
//! checkpoints, conflict handling and native installation all see the same
//! byte sequence that an ordinary inline frame would carry.
use super::*;
use std::sync::{Arc, Mutex, Weak};

const MAX_BASE: usize = 4 << 20;
const MAX_PATCH: usize = 128 << 10;

// A packed paste is a complete edit, not a reference to another save.
// The format marker is local to authenticated, single-object edit bodies.
const DRAWING: u8 = 2;

// The API spells writer IDs in hex. Keep only the original 32 bytes
// alongside all ranges for that writer in the compact drawing format.
fn write_observations<S: serde::Serializer>(
    have: &[Have],
    serializer: S,
) -> Result<S::Ok, S::Error> {
    use serde::ser::SerializeSeq;
    let mut out = serializer.serialize_seq(Some(have.len()))?;
    for row in have {
        let key = raw::<32>(&row.writer).map_err(serde::ser::Error::custom)?;
        out.serialize_element(&(key, &row.ranges))?;
    }
    out.end()
}

// Apply the same row and total range limits as inventory::check before
// expanding a drawing. The signed body still undergoes normal verification.
fn observations<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<Have>, D::Error> {
    #[derive(Deserialize)]
    struct Row {
        writer: [u8; 32],
        #[serde(deserialize_with = "crate::drawing_rows::read")]
        ranges: Vec<(u64, u64)>,
    }
    let mut left = 32768usize;
    let rows = crate::drawing_rows::read_with(d, |row: Row| {
        left = left.checked_sub(row.ranges.len())?;
        Some(Have {
            writer: hex::encode(row.writer),
            ranges: row.ranges,
        })
    })?;
    inventory::check(&rows).map_err(serde::de::Error::custom)?;
    Ok(rows)
}

#[derive(Serialize, Deserialize)]
struct Drawing {
    #[serde(
        serialize_with = "write_observations",
        deserialize_with = "observations"
    )]
    observed: Vec<Have>,
    page: String,
    shapes: shapes::Paths,
    ink: ink::Series,
}

struct Seed {
    body: Body,
    paths: Vec<ink::Trace>,
}

impl Drawing {
    fn pack(body: &Body, original: &[u8], limit: usize) -> Option<Vec<u8>> {
        let (ink, overlay) = drawing(body)?;
        let page = body.edits.keys().next()?.strip_suffix("/ink")?.to_owned();
        let d = Self {
            observed: body.observed.clone(),
            page,
            shapes: shapes::Paths::capture(overlay)?,
            ink: ink::Series::capture(ink, overlay.pasted()?)?,
        };
        let raw = encode(&d).ok()?;
        if raw.len() > MAX_BASE {
            return None;
        }
        // Only one copy per drawing pays for the stronger compression.
        // Subsequent moves keep the small native framing.
        let packed = deflate(&raw);
        if packed.len() >= limit || expand_drawing(&packed).ok()? != original {
            return None;
        }
        Some(packed)
    }

    fn expand(self) -> Option<Seed> {
        if self.page.len() > 512 || !key_ok(&format!("{}/overlay", self.page)) {
            return None;
        }
        let outlines = self.shapes.expand()?;
        let first = self.ink.clock();
        let (native, hashes) = self.ink.expand(&outlines.paths)?;
        let (overlay, paths) = outlines.finish(first, hashes)?;
        let edits = BTreeMap::from([
            (format!("{}/ink", self.page), Change::Native(native)),
            (format!("{}/overlay", self.page), Change::Shapes(overlay)),
        ]);
        Some(Seed {
            body: Body {
                rules: RULES,
                observed: self.observed,
                legacy: vec![],
                named_draft: None,
                intent: None,
                fork: None,
                inherited: vec![],
                edits,
            },
            paths,
        })
    }
}

fn inflate(data: &[u8], limit: usize) -> R<Vec<u8>> {
    use miniz_oxide::inflate::{
        core::{
            decompress, inflate_flags::TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF, DecompressorOxide,
        },
        TINFLStatus,
    };
    let (size, stream) = data.split_first_chunk::<4>().ok_or(INVALID)?;
    let size = u32::from_le_bytes(*size) as usize;
    if size == 0 || size > limit || size > stream.len().saturating_mul(256) {
        return Err(INVALID);
    }
    let mut out = vec![0; size];
    let mut decoder = Box::<DecompressorOxide>::default();
    let (status, used, written) = decompress(
        &mut decoder,
        stream,
        &mut out,
        0,
        TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF,
    );
    if status != TINFLStatus::Done || used != stream.len() || written != size {
        return Err(INVALID);
    }
    Ok(out)
}

// A move can arrive before its paste. Apply the same bounds and check
// the paste's own inventory before replacing it with the move's view.
fn decoded(packed: &[u8]) -> R<(Seed, Vec<u8>)> {
    if packed.len() > PIECE || packed.first() != Some(&DRAWING) {
        return Err(INVALID);
    }
    let drawing = decode::<Drawing>(&inflate(&packed[1..], MAX_BASE)?)?;
    let seed = drawing.expand().ok_or(INVALID)?;
    let data = encode(&seed.body)?;
    if data.len() > MAX_BASE {
        return Err(INVALID);
    }
    Ok((seed, data))
}

fn expand_drawing(packed: &[u8]) -> R<Vec<u8>> {
    decoded(packed).map(|(_, data)| data)
}

#[derive(Serialize, Deserialize)]
pub(super) struct Motion {
    #[serde(
        serialize_with = "write_observations",
        deserialize_with = "observations"
    )]
    observed: Vec<Have>,
    poses: shapes::Poses,
    shift: ink::Shift,
}

fn drawing(body: &Body) -> Option<(&ink::NativeChange, &shapes::Update)> {
    if body.rules != RULES
        || body.edits.len() != 2
        || !body.legacy.is_empty()
        || body.intent.is_some()
        || body.fork.is_some()
        || !body.inherited.is_empty()
        || body.named_draft.is_some()
    {
        return None;
    }
    let mut parts = body.edits.iter();
    let (key, Change::Native(ink)) = parts.next()? else {
        return None;
    };
    let (overlay, Change::Shapes(shapes)) = parts.next()? else {
        return None;
    };
    (key_ok(key)
        && key_ok(overlay)
        && key.strip_suffix("/ink")? == overlay.strip_suffix("/overlay")?)
    .then_some((ink, shapes))
}

impl Motion {
    fn capture(seed: &Seed, body: &Body) -> Option<Self> {
        let (base, shapes) = drawing(&seed.body)?;
        let (ink, target) = drawing(body)?;
        let count = shapes.pasted()?;
        Some(Self {
            poses: shapes::Poses::between(shapes, target)?,
            shift: ink::Shift::between(base, ink, count)?,
            observed: body.observed.clone(),
        })
    }

    fn expand(self, Seed { body: seed, paths }: &Seed) -> Option<Vec<u8>> {
        let (base, shapes) = drawing(seed)?;
        let count = shapes.pasted()?;
        let (before, after) = self.poses.clocks(count)?;
        let replacements =
            self.shift
                .apply(base, count, before, after, self.poses.translation(paths)?)?;
        let mut keys = seed.edits.keys();
        let edits = BTreeMap::from([
            (keys.next()?.clone(), Change::Native(replacements.edit)),
            (
                keys.next()?.clone(),
                Change::Shapes(self.poses.apply(
                    shapes,
                    &replacements.after,
                    replacements.before,
                )?),
            ),
        ]);
        let bytes = encode(&Body {
            rules: RULES,
            observed: self.observed,
            legacy: vec![],
            named_draft: None,
            intent: None,
            fork: None,
            inherited: vec![],
            edits,
        })
        .ok()?;
        (bytes.len() <= 3 * MAX_BASE).then_some(bytes)
    }
}

// Keep normal small saves inline. A new object costs a PUT and an extra
// read on first delivery. Amortize that cost only for a substantial paste.
const MIN_PASTE: usize = 64 << 10;

struct Anchor {
    id: String,
    sealed: Vec<u8>,
    seed: Seed,
}

type Slot<T> = Mutex<Option<T>>;
type Active = (u32, Arc<Anchor>);
struct Replacement {
    source: String,
    generation: u32,
    sealed: Vec<u8>,
}

// Provisional saves can already have the right account generation
// before the notebook adopts its new key. Read old files, but never
// reference one when writing a new encrypted package.
fn current(log: &Log, sealed: &[u8]) -> bool {
    log.vault.generation(sealed).ok() == Some(log.generation() as usize)
}

// Keep at most one hot basis per worker. Its only owner is the Log;
// taking a snapshot, cloning a Log, or closing it cannot retain a page.
#[derive(Default)]
pub(in crate::log) struct Cache {
    active: Arc<Slot<Active>>,
    // A key rotation may interleave normal reads. Retain only the latest
    // re-encrypted file during rotation, never a second decoded drawing.
    rotated: Arc<Slot<Replacement>>,
}
impl Clone for Cache {
    fn clone(&self) -> Self {
        Self::default()
    }
}

struct Last<T>(Weak<Slot<T>>);
impl<T> Drop for Last<T> {
    fn drop(&mut self) {
        if let Some(old) = self.0.upgrade() {
            let prior = old.lock().unwrap().take();
            drop(prior)
        }
    }
}

#[derive(Default)]
pub(in crate::log) struct Opening {
    known: Option<Arc<Anchor>>,
    candidate: Option<Anchor>,
    patch: Option<Vec<u8>>,
}

impl Cache {
    fn get(&self, generation: u32) -> Option<Arc<Anchor>> {
        let slot = self.active.lock().unwrap();
        let (at, base) = slot.as_ref()?;
        (*at == generation).then(|| Arc::clone(base))
    }
    pub(in crate::log) fn opening(&self, generation: u32) -> Opening {
        Opening {
            known: self.get(generation),
            ..Default::default()
        }
    }
    pub(in crate::log) fn accept(&self, generation: u32, opening: Opening) {
        if let Some(base) = opening.candidate {
            thread_local! {
                static LAST: std::cell::Cell<Last<Active>> =
                    const { std::cell::Cell::new(Last(Weak::new())) };
            }
            LAST.set(Last(Arc::downgrade(&self.active)));
            *self.active.lock().unwrap() = Some((generation, Arc::new(base)));
        }
    }
}
impl Opening {
    pub(super) fn unpack(
        &mut self,
        vault: &Vault,
        id: &str,
        sealed: Vec<u8>,
        patch: Option<Vec<u8>>,
    ) -> R<Vec<u8>> {
        if sealed.len() > 4 << 20 || Vault::id(&sealed) != id {
            return Err(INVALID);
        }
        // The outer signature authenticates the one allowed file ID.
        // Verify its bytes and encryption even on a hot replay.
        let packed = vault.decrypt(Kind::Data, &sealed, "weft/frame/3")?;
        let motion = if let Some(data) = patch.as_deref() {
            if data.len() > MAX_PATCH + 1 {
                return Err(INVALID);
            }
            let program = match data {
                [DRAWING, z @ ..] => inflate(z, MAX_PATCH)?,
                p => expand_limit(p, MAX_PATCH)?,
            };
            Some(decode::<Motion>(&program)?)
        } else {
            None
        };
        self.patch = patch;
        if let Some(a) = self
            .known
            .as_ref()
            .filter(|a| a.id == id && a.sealed == sealed)
        {
            return match motion {
                Some(m) => m.expand(&a.seed).ok_or(INVALID),
                None => encode(&a.seed.body),
            };
        }
        let (seed, original) = decoded(&packed)?;
        let bytes = match motion {
            Some(m) => m.expand(&seed).ok_or(INVALID)?,
            None => original,
        };
        self.candidate = Some(Anchor {
            id: id.to_owned(),
            sealed,
            seed,
        });
        Ok(bytes)
    }

    // Only an already compact save reaches this branch. Its original
    // encrypted object and the expanded edit have both been verified.
    // Rotate that one object, not a whole copy of the drawing per move.
    pub(super) fn reseal(
        self,
        log: &Log,
        generation: u32,
        objects: &mut Objects,
    ) -> R<Option<Frame>> {
        let Some(base) = self.candidate else {
            return Ok(None);
        };
        let packed = log
            .vault
            .decrypt(Kind::Data, &base.sealed, "weft/frame/3")?;
        let slot = &log.anchor.rotated;
        let prior = slot
            .lock()
            .unwrap()
            .as_ref()
            .filter(|r| {
                r.generation == generation && r.source == base.id && current(log, &r.sealed)
            })
            .map(|r| r.sealed.clone());
        let sealed = if let Some(bytes) = prior {
            bytes
        } else {
            thread_local! {
                static LAST: std::cell::Cell<Last<Replacement>> =
                    const { std::cell::Cell::new(Last(Weak::new())) };
            }
            let bytes = log.vault.encrypt(Kind::Data, &packed, "weft/frame/3")?;
            LAST.set(Last(Arc::downgrade(slot)));
            *slot.lock().unwrap() = Some(Replacement {
                source: base.id,
                generation,
                sealed: bytes.clone(),
            });
            bytes
        };
        objects.insert(Vault::id(&sealed), sealed);
        Ok(Some(self.patch.map_or(Frame::Drawing, Frame::Motion)))
    }
}

impl Anchor {
    fn predict(&self, body: &Body, data: &[u8]) -> Option<Frame> {
        let motion = Motion::capture(&self.seed, body)?;
        let program = encode(&motion).ok()?;
        if program.len() > MAX_PATCH || motion.expand(&self.seed)? != data {
            return None;
        }
        let mut patch = compress(&program).ok()?;
        if patch.len() > 768 {
            let candidate = deflate(&program);
            if candidate.len() < patch.len() && program.len() <= (candidate.len() - 5) * 256 {
                patch = candidate
            }
        }
        Some(Frame::Motion(patch))
    }
}

fn deflate(data: &[u8]) -> Vec<u8> {
    let mut packed = vec![DRAWING];
    packed.extend((data.len() as u32).to_le_bytes());
    packed.extend(miniz_oxide::deflate::compress_to_vec(data, 6));
    packed
}

pub(super) fn package(
    log: &Log,
    generation: u32,
    body: &Body,
    data: &[u8],
    objects: &mut Objects,
) -> R<Frame> {
    if (MIN_PASTE..=3 * MAX_BASE).contains(&data.len()) {
        if let Some((_, overlay)) = drawing(body) {
            if data.len() <= MAX_BASE && overlay.pasted().is_some() {
                let packed = compress(data)?;
                if (MIN_PASTE..=PIECE).contains(&packed.len()) {
                    if let Some(drawing) =
                        Drawing::pack(body, data, packed.len().saturating_sub(256))
                    {
                        let sealed = log.vault.encrypt(Kind::Data, &drawing, "weft/frame/3")?;
                        objects.insert(Vault::id(&sealed), sealed);
                        return Ok(Frame::Drawing);
                    }
                }
                return pack(&log.vault, packed, objects);
            }
            if let Some(anchor) = log
                .anchor
                .get(generation)
                .filter(|a| current(log, &a.sealed))
            {
                if let Some(frame) = anchor.predict(body, data) {
                    // A compact move should be small even against the best
                    // possible ordinary compression (bounded 256:1).
                    let cost = encode(&frame)?.len() + 128;
                    if cost < data.len() / 256 || cost < compress(data)?.len() {
                        objects.insert(anchor.id.clone(), anchor.sealed.clone());
                        return Ok(frame);
                    }
                }
            }
        }
    }
    pack(&log.vault, compress(data)?, objects)
}

#[cfg(test)]
mod tests;
