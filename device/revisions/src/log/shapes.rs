//! Each edited object carries the incarnation its author actually saw.
//! A stroke and its browser binding move together. Opacity and sibling
//! order can be edited independently, but never cross a deletion.
use super::*;
use crate::ink::Portable;
use crate::overlay::{exact_json, version, FreshAppend, Overlay, Shape};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::HashSet;
use std::sync::{Arc, Mutex, Weak};

mod motion;
pub(super) use motion::{Paths, Poses};

#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
struct Record {
    shape: Option<String>,
    // Keep this even on edits which don't change the tombstone. A delayed
    // opacity edit can have a newer timestamp than a complete re-creation.
    deleted: Option<String>,
}

impl Record {
    fn read(&self, id: &str) -> R<Option<Shape>> {
        let Some(raw) = &self.shape else {
            return Ok(None);
        };
        #[cfg(test)]
        tests::RECORDS.set(tests::RECORDS.get() + 1);
        let mut shape: Shape = serde_json::from_str(raw).map_err(|_| INVALID)?;
        if shape.id != id || !raw.trim_start().starts_with('{') {
            return Err(INVALID);
        }
        shape.validate().ok_or(INVALID)?;
        Ok(Some(shape))
    }

    fn deletion(&self) -> R<Option<Value>> {
        let Some(raw) = &self.deleted else {
            return Ok(None);
        };
        let stamp = serde_json::from_str(raw).map_err(|_| INVALID)?;
        if !version(&stamp) {
            return Err(INVALID);
        }
        Ok(Some(stamp))
    }
}

fn records(bytes: Option<&[u8]>) -> R<BTreeMap<String, Record>> {
    let page = Overlay::read(bytes).ok_or(INVALID)?;
    let mut out = BTreeMap::<String, Record>::new();
    for shape in page.shapes {
        let raw = serde_json::to_string(&shape).map_err(|_| INVALID)?;
        out.entry(shape.id).or_default().shape = Some(raw);
    }
    for (id, deleted) in page.tombstones {
        out.entry(id).or_default().deleted = Some(deleted.to_string());
    }
    Ok(out)
}

