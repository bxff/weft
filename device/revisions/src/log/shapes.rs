//! Each edited object carries the incarnation its author actually saw.
//! A stroke and its browser binding move together. Opacity and sibling
//! order can be edited independently, but never cross a deletion.
use super::*;
use crate::ink::Portable;
use crate::overlay::{version, Overlay, Shape};
use serde_json::Value;
use std::collections::HashSet;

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

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Update {
    edits: BTreeMap<String, (Record, Record)>,
    force: bool,
}

impl Update {
    pub fn capture(before: Option<&[u8]>, after: &[u8], force: bool) -> R<Self> {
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

    pub fn validate(&self) -> R<()> {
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
            for (row, seen) in [(prior, &mut before), (next, &mut after)] {
                row.deletion()?;
                if let Some(shape) = row.read(id)? {
                    shape.projections(|p| seen.insert(p)).ok_or(INVALID)?;
                }
            }
        }
        Ok(())
    }
}

pub(super) struct Projection {
    pub bytes: Vec<u8>,
    pub claims: BTreeMap<Portable, usize>,
    layers: Vec<Option<Portable>>,
    obsolete: HashSet<Portable>,
}

impl Projection {
    /// A claimed stroke must be attached to the original native layer.
    /// Older records without a layer still have to agree on one parent.
    pub(super) fn check(&self, page: &[u8]) -> R<()> {
        let live = ink::live_lines(page).ok_or(UNREADABLE)?;
        let mut layers = self.layers.clone();
        for (id, &owner) in &self.claims {
            let parent = live.get(id).ok_or(UNREADABLE)?.1;
            if *layers[owner].get_or_insert(parent) != parent {
                return Err(UNREADABLE);
            }
        }
        Ok(())
    }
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
    // Keep only concurrent renders until the next edit based on the
    // materialized object. A native linked move can outrank a browser edit,
    // or a competing redraw can erase a prefix the other writer reused.
    alternatives: Vec<Shape>,
}

#[derive(Default)]
struct Drawing {
    bindings: BTreeMap<String, Binding>,
    tombstones: BTreeMap<String, Value>,
    obsolete: HashSet<Portable>,
}

impl Drawing {
    fn collect(path: &Path, have: Option<&[Have]>) -> R<Self> {
        let mut page = Self::default();
        for located in path.values().filter(|v| v.visible(have)) {
            let update = match &located.data {
                Change::Remove => {
                    page = Self::default();
                    continue;
                }
                Change::Shapes(u) => u,
                _ => return Err(INVALID),
            };
            for (id, (prior, next)) in &update.edits {
                page.edit(id, prior, next, update.force)?;
            }
        }
        Ok(page)
    }

    fn edit(&mut self, id: &str, prior: &Record, next: &Record, force: bool) -> R<()> {
        let before = prior.read(id)?;
        let after = next.read(id)?;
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
                alternatives,
            },
        );
        Ok(())
    }

    fn competing(&self) -> bool {
        self.bindings.values().any(|b| !b.alternatives.is_empty())
    }

    fn finish(mut self, page: Option<&[u8]>) -> R<Projection> {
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
        for (id, mut binding) in self.bindings {
            let mut shape = binding.current;
            let affected = |s: &Shape| s.projections(|p| !erased.contains(&p)).is_none();
            if !binding.alternatives.is_empty() && affected(&shape) {
                self.obsolete.extend(claims(&shape)?);
                if let Some(index) = binding.alternatives.iter().rposition(|s| !affected(s)) {
                    let mut valid = binding.alternatives.swap_remove(index);
                    style(&mut valid, &shape, None, true);
                    shape = valid;
                } else {
                    // Separate tablet gestures can both have left their
                    // mark. Follow surviving moves before testing whether
                    // an entire glyph suffix has gone.
                    let origins = origins
                        .get_or_insert_with(|| page.and_then(ink::live_line_origins))
                        .as_ref()
                        .ok_or(UNREADABLE)?;
                    shape
                        .recover_moves(&binding.alternatives, &erased, origins)
                        .ok_or(UNREADABLE)?;
                    let mut changes = ink::LineChanges::default();
                    changes
                        .erased
                        .extend(claims(&shape)?.into_iter().filter(|p| erased.contains(p)));
                    if shape.rebind(&changes).is_none() {
                        self.tombstones.insert(id, shape.data["version"].take());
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
        self.obsolete.retain(|p| !owners.contains_key(p));
        #[derive(Serialize)]
        struct Sheet {
            shapes: Vec<Shape>,
            #[serde(skip_serializing_if = "BTreeMap::is_empty")]
            tombstones: BTreeMap<String, Value>,
        }
        let bytes = serde_json::to_vec(&Sheet {
            shapes: rows,
            tombstones: self.tombstones,
        })
        .map_err(|_| INVALID)?;
        Ok(Projection {
            bytes,
            claims: owners,
            layers,
            obsolete: self.obsolete,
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
    let drawing = Drawing::collect(path, have)?;
    let page = if drawing.competing() {
        let id = key.strip_suffix("/overlay").ok_or(INVALID)?;
        log.view(&format!("{id}/ink"), source)?
            .bytes(log, |_| Err(UNREADABLE))?
    } else {
        None
    };
    drawing.finish(page.as_deref())
}

pub(super) fn project(
    _log: &Log,
    _key: &str,
    path: &Path,
    have: Option<&[Have]>,
    page: &ink::NativeCheckpoint,
) -> R<Option<ink::NativeCheckpoint>> {
    let drawing = Drawing::collect(path, have)?;
    if drawing.obsolete.is_empty() && !drawing.competing() {
        return Ok(None);
    }
    let mut projection = drawing.finish(Some(page.page()))?;
    if projection.obsolete.is_empty() {
        return Ok(None);
    }
    let live = ink::live_lines(page.page()).ok_or(UNREADABLE)?;
    projection.obsolete.retain(|id| live.contains_key(id));
    if projection.obsolete.is_empty() {
        return Ok(None);
    }
    let mut after = page.page().to_vec();
    ink::retire_lines(&mut after, projection.obsolete).ok_or(UNREADABLE)?;
    let derived = ink::native_changes(Some(page.page()), &after).ok_or(UNREADABLE)?;
    ink::native_apply(Some(page), &[derived])
        .map(Some)
        .ok_or(UNREADABLE)
}

#[cfg(test)]
mod tests;