#[derive(Default)]
struct ParsedRecord { shape: Option<Shape>, deleted: Option<Value> }
impl ParsedRecord {
    fn exactly_same(&self, other: &Self) -> bool {
        let shape = match (&self.shape,&other.shape) {
            (None,None) => true,
            (Some(a),Some(b)) => a.id == b.id && a.props.get() == b.props.get() && exact_json(&a.data,&b.data),
            _=>false,
        };
        shape && match (&self.deleted,&other.deleted) {
            (None,None) => true, (Some(a),Some(b)) => exact_json(a,b), _=>false,
        }
    }
    fn encode(self) -> R<Record> {
        Ok(Record {
            shape:self.shape.map(|s|serde_json::to_string(&s).map_err(|_| INVALID)).transpose()?,
            deleted:self.deleted.map(|v|v.to_string()),
        })
    }
}
fn parsed_records(bytes: Option<&[u8]>) -> R<BTreeMap<String,ParsedRecord>> {
    // Never bypass full sheet validation, including duplicate native claims.
    Ok(records_from_validated(Overlay::read(bytes).ok_or(INVALID)?))
}
fn records_from_validated(page: Overlay) -> BTreeMap<String,ParsedRecord> {
    let mut out=BTreeMap::<String,ParsedRecord>::new();
    for s in page.shapes { let id=s.id.clone(); out.entry(id).or_default().shape=Some(s); }
    for (id,tombstone) in page.tombstones { out.entry(id).or_default().deleted=Some(tombstone); }
    out
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Update {
    edits: BTreeMap<String, (Record, Record)>,
    force: bool,
}

impl Update {
    pub fn capture(before: Option<&[u8]>, after: &[u8], force: bool) -> R<Self> {
        let result = Self::capture_parsed(before,after,force);
        #[cfg(test)]
        assert!(result == Self::capture_reference(before,after,force),
            "lazy row serialization changed canonical signed record edits");
        result
    }

    fn capture_parsed(before: Option<&[u8]>, after: &[u8], force: bool) -> R<Self> {
        Self::capture_records(parsed_records(before)?, parsed_records(Some(after))?, force)
    }

    pub(super) fn capture_validated(old: Overlay, next: Overlay) -> R<Self> {
        Self::capture_records(records_from_validated(old),records_from_validated(next),false)
    }

    // Only the opaque proof from complete fresh-append reconciliation can
    // enter here. Every old row has already been compared canonically and
    // retained, every new row is globally unique and all old/new claims
    // are valid. Build the signed map solely from fresh validated rows.
    pub(super) fn capture_fresh_append(append: FreshAppend) -> R<Self> {
        let mut edits = BTreeMap::new();
        for shape in append.into_rows() {
            let id = shape.id.clone();
            let value = ParsedRecord { shape: Some(shape), deleted: None }.encode()?;
            if edits.insert(id, (Record::default(), value)).is_some() {
                return Err(INVALID);
            }
        }
        let out = Self { edits, force: false };
        out.validate()?;
        Ok(out)
    }

    fn capture_records(old:BTreeMap<String,ParsedRecord>,mut next:BTreeMap<String,ParsedRecord>,force:bool) -> R<Self> {
        let mut edits=BTreeMap::new();
        for (id,prior) in old {
            let value=next.remove(&id).unwrap_or_default();
            if !force && prior.exactly_same(&value) { continue; }
            let (prior,value)=(prior.encode()?,value.encode()?);
            // A conservative mismatch in the fast test still uses canonical equality.
            if force || prior != value { edits.insert(id,(prior,value)); }
        }
        for (id,value) in next { edits.insert(id,(Record::default(),value.encode()?)); }
        let out=Self{edits,force};out.validate()?;Ok(out)
    }

    #[cfg(test)]
    fn capture_reference(before: Option<&[u8]>, after: &[u8], force: bool) -> R<Self> {
        let old = records(before)?;
        let mut next = records(Some(after))?;
        let mut edits = BTreeMap::new();
        for (id, prior) in old {
            let value = next.remove(&id).unwrap_or_default();
            if force || prior != value {
                edits.insert(id, (prior, value));
            }
        }
        for (id, value) in next {
            edits.insert(id, (Record::default(), value));
        }
        let out = Self { edits, force };
        out.validate()?;
        Ok(out)
    }

    pub fn empty(&self) -> bool {
        self.edits.is_empty()
    }

    // A verified tablet erase can supply a derived deletion stamp.
    // When a new redraw carries that stamp forward, record the actual
    // signed predecessor. Otherwise a merge sees an unknown lifetime
    // and discards the new strokes as stale.
    pub(super) fn bind_recreations(&mut self, log: &Log, key: &str, observed: &[Have]) -> R<()> {
        let recreation = |(old, next): &(Record, Record)| {
            old.shape.is_none()
                && old.deleted.is_some()
                && old.deleted == next.deleted
                && next.shape.is_some()
        };
        if self.force || !self.edits.values().any(recreation) {
            return Ok(());
        }
        let Some(path) = log.paths.get(key) else {
            return Ok(());
        };
        let main = missing(observed, &log.archived)?;
        let source = Some(main.as_slice());
        let Ok(delta::Cached::File(delta::File::Inline(view))) = log.view(key, source) else {
            return Ok(());
        };
        let paper = log.paper_scope(source)?;
        let raw = fold(log, key, path, paper.for_key(key).or(source), source)?;
        if view == raw.bytes {
            return Ok(());
        }
        let displayed = records(Some(&view))?;
        let mut signed = records(Some(&raw.bytes))?;
        for (id, pair) in &mut self.edits {
            if recreation(pair) && displayed.get(id) == Some(&pair.0) {
                if let Some(prior) = signed.remove(id).filter(|old| old.shape.is_some()) {
                    pair.0 = prior;
                }
            }
        }
        self.validate()
    }

    pub fn validate(&self) -> R<()> {
        self.receive("", &mut None)
    }

    pub(super) fn receive(&self, key: &str, replay: &mut Option<Replay>) -> R<()> {
        let mut before = HashSet::new();
        let mut after = HashSet::new();
        for (id, (prior, next)) in &self.edits {
            if id.is_empty() || id.len() > 1024 {
                return Err(INVALID);
            }
            // Dropping a shape without a deletion boundary would let a
            // delayed style write affect a new lifetime of that shape.
            if !self.force
                && prior.shape.is_some()
                && next.shape.is_none()
                && prior.deleted == next.deleted
            {
                return Err(INVALID);
            }
            let mut old = None;
            for (first, row, seen) in [(true, prior, &mut before), (false, next, &mut after)] {
                row.deletion()?;
                let shape = row.read(id)?;
                if let Some(s) = &shape {
                    s.projections(|p| seen.insert(p)).ok_or(INVALID)?;
                }
                // A cold reader still releases one row before parsing the next.
                if let Some(r) = replay.as_mut().filter(|r| r.key == key) {
                    if first {
                        old = shape;
                    } else if r
                        .drawing
                        .edit(id, prior, next, self.force, old.take(), shape)
                        .is_err()
                    {
                        *replay = None;
                    }
                }
            }
        }
        Ok(())
    }
}

#[derive(Clone)]
pub(super) struct Projection {
    pub bytes: Vec<u8>,
    pub claims: BTreeMap<Portable, usize>,
    // Set only by ordinary full projection of untouched fresh rows. A
    // partial projection update must never carry it over.
    append_certified: bool,
    // Offsets originate only from this projection's own canonical serializer.
    // Each update keeps the certified slices for unchanged bindings. Only
    // changed rows need decoding once the original sheet has been checked.
    // This proves only overlay structure, not native validity.
    #[cfg(unix)]
    rows: Option<Vec<std::ops::Range<usize>>>,
    #[cfg(unix)]
    checked_rows: bool,
    layers: Vec<Option<Portable>>,
    obsolete: Retired,
}

impl Projection {
    pub(super) fn covers_run(&self, run: ink::PenRun) -> bool {
        self.claims
            .first_key_value()
            .is_some_and(|(id, _)| *id >= run.first)
            && self
                .claims
                .last_key_value()
                .is_some_and(|(id, _)| *id <= run.last)
            && self
                .layers
                .iter()
                .all(|layer| layer.is_none_or(|id| id == run.parent))
    }

    /// A claimed stroke must be attached to the original native layer.
    /// Older records without a layer still have to agree on one parent.
    pub(super) fn check(&self, page: &[u8], original: bool) -> R<()> {
        let live = ink::binding_lines(page, original).ok_or(UNREADABLE)?;
        let mut layers = self.layers.clone();
        for (id, &owner) in &self.claims {
            let parent = live.get(id).ok_or(UNREADABLE)?.1;
            if *layers[owner].get_or_insert(parent) != parent {
                return Err(UNREADABLE);
            }
        }
        Ok(())
    }

    // v2 and older v3 writers could save a tablet erase without writing
    // the browser file. Reconstruct only a failed view, never a signed row.
    pub(super) fn witnessed_erases(
        &self,
        log: &Log,
        shapes: &Path,
        name: &str,
        have: Option<&[Have]>,
        page: &[u8],
    ) -> Option<Vec<u8>> {
        let ink = log.paths.get(name)?;
        let live = ink::live_lines(page)?;
        let erased: HashSet<_> = self
            .claims
            .keys()
            .filter(|id| !live.contains_key(*id))
            .copied()
            .collect();
        let layers = ink::erased_pen_layers(page, &erased)?;
        if erased.is_empty() || erased.len() != layers.len() {
            return None;
        }
        let overlay = Overlay::read(Some(&self.bytes))?;
        let mut sources = BTreeMap::new();
        for (index, shape) in overlay.shapes.iter().enumerate() {
            let mut affected = false;
            let mut layer = self.layers[index];
            shape.projections(|id| {
                affected |= erased.contains(&id);
                let parent = live.get(&id).map_or_else(|| layers[&id], |p| p.1);
                *layer.get_or_insert(parent) == parent
            })?;
            if affected {
                original_bindings(log, shapes, have, shape, &mut sources)?;
            }
        }
        let successors: HashSet<_> = ink::live_line_origins(page)?.into_values().collect();
        for (source, bindings) in sources {
            let assignment = shapes.get(source)?;
            // A v2 binding still requires its original migration receipts.
            let direct = assignment.imported.is_none();
            let seen = observations(log, source, assignment, direct)?;
            let observed =
                |at: &Rank| at.stream == source.stream && (at == source || at.in_set(seen));
            let mut inputs = Vec::new();
            let mut boundary: Option<&Rank> = None;
            let mut pending = bindings
                .iter()
                .copied()
                .filter(|id| erased.contains(id))
                .collect::<HashSet<_>>();
            // Use native observations directly. A materialized page may
            // include synthetic erasures of losing browser redraws.
            for (at, entry) in ink.iter().filter(|(_, v)| v.visible(have)) {
                if observed(at) {
                    let prior = observations(log, at, entry, direct)?;
                    // Native observations can be concurrent. A replacement
                    // must account for every input in this page lifetime.
                    if matches!(entry.data, Change::Native(_)) {
                        if boundary.is_some_and(|rank| !rank.in_set(prior)) {
                            return None;
                        }
                    } else {
                        if matches!(entry.data, Change::Remove) {
                            inputs.clear();
                        } else if !missing(&inputs, prior).ok()?.is_empty() {
                            return None;
                        }
                        boundary = Some(at);
                    }
                    inventory::add(&mut inputs, &at.writer, at.seq);
                } else if !matches!(entry.data, Change::Native(_)) {
                    return None;
                } else if !pending.is_empty()
                    && at.stream == source.stream
                    // v3 can supply only an omitted update, never
                    // override an explicit simultaneous overlay edit.
                    && (!direct || entry.imported.is_none() && !shapes.contains_key(at))
                    && observations(log, at, entry, direct)
                        .is_some_and(|later| observed_assignment(source, seen, later))
                {
                    let Change::Native(edit) = &entry.data else {
                        return None;
                    };
                    for (id, layer) in edit.erased_pens(&pending)? {
                        if layers.get(&id) != Some(&layer) {
                            return None;
                        }
                        pending.remove(&id);
                    }
                }
            }
            if !pending.is_empty() {
                return None;
            }
            let before = delta::binding_page(log, name, ink, have, &observed)?;
            let prior = ink::live_lines(before.page())?;
            let origins = ink::live_line_origins(before.page())?;
            let changes = ink::line_changes(before.page(), page)?;
            for id in bindings {
                let pen = prior.get(&id)?;
                if let Some(parent) = layers.get(&id) {
                    if *parent != pen.1
                        || !changes.erased.contains(&id)
                        || successors.contains(origins.get(&id).unwrap_or(&id))
                    {
                        return None;
                    }
                } else if live.get(&id) != Some(pen) {
                    return None;
                }
            }
        }
        overlay.apply_archived_erases(page, erased)
    }
}

// Native-only saves from older v3 writers did not carry the importer
// marker. Use only this stream's own complete, signed observation, never
// a relayed contribution, named draft or a migration lacking its proof.
fn observations<'a>(
    log: &'a Log,
    at: &Rank,
    entry: &'a Located,
    direct: bool,
) -> Option<&'a [Have]> {
    if let Some(seen) = &entry.imported {
        return Some(seen);
    }
    let receipt = log.timeline.get(at)?;
    (direct
        && !entry.archive
        && entry.publications.contains(at)
        && at.stream == log.scope()
        && !log.waiting.contains(at)
        && receipt.owner.is_none()
        && receipt.legacy.is_empty()
        && receipt.named_draft.is_none())
    .then_some(&receipt.seen)
}

// A repeat or erase cannot cite just the last assignment and omit
// the original binding or its native page.
fn observed_assignment(source: &Rank, before: &[Have], later: &[Have]) -> bool {
    source.in_set(later) && missing(before, later).is_ok_and(|gaps| gaps.is_empty())
}

// A forced v2 assignment can remap some placements without touching
// the rest. Compare the exact object with only those two fields masked.
fn same_slots(old: &Shape, mut next: Shape) -> Option<()> {
    let before = old.data["rendered"].as_array()?;
    let after = next.data["rendered"].as_array_mut()?;
    if before.len() != after.len() {
        return None;
    }
    for (a, b) in before.iter().zip(after) {
        let prior = a["items"].as_array()?;
        let items = b["items"].as_array_mut()?;
        if prior.len() != items.len() {
            return None;
        }
        for (source, item) in prior.iter().zip(items) {
            item["authorUuid"] = source["authorUuid"].clone();
            item["clock"] = source["clock"].clone();
        }
    }
    old.same_source(&next).then_some(())
}

fn original_bindings<'a>(
    log: &'a Log,
    path: &'a Path,
    have: Option<&[Have]>,
    shape: &Shape,
    sources: &mut BTreeMap<&'a Rank, Vec<Portable>>,
) -> Option<()> {
    let mut positions = claims(shape)
        .ok()?
        .into_iter()
        .map(Some)
        .collect::<Vec<_>>();
    let mut expected = None;
    let mut republished: Option<(&Rank, &[Have], &Record)> = None;
    for (at, entry) in path.iter().rev().filter(|(_, v)| v.visible(have)) {
        let Change::Shapes(update) = &entry.data else {
            return None;
        };
        let Some((prior, next)) = update.edits.get(&shape.id) else {
            continue;
        };
        let current = next.read(&shape.id).ok()??;
        let old = prior.read(&shape.id).ok()?;
        if !update.force
            && prior.deleted == next.deleted
            && old.as_ref().is_some_and(|s| s.same_projection(&current))
        {
            continue;
        }
        let seen = observations(log, at, entry, !update.force && republished.is_none())?;
        if !expected.as_ref().unwrap_or(shape).same_source(&current)
            || republished.is_some_and(|(later, observations, expected)| {
                at.stream != later.stream
                    || !observed_assignment(at, seen, observations)
                    || next.deleted != expected.deleted
            })
        {
            return None;
        }
        // Stop each claim at the exact assignment which introduced
        // this ID in this part and position. A replacement must prove
        // its own native placement and cannot inherit an older erase.
        if update.force && prior.deleted == next.deleted {
            if let Some(previous) = old.filter(|old| same_slots(old, current).is_some()) {
                for (slot, prior_id) in positions.iter_mut().zip(claims(&previous).ok()?) {
                    if slot.is_some_and(|id| id != prior_id) {
                        sources.entry(at).or_default().push(slot.take()?);
                    }
                }
                if positions.iter().all(Option::is_none) {
                    return Some(());
                }
                expected = Some(previous);
                republished = Some((at, seen, prior));
                continue;
            }
        }
        sources
            .entry(at)
            .or_default()
            .extend(positions.into_iter().flatten());
        return Some(());
    }
    None
}

const STYLE: [(&str, &str, &str); 2] = [
    ("opacity", "opacityVersion", "kind"),
    ("browserIndex", "browserIndexVersion", "parentId"),
];

// Apply a presentation value and its stamp as one field. A legacy record
// without an explicit field stamp inherits the *donor's* object version.
fn style(target: &mut Shape, source: &Shape, base: Option<&Shape>, changed: bool) {
    for (field, stamp, owner) in STYLE {
        if target.data[owner] != source.data[owner] {
            continue;
        }
        if let Some(base) = base {
            let edited = if changed { &source.data } else { &target.data };
            let newer = edited[field] != base.data[field]
                || edited[stamp] != base.data[stamp]
                || edited[owner] != base.data[owner];
            if newer != changed {
                continue;
            }
        }
        if let Some(value) = source.data.get(field) {
            target.data[field] = value.clone();
            if let Some(clock) = source.data.get(stamp) {
                target.data[stamp] = clock.clone();
            } else if source.data["version"] != target.data["version"] {
                target.data[stamp] = source.data["version"].clone();
            } else {
                target.data.as_object_mut().unwrap().remove(stamp);
            }
        } else {
            let attrs = target.data.as_object_mut().unwrap();
            attrs.remove(field);
            attrs.remove(stamp);
        }
    }
}

fn claims(shape: &Shape) -> R<Vec<Portable>> {
    let mut ids = vec![];
    shape
        .projections(|id| {
            ids.push(id);
            true
        })
        .ok_or(INVALID)?;
    Ok(ids)
}

struct Binding {
    current: Shape,
    // Remains true only for untouched new validated assignments. Any
    // merge, style edit, deletion/recreation or forced restore clears it.
    fresh_draw: bool,
    // Keep only concurrent renders until the next edit based on the
    // materialized object. A native linked move can outrank a browser edit,
    // or a competing redraw can erase a prefix the other writer reused.
    alternatives: Vec<Shape>,
}

// The fast path is restricted to rows without native placements. The ordinary
// serializer, binding recovery and historical selection handle all other cases.
impl Binding {
    fn simple(&self) -> bool {
        let data = &self.current.data;
        self.alternatives.is_empty()
            && !self.current.has_native_placements()
            && data.get("shapeId").is_none()
            && data.get("props").is_none()
            && plain(data, 8)
    }
}

fn plain(value: &Value, depth: u8) -> bool {
    match value {
        Value::Object(fields) => {
            depth > 0
                && fields
                    .iter()
                    .all(|(k, v)| !k.starts_with('$') && plain(v, depth - 1))
        }
        Value::Array(rows) => depth > 0 && rows.iter().all(|v| plain(v, depth - 1)),
        _ => true,
    }
}

#[cfg(unix)]
const MAX_SHEET: usize = 2 << 20;
#[cfg(unix)]
const MAX_ROWS: usize = 32768;

#[cfg(unix)]
enum Row<'a> {
    Existing(&'a [u8]),
    Added(&'a Shape),
}

#[cfg(unix)]
fn sheet<'a>(
    rows: impl ExactSizeIterator<Item = Row<'a>>,
    tombstones: &BTreeMap<String, Value>,
    capacity: usize,
) -> Option<(Vec<u8>, Vec<std::ops::Range<usize>>)> {
    use std::io::{self, Write};

    // Do not build an oversized speculative buffer before falling back to
    // the ordinary serializer. Bound bytes while writing, not wire sizes.
    struct Limit(Vec<u8>);
    impl Write for Limit {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            let size = self
                .0
                .len()
                .checked_add(bytes.len())
                .filter(|size| *size <= MAX_SHEET)
                .ok_or_else(|| io::Error::other("oversized speculative sheet"))?;
            if size > self.0.capacity() {
                let capacity = self.0.capacity().saturating_mul(2).max(size).min(MAX_SHEET);
                self.0
                    .try_reserve_exact(capacity - self.0.len())
                    .map_err(io::Error::other)?;
            }
            self.0.extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    if rows.len() > MAX_ROWS {
        return None;
    }
    let mut spans = Vec::with_capacity(rows.len());
    // Reserve only normalized rendered bytes, never the signed wire length.
    let mut bytes = Limit(Vec::with_capacity(capacity.min(MAX_SHEET)));
    bytes.write_all(br#"{"shapes":["#).ok()?;
    for row in rows {
        if !spans.is_empty() {
            bytes.write_all(b",").ok()?;
        }
        let start = bytes.0.len();
        match row {
            Row::Existing(raw) => bytes.write_all(raw).ok()?,
            Row::Added(s) => {
                #[cfg(test)]
                tests::ROW_WRITES.set(tests::ROW_WRITES.get() + 1);
                serde_json::to_writer(&mut bytes, s).ok()?;
            }
        }
        spans.push(start..bytes.0.len());
    }
    bytes.write_all(b"]").ok()?;
    if !tombstones.is_empty() {
        // Record::deletion checked each stamp in isolation. Only reuse
        // shallow, ordinary JSON that also fits at its final nesting depth.
        if !tombstones.values().all(|v| version(v) && plain(v, 8)) {
            return None;
        }
        bytes.write_all(br#","tombstones":"#).ok()?;
        serde_json::to_writer(&mut bytes, tombstones).ok()?;
    }
    bytes.write_all(b"}").ok()?;
    Some((bytes.0, spans))
}

// The Shape is the exact, already validated plain draw-native record;
// only the serializer's shallow spelling needs this conservative depth bound.
#[cfg(unix)]
fn direct_fresh_draw(shape: &Shape, raw: &[u8]) -> bool {
    shape.data["kind"] == "draw-native"
        && shape.data["state"] == "live"
        && raw.iter().filter(|&&b| b == b'{' || b == b'[').take(65).count() <= 64
}

#[cfg(unix)]
impl Projection {
    pub(super) fn checked_simple_sheet(&self) -> bool {
        self.checked_rows && self.rows.is_some()
    }

    // The selected prior drawing and its spans have identical BTreeMap
    // order. Mark touched rows before edit can remove or reorder them.
    fn invalidate(&mut self, drawing: &Drawing, update: &Update) {
        if let Some(rows) = &mut self.rows {
            debug_assert_eq!(rows.len(), drawing.bindings.len());
            for (id, span) in drawing.bindings.keys().zip(rows) {
                if update.edits.contains_key(id) {
                    *span = 0..0;
                }
            }
        }
    }

    // Unchanged bindings retain their exact bytes and layer. A changed
    // binding must come from the resolved drawing, not the wire record
    // (a stale edit may be ignored, merged or superseded). The caller
    // still proves native ownership against the selected page.
    fn updated(old: Self, drawing: &Drawing, update: &Update) -> Option<Self> {
        if update.force || update.edits.is_empty() {
            return None;
        }
        Self::updated_by(old, drawing, false, |id| update.edits.contains_key(id))
    }

    fn updated_by(
        mut old: Self,
        drawing: &Drawing,
        fresh_validated: bool,
        touched: impl Fn(&str) -> bool,
    ) -> Option<Self> {
        old.append_certified = false;
        let n = drawing.bindings.len();
        if n > MAX_ROWS {
            return None;
        }
        let ranges = old.rows.take()?;
        if ranges.len() != old.layers.len() {
            return None;
        }
        // No certification work on ordinary cold, historical or native-only
        // materialization. Pay for the old sheet only when updating it.
        if !old.checked_rows {
            #[cfg(test)]
            tests::SHEET_CHECKS.set(tests::SHEET_CHECKS.get() + 1);
            let mut checked = 0;
            if !crate::overlay::checked_bound_overlay(&old.bytes, |p| {
                checked += 1;
                old.claims.contains_key(&p)
            }) || checked != old.claims.len()
            {
                return None;
            }
        }
        let mut positions = vec![None; ranges.len()];
        let mut prior = ranges
            .into_iter()
            .zip(std::mem::take(&mut old.layers))
            .enumerate()
            .filter(|(_, (span, _))| !span.is_empty());
        let mut rows = Vec::with_capacity(n);
        old.layers.reserve(n);
        for (at, (id, b)) in drawing.bindings.iter().enumerate() {
            if touched(id) {
                if !b.simple() || b.current.id != *id {
                    return None;
                }
                rows.push(Row::Added(&b.current));
                old.layers.push(b.current.layer());
            } else {
                let (before, (raw, layer)) = prior.next()?;
                rows.push(Row::Existing(old.bytes.get(raw)?));
                old.layers.push(layer);
                positions[before] = Some(at);
            }
        }
        if prior.next().is_some() {
            return None;
        }
        // Release all affected owners together, including deletions.
        // Otherwise a valid multi-row swap could appear to double-claim.
        old.claims.retain(|_, owner| {
            if let Some(at) = positions[*owner] {
                *owner = at;
                true
            } else {
                false
            }
        });
        let previous_claims = old.claims.len();
        for (at, row) in rows.iter().enumerate() {
            if let Row::Added(s) = row {
                s.projections(|p| old.claims.insert(p, at).is_none())?;
            }
        }
        if old.claims.len() > 32768 {
            return None;
        }
        let (bytes, ranges) = sheet(rows.into_iter(), &drawing.tombstones, old.bytes.len())?;
        let mut checked = 0;
        for (at, (id, binding)) in drawing.bindings.iter().enumerate() {
            if !touched(id) {
                continue;
            }
            let raw = &bytes[ranges[at].clone()];
            let shape = &binding.current;
            // This branch is reached only for entirely new rows already
            // parsed, normalized and validated by Update::receive. They
            // cannot have inherited presentation or geometry. Binding::simple
            // above also excludes serde's reserved keys and native placements.
            // The serializer generated this exact row from that Shape. Bound
            // the maximum possible JSON nesting (including raw props) far
            // below the overlay decoder's depth limit. Non-draw rows, deeply
            // nested values and all ordinary updates retain the full decoder.
            let direct = fresh_validated && direct_fresh_draw(shape, raw);
            #[cfg(test)] let previous_checked = checked;
            let mut owner = |p| {
                checked += 1;
                old.claims.get(&p) == Some(&at)
            };
            let ok = if direct {
                #[cfg(test)]
                tests::DIRECT_FRESH_ROWS.set(tests::DIRECT_FRESH_ROWS.get() + 1);
                let result = shape.projections(&mut owner).is_some();
                // The exact existing full row decoder is an independent
                // test oracle, including JSON syntax, nesting and ownership.
                #[cfg(test)]
                {
                    let mut count = 0;
                    let expected = crate::overlay::checked_bound_row(raw, id, |p| {
                        count += 1;
                        old.claims.get(&p) == Some(&at)
                    });
                    assert_eq!(result, expected);
                    assert_eq!(count, checked - previous_checked);
                }
                result
            } else {
                crate::overlay::checked_bound_row(raw, id, owner)
            };
            if !ok {
                return None;
            }
        }
        // Each new row's decoder rejects duplicate claims, and each claim
        // is bound to that exact row. Count equality rules out missing ones.
        if checked != old.claims.len() - previous_claims {
            return None;
        }
        old.obsolete = drawing.obsolete.clone();
        if !old.obsolete.0.is_empty() {
            for id in old.claims.keys() {
                old.obsolete.remove(id);
            }
        }
        old.bytes = bytes;
        old.rows = Some(ranges);
        old.checked_rows = true;
        Some(old)
    }
}

// A redraw typically retires a contiguous run of native clocks. Retain
// the exact set for late concurrent arrivals without keeping one allocation
// per old stroke. Removing the last bit frees the block.
#[derive(Clone, Default)]
struct Retired(BTreeMap<Portable, u64>);

impl Retired {
    fn slot((writer, clock): Portable) -> (Portable, u64) {
        ((writer, clock / 64), 1 << (clock % 64))
    }

    fn extend(&mut self, ids: impl IntoIterator<Item = Portable>) {
        for id in ids {
            let (slot, mask) = Self::slot(id);
            *self.0.entry(slot).or_default() |= mask;
        }
    }

    fn remove(&mut self, id: &Portable) {
        let (slot, mask) = Self::slot(*id);
        if let Some(bits) = self.0.get_mut(&slot) {
            *bits &= !mask;
            if *bits == 0 {
                self.0.remove(&slot);
            }
        }
    }

    fn contains(&self, id: &Portable) -> bool {
        let (slot, mask) = Self::slot(*id);
        self.0.get(&slot).is_some_and(|bits| bits & mask != 0)
    }
}

#[derive(Default)]
struct Drawing {
    bindings: BTreeMap<String, Binding>,
    tombstones: BTreeMap<String, Value>,
    obsolete: Retired,
}

// Replaying an overlay is shared by native ink and editable shapes. A path
// in one Log is append-only by rank (linking a fork resets the cache). A late
// lower rank or a different paper/history selection can change its middle.
// Reuse only an exact ordered prefix of the visible assignments.
#[derive(Default)]
pub(super) struct Replay {
    key: String,
    ranks: Vec<Rank>,
    drawing: Drawing,
    flat: Option<Projection>,
    // Only a public current read grants this. Ordinary internal prepare
    // views may materialize Replay but cannot qualify a later prepare.
    append_read: bool,
}

const MAX_REPLAY: usize = 4096;

type Slot = Mutex<Option<Replay>>;

struct Last(Weak<Slot>);

impl Drop for Last {
    fn drop(&mut self) {
        if let Some(old) = self.0.upgrade() {
            let previous = old.lock().unwrap().take();
            drop(previous);
        }
    }
}

#[derive(Default)]
pub(super) struct Cache(Arc<Slot>);

impl Clone for Cache {
    fn clone(&self) -> Self {
        Self::default()
    }
}

impl Cache {
    // Take a displayed drawing once, without trusting it for validation.
    // The ordinary collector checks the exact visible ranks again on use.
    pub(super) fn next(&self, log: &Log, body: &Body, at: &Rank) -> Option<Replay> {
        if !body.inherited.is_empty() || body.named_draft.is_some() {
            return None;
        }
        let mut slot = self.0.lock().unwrap();
        let prior = slot.as_ref()?;
        let Change::Shapes(update) = body.edits.get(&prior.key)? else {
            return None;
        };
        // Registration invalidates this entry. A backlog cannot repeatedly
        // project the page until a reader materializes it again.
        let last = prior.ranks.last()?;
        if !log.cache.borrow().contains_key(&prior.key)
            || prior.ranks.len() >= MAX_REPLAY
            || last >= at
            || last.stream != at.stream
            || !last.in_set(&body.observed)
            || !prior.ranks.iter().eq(log.paths.get(&prior.key)?.keys())
        {
            return None;
        }
        // Spend at most one projected page on a comparable amount of edit
        // data. A small change to a large page waits for a real read.
        let mut bytes = 0usize;
        for (before, after) in update.edits.values() {
            if before.deleted.is_some() || after.deleted.is_some() {
                return None;
            }
            bytes += before.shape.as_ref()?.len() + after.shape.as_ref()?.len();
            if bytes > 2 << 20 {
                return None;
            }
        }
        if bytes < prior.flat.as_ref()?.bytes.len() {
            return None;
        }
        let mut replay = slot.take()?;
        replay.flat = None;
        replay.append_read = false;
        replay.ranks.push(at.clone());
        Some(replay)
    }

    pub(super) fn finish(&self, log: &Log, mut replay: Replay) {
        // Whether projection is possible is independent of accepting a save.
        if replay
            .ranks
            .last()
            .is_some_and(|r| !log.waiting.contains(r))
            && !replay.drawing.competing()
        {
            replay.flat = replay.drawing.finish(None).ok();
            self.keep(replay);
        }
    }

    pub(super) fn note_append_read(&self, key: &str, bytes: &[u8]) {
        let mut slot = self.0.lock().unwrap();
        if let Some(replay) = slot.as_mut().filter(|r| r.key == key) {
            replay.append_read = replay.flat.as_ref()
                .is_some_and(|flat| flat.append_certified && flat.bytes == bytes);
        }
    }

    // Read-only use of an already materialized one-hot drawing. The
    // caller resolves the paper selection before taking this mutex;
    // do not invoke any Log/view methods while the lock is held.
    pub(super) fn checked_fresh_append(
        &self,
        key: &str,
        path: &Path,
        have: Option<&[Have]>,
        prior: &[u8],
        edited: &[u8],
        old_run: ink::PenRun,
        next_run: ink::PenRun,
    ) -> Option<FreshAppend> {
        let slot = self.0.lock().unwrap();
        let replay = slot.as_ref()?;
        let flat = replay.flat.as_ref()?;
        if replay.key != key
            || !replay.append_read
            || !flat.append_certified
            || flat.bytes != prior
            || old_run.first.0 != old_run.last.0
            || !flat.covers_run(old_run)
            || !replay.ranks.iter().eq(path.iter()
                .filter(|(_, located)| located.visible(have))
                .map(|(rank, _)| rank))
        {
            return None;
        }
        if let Some(raw) = crate::overlay::reconcile_raw_prefix_fresh_append(
            prior, edited, old_run, next_run,
            |id| replay.drawing.bindings.contains_key(id),
        ) {
            return Some(raw);
        }
        crate::overlay::reconcile_checked_fresh_append(
            prior,
            replay.drawing.bindings.values().map(|b| &b.current),
            edited, old_run, next_run,
        )
    }

    #[cfg(test)]
    pub(super) fn evict_for_append_test(&self) {
        self.0.lock().unwrap().take();
    }

    fn collect(&self, key: &str, path: &Path, have: Option<&[Have]>) -> R<Replay> {
        let visible = || path.iter().filter(|(_, v)| v.visible(have));
        let prior = self.0.lock().unwrap().take();
        let mut replay = prior
            .filter(|old| {
                old.key == key
                    && visible()
                        .map(|(rank, _)| rank)
                        .take(old.ranks.len())
                        .eq(&old.ranks)
            })
            .unwrap_or_else(|| Replay {
                key: key.into(),
                ..Default::default()
            });
        let mut suffix = visible().skip(replay.ranks.len()).peekable();
        while let Some((at, located)) = suffix.next() {
            let _prior = replay.flat.take();
            replay.append_read = false;
            replay.ranks.push(at.clone());
            match &located.data {
                Change::Remove => replay.drawing = Drawing::default(),
                Change::Shapes(update) => {
                    #[cfg(unix)]
                    let prior = _prior.filter(|_| suffix.peek().is_none()).map(|mut flat| {
                        flat.invalidate(&replay.drawing, update);
                        flat
                    });
                    // A new bound drawing row with no prior assignment or
                    // tombstone is validated by the ordinary Record::read
                    // below. This does not advance the overlay cache before
                    // receive or shift projection work to signature checking.
                    #[cfg(unix)]
                    let fresh_validated = prior.is_some()
                        && !update.force
                        && !update.edits.is_empty()
                        && update.edits.iter().all(|(id, (before, after))| {
                            *before == Record::default()
                                && after.deleted.is_none()
                                && after.shape.is_some()
                                && !replay.drawing.bindings.contains_key(id)
                                && !replay.drawing.tombstones.contains_key(id)
                        });
                    for (id, (prior, next)) in &update.edits {
                        replay.drawing.edit(
                            id,
                            prior,
                            next,
                            update.force,
                            prior.read(id)?,
                            next.read(id)?,
                        )?;
                    }
                    // Only one new visible suffix is eligible. Never materialize
                    // every intermediate save in a backlog.
                    #[cfg(unix)]
                    if let Some(p) = prior {
                        replay.flat = if fresh_validated {
                            Projection::updated_by(p, &replay.drawing, true, |id| update.edits.contains_key(id))
                        } else {
                            Projection::updated(p, &replay.drawing, update)
                        };
                    }
                }
                _ => return Err(INVALID),
            }
        }
        Ok(replay)
    }

    /// Reuse only an already-completed whole-sheet structure check. Native
    /// validity is still established afresh by the ordinary delivery path.
    #[cfg(unix)]
    pub(super) fn certify_current(&self, key: &str, projection: &Projection, checked: usize) {
        let Some(rows) = projection.rows.as_ref().filter(|_| checked == projection.claims.len()) else {
            return;
        };
        let mut slot = self.0.lock().unwrap();
        let Some(flat) = slot.as_mut().filter(|r| r.key == key).and_then(|r| r.flat.as_mut()) else {
            return; // evicted, or a different selection/page was materialized
        };
        if flat.rows.as_ref() == Some(rows)
            && flat.bytes == projection.bytes
            && flat.claims == projection.claims
            && flat.layers == projection.layers
        {
            flat.checked_rows = true;
        }
    }

    fn keep(&self, replay: Replay) {
        // Do not retain every open notebook's expanded drawing. Only a Log
        // owns its data. Each worker remembers a weak eviction handle for
        // its last page. No lock is held during replay or a dependent read.
        thread_local! {
            static LAST: std::cell::Cell<Last> = const { std::cell::Cell::new(Last(Weak::new())) };
        }
        if replay.ranks.len() > MAX_REPLAY
            || replay.drawing.obsolete.0.len() > 8192
            || replay
                .flat
                .as_ref()
                .is_none_or(|p| p.bytes.len() > 2 << 20 || p.claims.len() > 32768)
        {
            return;
        }
        LAST.set(Last(Arc::downgrade(&self.0)));
        *self.0.lock().unwrap() = Some(replay);
    }
}

impl Replay {
    fn projection(mut self, log: &Log, page: Option<&[u8]>) -> R<Projection> {
        // Resolving competing renders depends on the actual native page,
        // including any concurrent erasure. Never memoize that choice.
        if self.drawing.competing() {
            return self.drawing.finish(page);
        }
        if self.flat.is_none() {
            self.flat = Some(self.drawing.finish(None)?);
        }
        let result = self.flat.as_ref().unwrap().clone();
        log.drawing.keep(self);
        Ok(result)
    }
}

impl Drawing {
    fn edit(
        &mut self,
        id: &str,
        prior: &Record,
        next: &Record,
        force: bool,
        before: Option<Shape>,
        after: Option<Shape>,
    ) -> R<()> {
        #[cfg(test)]
        tests::EDITS.set(tests::EDITS.get() + 1);
        let same_lifetime = prior.deleted == next.deleted;
        if !force
            && (prior.deletion()?.as_ref() != self.tombstones.get(id)
                || same_lifetime && before.is_some() && !self.bindings.contains_key(id))
        {
            // Only retire strokes added by the stale edit. Its predecessor
            // may have been deliberately released as free ink meanwhile.
            if let Some(shape) = after {
                let inherited: HashSet<_> = before
                    .as_ref()
                    .map(claims)
                    .transpose()?
                    .unwrap_or_default()
                    .into_iter()
                    .collect();
                self.obsolete.extend(
                    claims(&shape)?
                        .into_iter()
                        .filter(|p| !inherited.contains(p)),
                );
            }
            return Ok(());
        }
        let fresh_draw = !force
            && *prior == Record::default()
            && next.deleted.is_none()
            && before.is_none()
            && !self.bindings.contains_key(id)
            && !self.tombstones.contains_key(id);
        if let Some(deleted) = next.deletion()? {
            self.tombstones.insert(id.into(), deleted);
        } else {
            self.tombstones.remove(id);
        }
        let previous = self.bindings.remove(id);
        let Some(mut shape) = after else {
            if let Some(old) = previous {
                self.obsolete.extend(claims(&old.current)?);
            }
            // Removing an overlay can mean "keep as ink". The native edit,
            // not a missing binding, proves that these marks were erased.
            if let Some(before) = before {
                for p in claims(&before)? {
                    self.obsolete.remove(&p);
                }
            }
            return Ok(());
        };
        let mut alternatives = vec![];
        if let Some(mut old) = previous {
            let base = before.as_ref().filter(|_| !force && same_lifetime);
            if let Some(base) = base {
                if shape.same_projection(base) {
                    // Presentation-only edits cannot replace geometry or
                    // reattach an independently erased label.
                    style(&mut old.current, &shape, Some(base), true);
                    old.fresh_draw = false;
                    self.bindings.insert(id.into(), old);
                    return Ok(());
                }
                shape.keep_detached(&old.current);
                // Carry independent presentation fields across the redraw.
                // Only the fields *unchanged by this writer* are inherited.
                style(&mut shape, &old.current, Some(base), false);
            }
            self.obsolete.extend(claims(&old.current)?);
            if !force && same_lifetime && base.is_none_or(|b| !old.current.same_projection(b)) {
                alternatives = old.alternatives;
                alternatives.push(old.current);
            }
        }
        self.bindings.insert(
            id.into(),
            Binding {
                current: shape,
                fresh_draw,
                alternatives,
            },
        );
        Ok(())
    }

    fn competing(&self) -> bool {
        self.bindings.values().any(|b| !b.alternatives.is_empty())
    }

    fn finish(&self, page: Option<&[u8]>) -> R<Projection> {
        #[cfg(test)]
        tests::FINISHES.set(tests::FINISHES.get() + 1);
        let mut obsolete = self.obsolete.clone();
        let mut tombstones = Cow::Borrowed(&self.tombstones);
        // Missing records are not erasures. Only explicit native tombstones
        // can make another concurrent render preferable to the latest one.
        let mut candidates = HashSet::new();
        for b in self
            .bindings
            .values()
            .filter(|b| !b.alternatives.is_empty())
        {
            for shape in std::iter::once(&b.current).chain(&b.alternatives) {
                candidates.extend(claims(shape)?);
            }
        }
        let erased = if candidates.is_empty() {
            HashSet::new()
        } else {
            ink::retired(page.ok_or(UNREADABLE)?, &candidates).ok_or(UNREADABLE)?
        };
        let mut rows = vec![];
        let mut owners = BTreeMap::new();
        let mut layers = vec![];
        let mut origins = None;
        #[cfg(unix)]
        let mut simple = true;
        #[cfg(unix)]
        let mut fresh = true;
        let mut append_certified = page.is_none()
            && self.tombstones.is_empty()
            && self.obsolete.0.is_empty()
            && self.bindings.len() <= 32768;
        for (id, binding) in &self.bindings {
            let mut shape = Cow::Borrowed(&binding.current);
            // Share the existing plain-row check where the Unix serializer
            // needs it. The data tree is shallow and cannot shadow fields;
            // bound raw props nesting independently, without serializing it.
            #[cfg(unix)]
            let need_simple = simple || append_certified;
            #[cfg(not(unix))]
            let need_simple = append_certified;
            let row_simple = need_simple && binding.simple()
                && binding.current.id.as_str() == id.as_str();
            #[cfg(unix)]
            if simple {
                simple = row_simple;
                fresh &= binding.fresh_draw;
            }
            if append_certified {
                append_certified = row_simple && binding.fresh_draw
                    && shape.data["kind"] == "draw-native"
                    && shape.data["state"] == "live"
                    && shape.data.get("parentId").is_none()
                    && shape.props.get().bytes()
                        .filter(|&b| b == b'{' || b == b'[').take(65).count() <= 64;
            }
            let affected = |s: &Shape| s.projections(|p| !erased.contains(&p)).is_none();
            if !binding.alternatives.is_empty() && affected(&shape) {
                obsolete.extend(claims(&shape)?);
                if let Some(index) = binding.alternatives.iter().rposition(|s| !affected(s)) {
                    let mut valid = binding.alternatives[index].clone();
                    style(&mut valid, &shape, None, true);
                    shape = Cow::Owned(valid);
                } else {
                    // Separate tablet gestures can both have left their
                    // mark. Follow surviving moves before testing whether
                    // an entire glyph suffix has gone.
                    let origins = origins
                        .get_or_insert_with(|| page.and_then(ink::live_line_origins))
                        .as_ref()
                        .ok_or(UNREADABLE)?;
                    shape
                        .to_mut()
                        .recover_moves(&binding.alternatives, &erased, origins)
                        .ok_or(UNREADABLE)?;
                    let mut changes = ink::LineChanges::default();
                    changes
                        .erased
                        .extend(claims(&shape)?.into_iter().filter(|p| erased.contains(p)));
                    if shape.to_mut().rebind(&changes).is_none() {
                        tombstones
                            .to_mut()
                            .insert(id.clone(), shape.to_mut().data["version"].take());
                        continue;
                    }
                }
            }
            shape
                .projections(|p| owners.insert(p, rows.len()).is_none())
                .ok_or(UNREADABLE)?;
            layers.push(shape.layer());
            rows.push(shape);
        }
        for id in owners.keys() {
            obsolete.remove(id);
        }
        #[derive(Serialize)]
        struct Sheet<'a> {
            shapes: &'a [Cow<'a, Shape>],
            #[serde(skip_serializing_if = "BTreeMap::is_empty")]
            tombstones: &'a BTreeMap<String, Value>,
        }
        let encode = || {
            serde_json::to_vec(&Sheet {
                shapes: &rows,
                tombstones: &tombstones,
            })
            .map_err(|_| INVALID)
        };
        #[cfg(unix)]
        let (bytes, ranges) = if simple && !owners.is_empty() {
            match sheet(rows.iter().map(|s| Row::Added(s)), &tombstones, 0) {
                Some((bytes, ranges)) => (bytes, Some(ranges)),
                None => (encode()?, None),
            }
        } else {
            (encode()?, None)
        };
        #[cfg(not(unix))]
        let bytes = encode()?;
        // Every row here is a directly validated fresh draw, with an
        // exact serializer range and globally unique ownership established
        // above. This is only a structural certificate; the caller still
        // proves native ownership against the current page normally.
        #[cfg(unix)]
        let checked_rows = simple && fresh && tombstones.is_empty()
            && ranges.as_ref().is_some_and(|spans| {
                spans.len() == rows.len()
                    && rows.iter().zip(spans).all(|(shape, span)| {
                        direct_fresh_draw(shape, &bytes[span.clone()])
                    })
            });
        #[cfg(all(test, unix))]
        if checked_rows {
            tests::COLD_FRESH_SHEETS.set(tests::COLD_FRESH_SHEETS.get() + 1);
            {
                let mut count = 0;
                assert!(crate::overlay::checked_bound_overlay(&bytes, |id| {
                    count += 1;
                    owners.contains_key(&id)
                }));
                assert_eq!(count, owners.len());
            }
        }
        Ok(Projection {
            append_certified: append_certified && !owners.is_empty(),
            bytes,
            #[cfg(unix)]
            rows: ranges,
            #[cfg(unix)]
            checked_rows,
            claims: owners,
            layers,
            obsolete,
        })
    }
}

pub(super) fn fold(
    log: &Log,
    key: &str,
    path: &Path,
    have: Option<&[Have]>,
    source: Option<&[Have]>,
) -> R<Projection> {
    let replay = log.drawing.collect(key, path, have)?;
    let page = if replay.drawing.competing() {
        let id = key.strip_suffix("/overlay").ok_or(INVALID)?;
        log.view(&format!("{id}/ink"), source)?
            .bytes(log, |_| Err(UNREADABLE))?
    } else {
        None
    };
    replay.projection(log, page.as_deref())
}

pub(super) fn project(
    log: &Log,
    key: &str,
    path: &Path,
    have: Option<&[Have]>,
    page: &ink::NativeCheckpoint,
) -> R<Option<ink::NativeCheckpoint>> {
    let mut replay = log.drawing.collect(key, path, have)?;
    if replay.drawing.obsolete.0.is_empty() && !replay.drawing.competing() {
        // An invalid overlay must not make otherwise independent ink unreadable.
        if replay.flat.is_none() {
            replay.flat = replay.drawing.finish(None).ok();
        }
        log.drawing.keep(replay);
        return Ok(None);
    }
    let projection = replay.projection(log, Some(page.page()))?;
    if projection.obsolete.0.is_empty() {
        return Ok(None);
    }
    let live = ink::live_lines(page.page()).ok_or(UNREADABLE)?;
    let obsolete: HashSet<_> = live
        .into_keys()
        .filter(|id| projection.obsolete.contains(id))
        .collect();
    if obsolete.is_empty() {
        return Ok(None);
    }
    let mut after = page.page().to_vec();
    ink::retire_lines(&mut after, obsolete).ok_or(UNREADABLE)?;
    let derived = ink::native_changes(Some(page.page()), &after).ok_or(UNREADABLE)?;
    ink::native_apply(Some(page), &[derived])
        .map(Some)
        .ok_or(UNREADABLE)
}

#[cfg(test)]
mod tests;

// Private measurement entry point. Not part of any saved candidate patch.
