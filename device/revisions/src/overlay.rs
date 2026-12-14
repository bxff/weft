//! Browser shapes own native lines by author UUID and clock, never by file-local slot.
use crate::ink::Portable;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{value::RawValue, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Deserialize, Serialize)]
struct Shape {
    #[serde(rename = "shapeId")]
    id: String,
    // The browser hashes JSON.stringify(props), including object key order.
    props: Box<RawValue>,
    #[serde(flatten)]
    data: Value,
    // Only a verified whole-object move supplies these bounds.
    #[serde(skip)]
    translated: Option<[(f64, f64); 2]>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Overlay {
    shapes: Vec<Shape>,
    #[serde(default)]
    tombstones: BTreeMap<String, Value>,
}

fn version(v: &Value) -> bool {
    v["ts"].is_number() && v["actor"].is_string()
}

// JavaScript breaks timestamp ties by UTF-16 code unit order.
fn newer(a: &Value, b: &Value) -> bool {
    fn actor(v: &Value) -> std::str::EncodeUtf16<'_> {
        v["actor"].as_str().unwrap().encode_utf16()
    }
    let (a_ts, b_ts) = (a["ts"].as_f64().unwrap(), b["ts"].as_f64().unwrap());
    a_ts > b_ts || a_ts == b_ts && actor(a).cmp(actor(b)).is_gt()
}

// JSON.stringify writes 145.0 as 145. A round trip through a browser
// must not change which native strokes a shape owns.
fn coordinate(n: f64) -> Option<Value> {
    if n.fract() == 0. && n.abs() < (1u64 << 53) as f64 {
        Some((n as i64).into())
    } else {
        serde_json::Number::from_f64(n).map(Value::Number)
    }
}

impl Overlay {
    fn read(bytes: Option<&[u8]>) -> Option<Self> {
        let Some(bytes) = bytes else {
            return Some(Self::default());
        };
        let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
        // Serde accepts positional arrays for structs; an overlay must be an object.
        if !bytes.trim_ascii_start().starts_with(b"{") {
            return None;
        }
        let mut page: Self = serde_json::from_slice(bytes).ok()?;
        let mut ids = HashSet::new();
        for shape in &mut page.shapes {
            // RawValue preserves the browser's key order but skips checking
            // whether escaped surrogate pairs form valid Unicode.
            if shape.props.get().contains("\\u") {
                serde_json::from_str::<Value>(shape.props.get()).ok()?;
            }
            let s = &mut shape.data;
            for axis in ["x", "y", "rotation"] {
                s[axis] = coordinate(s[axis].as_f64()?)?;
            }
            if !ids.insert(&shape.id)
                || !matches!(
                    s["kind"].as_str()?,
                    "text" | "geo" | "arrow" | "line" | "draw-native" | "note" | "highlight"
                )
                || !matches!(s["state"].as_str()?, "live" | "detached")
                || !s["renderRevision"].is_string()
                || !version(&s["version"])
                || ![
                    "propsVersion",
                    "poseVersion",
                    "opacityVersion",
                    "browserIndexVersion",
                ]
                .iter()
                .all(|k| s.get(k).is_none_or(version))
            {
                return None;
            }
        }
        page.tombstones.values().all(version).then_some(page)
    }

    fn retire(&mut self, id: String, stamp: Value) {
        if self
            .tombstones
            .get(&id)
            .is_none_or(|old| newer(&stamp, old))
        {
            self.tombstones.insert(id, stamp);
        }
    }

    fn merge(
        mut self,
        other: Self,
        originals: &BTreeMap<String, Shape>,
        mut projected: HashMap<String, Option<Shape>>,
        obsolete: &mut HashSet<crate::ink::Portable>,
    ) -> Option<Self> {
        for (id, stamp) in other.tombstones {
            self.retire(id, stamp);
        }
        // Preserve local paint order, then append new incoming shapes.
        let mut pairs: IndexMap<String, (Shape, Option<Value>)> = IndexMap::new();
        for mut s in self.shapes.into_iter().chain(other.shapes) {
            if let Some((winner, peer)) = pairs.get_mut(&s.id) {
                if let Some(result) = projected.remove(&s.id) {
                    if let Some(mut shape) = result {
                        metadata(
                            &mut shape.data,
                            Some(&winner.data),
                            self.tombstones.get(&s.id),
                        )?;
                        *winner = shape;
                        *peer = Some(s.data);
                    } else {
                        self.tombstones.insert(s.id, s.data["version"].take());
                    }
                    continue;
                }
                // Only compare writes to the same incarnation of a shape.
                // A tablet move can keep the browser version. A legacy
                // opacity edit can advance it without changing any lines.
                let old = originals.get(&s.id).filter(|old| {
                    self.tombstones
                        .get(&s.id)
                        .is_none_or(|v| newer(&old.data["version"], v))
                });
                let changed = |shape: &Shape| old.is_none_or(|o| !o.same_projection(shape));
                match (changed(winner), changed(&s)) {
                    (false, true) => std::mem::swap(winner, &mut s),
                    (true, false) => (),
                    _ => {
                        if newer(&s.data["version"], &winner.data["version"]) {
                            std::mem::swap(winner, &mut s);
                        } else if !newer(&winner.data["version"], &s.data["version"])
                            && !winner.same_source(&s)
                        {
                            return None;
                        }
                        if old.is_some_and(|o| o.moved_to(winner) && o.moved_to(&s))
                            && !winner.same_projection(&s)
                        {
                            s.projections(|id| obsolete.insert(id))?;
                        }
                    }
                }
                *peer = Some(s.data);
            } else {
                pairs.insert(s.id.clone(), (s, None));
            }
        }
        self.shapes = Vec::new();
        for (id, (mut winner, other)) in pairs {
            let deleted = self.tombstones.get(&id);
            if deleted.is_some_and(|v| !newer(&winner.data["version"], v)) {
                continue;
            }
            metadata(&mut winner.data, other.as_ref(), deleted)?;
            self.shapes.push(winner);
        }
        Some(self)
    }
}

impl Shape {
    fn moved_to(&self, next: &Self) -> bool {
        self.data["state"] == "live"
            && next.data["state"] == "live"
            && self.data["kind"] == next.data["kind"]
            && self.props.get() == next.props.get()
            && newer(&next.data["version"], &self.data["version"])
            // Moving away and back creates new lines at the original pose.
            && self.data["rendered"] != next.data["rendered"]
    }

    fn same_projection(&self, other: &Self) -> bool {
        fn content(data: &Value) -> impl Iterator<Item = (&String, &Value)> {
            data.as_object().into_iter().flatten().filter(|(k, _)| {
                !matches!(
                    k.as_str(),
                    "version"
                        | "propsVersion"
                        | "poseVersion"
                        | "opacity"
                        | "opacityVersion"
                        | "browserIndex"
                        | "browserIndexVersion"
                )
            })
        }
        self.props.get() == other.props.get() && content(&self.data).eq(content(&other.data))
    }

    fn same_revision(&self, data: &Value) -> bool {
        ["version", "propsVersion", "poseVersion"]
            .iter()
            .all(|field| clock(&self.data, field) == clock(data, field))
    }

    fn same_source(&self, other: &Self) -> bool {
        self.id == other.id && self.same_revision(&other.data) && self.same_projection(other)
    }

    // Offline saves can detach a shape before later erases resolve a hole.
    // Accept that loss of editability only when the entire source still
    // matches. Reattachment must be an explicit browser edit.
    fn verify_projection(&mut self, actual: &Self) -> Option<bool> {
        let detached = self.data["state"] == "live" && actual.data["state"] == "detached";
        if detached {
            self.data["state"] = "detached".into();
        }
        // Several moves can round differently from a single translation.
        // Accept only positions that reproduce every native point.
        if let Some(bounds) = self.translated {
            for (axis, (lo, hi)) in ["x", "y"].into_iter().zip(bounds) {
                if (lo..=hi).contains(&actual.data[axis].as_f64()?) {
                    self.data[axis] = actual.data[axis].clone();
                }
            }
        }
        self.same_source(actual).then_some(detached)
    }

    // Detachment prevents automatic positioning. A detached label still
    // owns its remaining glyphs, including across separate tablet saves.
    fn rebind(&mut self, changes: &crate::ink::LineChanges) -> Option<()> {
        let detached = self.data["state"] == "detached";
        let mut uniform = !detached;
        let mut shift = None;
        let text = self.data["kind"] == "text";
        let mut partial = false;
        let parts = self.data["rendered"].as_array_mut()?;
        let mut cut = HashSet::new();
        let mut last = None;
        for part in parts.iter_mut() {
            let glyph = part["partKey"]
                .as_str()?
                .strip_prefix("glyph:")
                .and_then(|key| key.parse::<usize>().ok());
            let pending = detached && part["contentHash"] == "";
            let items = part["items"].as_array_mut()?;
            let n = items.len();
            let mut moved = false;
            items.retain_mut(|item| {
                let id = reference(item).unwrap(); // checked by projections
                if let Some(&((author, clock), delta)) = changes.moved.get(&id) {
                    uniform &= delta.include(&mut shift);
                    moved = true;
                    item["authorUuid"] = crate::ink::uuid_string(author).into();
                    item["clock"] = clock.into();
                    true
                } else {
                    uniform = false;
                    !changes.erased.contains(&id)
                }
            });
            if n != items.len() || pending && n == 0 {
                match glyph {
                    Some(i) if items.is_empty() => {
                        cut.insert(i);
                    }
                    _ => partial = true,
                }
            }
            if let Some(i) = glyph.filter(|_| !items.is_empty()) {
                last = Some(i.max(last.unwrap_or(0)));
            }
            if moved || n != items.len() {
                part["contentHash"] = "".into();
            }
        }
        // An interior hole cannot reflow automatically. Keep the erased
        // glyph key without any native claims until a later erase makes
        // it part of a suffix. Whitespace can have no glyph to begin with.
        parts.retain(|p| !p["items"].as_array().unwrap().is_empty());
        if parts.is_empty() {
            return None;
        }
        if let Some(end) = last.filter(|_| text && !cut.is_empty()) {
            // Put empty parts last so the first stroke still supplies the layer.
            // An interior hole never prevents a proven suffix from being
            // trimmed. The same erases may arrive in one save or several.
            let mut pending: Vec<_> = cut.extract_if(|&i| i <= end).collect();
            partial |= !pending.is_empty();
            pending.sort_unstable();
            parts.extend(pending.into_iter().map(|i| {
                serde_json::json!({
                    "partKey":format!("glyph:{i}"), "contentHash":"", "items":[]
                })
            }));
        }
        self.data["renderRevision"] = "".into();
        if let Some(shift) = shift {
            if uniform {
                // Match RM_SCALE in packages/rm-ink/src/pen.ts.
                let mut bounds = shift.bounds;
                for (i, axis) in ["x", "y"].into_iter().enumerate() {
                    let origin = self.data[axis].as_f64()?;
                    let at = |delta: f64| origin + delta * (144. / 226.);
                    self.data[axis] = coordinate(at(shift.delta[i]))?;
                    bounds[i] = (at(bounds[i].0), at(bounds[i].1));
                }
                self.translated = Some(bounds);
                return Some(());
            }
        }
        // Even a detached label must not bring an erased suffix back
        // when the user reattaches it.
        if text && !cut.is_empty() && last.is_some() {
            let mut props: Value = serde_json::from_str(self.props.get()).ok()?;
            if props
                .get_mut("richText")
                .is_some_and(|text| erase_glyphs(text, &mut cut))
            {
                self.props = serde_json::value::to_raw_value(&props).ok()?;
                if shift.is_none() && !partial {
                    return Some(());
                }
            }
        }
        self.data["state"] = "detached".into();
        Some(())
    }

    fn projections(&self, mut check: impl FnMut(([u8; 16], u64)) -> bool) -> Option<()> {
        for part in self.data["rendered"].as_array()? {
            part["partKey"].as_str()?;
            part["contentHash"].as_str()?;
            for item in part["items"].as_array()? {
                if !check(reference(item)?) {
                    return None;
                }
            }
        }
        Some(())
    }
}

fn reference(item: &Value) -> Option<Portable> {
    let id = item["authorUuid"].as_str()?;
    let clock = item["clock"].as_u64()?;
    if !crate::catalogue::uuid(id) || clock >= 1 << 53 {
        return None;
    }
    let mut author = [0; 16];
    hex::decode_to_slice(id.replace('-', ""), &mut author).ok()?;
    Some((author, clock))
}

// Match the code point offsets in rm-ink. Both a hard break and the
// separator between paragraphs occupy one position without a glyph.
fn erase_glyphs(text: &mut Value, cut: &mut HashSet<usize>) -> bool {
    fn visit(node: &mut Value, pos: &mut usize, cut: &mut HashSet<usize>) -> bool {
        let block = match node["type"].as_str() {
            Some("text") => {
                if let Some(Value::String(s)) = node.get_mut("text") {
                    s.retain(|_| {
                        *pos += 1;
                        !cut.remove(&(*pos - 1))
                    });
                    return !s.is_empty();
                }
                false
            }
            Some("paragraph" | "heading" | "hardBreak") => true,
            _ => false,
        };
        if let Some(Value::Array(children)) = node.get_mut("content") {
            children.retain_mut(|child| visit(child, pos, cut));
        }
        *pos += usize::from(block);
        true
    }
    visit(text, &mut 0, cut);
    cut.is_empty()
}

// Older shapes have a single clock for all fields.
fn clock<'a>(s: &'a Value, stamp: &str) -> &'a Value {
    s.get(stamp).unwrap_or(&s["version"])
}

// Reordering and explicit opacity writes can outlive a concurrent geometry edit.
fn metadata(shape: &mut Value, other: Option<&Value>, deleted: Option<&Value>) -> Option<()> {
    for (field, stamp) in [
        ("browserIndex", "browserIndexVersion"),
        ("opacity", "opacityVersion"),
    ] {
        let valid = |s: &Value| {
            let v = clock(s, stamp);
            if deleted.is_some_and(|d| !newer(v, d) || !newer(&s["version"], d)) {
                return false;
            }
            if field == "browserIndex" {
                return s.get(field).is_some();
            }
            s["kind"] == shape["kind"]
                && s[field].as_f64().is_some_and(|n| (0.0..=1.0).contains(&n))
        };
        let current = valid(shape);
        let other = other.filter(|s| valid(s));
        if current
            && other
                .is_some_and(|s| clock(s, stamp) == clock(shape, stamp) && s[field] != shape[field])
        {
            return None;
        }
        if let Some(s) = other.filter(|s| !current || newer(clock(s, stamp), clock(shape, stamp))) {
            shape[field] = s[field].clone();
            shape[stamp] = clock(s, stamp).clone();
        } else if !current {
            let map = shape.as_object_mut().unwrap();
            map.remove(field);
            map.remove(stamp);
        }
    }
    Some(())
}

/// Only the resolved page proves an erase: stock may omit a stroke it
/// hasn't received yet. Keep surviving ink editable as native lines when
/// a tablet changes part of a shape. A uniform move can keep it editable
/// when all successor lines are identified.
pub fn reconcile_overlay(current_ink: &[u8], merged_ink: &[u8], overlay: &[u8]) -> Option<Vec<u8>> {
    reconcile_edit(current_ink, merged_ink, overlay, None)
}

pub(super) fn reconcile_edit(
    before: &[u8],
    after: &[u8],
    prior: &[u8],
    edited: Option<&[u8]>,
) -> Option<Vec<u8>> {
    let input = edited.unwrap_or(prior);
    let (page, changed) = project(before, after, input, edited.map(|_| prior))?;
    if changed {
        serde_json::to_vec(&page).ok()
    } else {
        Some(input.to_vec())
    }
}

// A gesture can erase native ink and edit a different browser object.
// Follow inherited strokes through the native edit. New browser drawings
// already refer to the result and must have distinct, live strokes there.
fn project(
    current_ink: &[u8],
    merged_ink: &[u8],
    overlay: &[u8],
    prior: Option<&[u8]>,
) -> Option<(Overlay, bool)> {
    let mut page = Overlay::read(Some(overlay))?;
    if page.shapes.iter().all(|shape| {
        shape.data["state"] == "live"
            && shape.data["rendered"].as_array().is_some_and(Vec::is_empty)
    }) {
        return Some((page, false));
    }
    let mut changed = false;
    let before = crate::ink::live_lines(current_ink)?;
    let after = crate::ink::live_lines(merged_ink)?;
    let mut seen = HashSet::new();
    // A bound arrow recomputes its endpoints from the target shape. Moving
    // one without the other could put the browser and tablet out of step.
    let mut bound = HashSet::new();
    for arrow in page.shapes.iter().filter(|s| s.data["kind"] == "arrow") {
        let props: Value = serde_json::from_str(arrow.props.get()).ok()?;
        if let Some(links) = props["weftArrowLinks"].as_array() {
            for link in links {
                bound.insert(arrow.id.clone());
                bound.insert(link["toId"].as_str()?.to_owned());
            }
        }
    }
    let original = Overlay::read(prior)?;
    let sources: HashMap<_, _> = original.shapes.iter().map(|s| (&s.id, s)).collect();
    let mut moves = None;
    for mut shape in std::mem::take(&mut page.shapes) {
        if prior.is_some()
            && (original.tombstones.get(&shape.id) != page.tombstones.get(&shape.id)
                || !sources
                    .get(&shape.id)
                    .is_some_and(|old| old.same_projection(&shape)))
        {
            shape.projections(|id| after.contains_key(&id) && seen.insert(id))?;
            page.shapes.push(shape);
            continue;
        }
        let mut missing = Vec::new();
        shape.projections(|id| {
            if before
                .get(&id)
                .is_none_or(|line| after.get(&id) != Some(line))
            {
                missing.push(id);
            }
            seen.insert(id)
        })?;
        if missing.is_empty() {
            page.shapes.push(shape);
            continue;
        }
        changed = true;
        let changes = moves.get_or_insert_with(|| {
            crate::ink::line_changes(current_ink, merged_ink).unwrap_or_default()
        });
        let movable = !bound.contains(&shape.id) && shape.data["coordinateSpace"] == "page";
        let proven = missing.iter().all(|id| {
            before.contains_key(id)
                && (changes.erased.contains(id)
                    || movable
                        && changes.moved.get(id).is_some_and(|(to, _)| {
                            after.contains_key(to) && !before.contains_key(to)
                        }))
        });
        if proven && shape.rebind(changes).is_some() {
            page.shapes.push(shape)
        } else {
            page.retire(shape.id, shape.data["version"].take())
        }
    }
    Some((page, changed))
}

// Which browser objects still have the original source? Tablet edits
// change their native strokes, but do not author a new browser object.
// Check the surviving references, the clocks and the lifetime of each
// object independently. Other objects on this page can have real edits.
fn inherited(
    base: &[u8],
    ink: &[u8],
    prior: &[u8],
    actual: &Overlay,
) -> Option<HashMap<String, bool>> {
    let (expected, _) = project(base, ink, prior, None)?;
    let shapes: HashMap<_, _> = actual.shapes.iter().map(|s| (&s.id, s)).collect();
    let mut result = HashMap::new();
    for mut source in expected.shapes {
        let Some(shape) = shapes.get(&source.id) else {
            continue;
        };
        let Some(detached) = source.verify_projection(shape) else {
            continue;
        };
        let deleted = actual.tombstones.get(&source.id);
        if expected.tombstones.get(&source.id) != deleted {
            continue;
        }
        if source.data != shape.data {
            metadata(&mut source.data, Some(&shape.data), deleted)?;
            if source.data != shape.data {
                continue;
            }
        }
        result.insert(source.id, detached);
    }
    Some(result)
}

// For a shared source, derive the binding once from the resolved ink.
// A missing result retires that binding. No presentation write can
// reinstate a deleted shape or attach one the user has detached.
fn shared_projections(
    base: &[u8],
    prior: &[u8],
    live: (&[u8], &Overlay),
    draft: (&[u8], &Overlay),
    ink: &[u8],
) -> Option<HashMap<String, Option<Shape>>> {
    let a = inherited(base, live.0, prior, live.1)?;
    let b = inherited(base, draft.0, prior, draft.1)?;
    let mut resolved: HashMap<_, _> = a
        .keys()
        .filter(|id| b.contains_key(*id))
        .map(|id| (id.clone(), None))
        .collect();
    if !resolved.is_empty() {
        let (page, _) = project(base, ink, prior, None)?;
        for mut shape in page.shapes {
            if let Some(out) = resolved.get_mut(&shape.id) {
                if a[&shape.id] || b[&shape.id] {
                    shape.data["state"] = "detached".into();
                }
                *out = Some(shape);
            }
        }
    }
    Some(resolved)
}

pub(super) fn merge_overlay(
    base: Option<&[u8]>,
    current_ink: &[u8],
    incoming_ink: &[u8],
    ink: &[u8],
    [prior, incoming, current]: [Option<&[u8]>; 3],
) -> Option<(Vec<u8>, HashSet<Portable>)> {
    if let Some(overlay) = current.filter(|_| prior == incoming) {
        return Some((
            reconcile_overlay(current_ink, ink, overlay)?,
            HashSet::new(),
        ));
    }
    let mut left = Overlay::read(current)?;
    let same = current == incoming;
    let mut right = Overlay::read(incoming.filter(|_| !same))?;
    // Either a tablet can retire a partial projection or a browser can
    // release it as native ink. Both require the original shape's identity.
    let mut inherited = BTreeMap::new();
    if !left.tombstones.is_empty()
        || !right.tombstones.is_empty()
        || !same && prior != incoming && prior != current
    {
        for s in Overlay::read(prior)?.shapes {
            inherited.insert(s.id.clone(), s);
        }
    }
    let mut native = HashSet::new();
    let mut live = HashMap::new();
    let mut draft = HashMap::new();
    for (shapes, peer, deleted, claims) in [
        (
            &right.shapes,
            &left.shapes,
            &mut left.tombstones,
            &mut draft,
        ),
        (
            &left.shapes,
            &right.shapes,
            &mut right.tombstones,
            &mut live,
        ),
    ] {
        let present: HashSet<_> = peer
            .iter()
            .map(|s| &s.id)
            .filter(|id| deleted.contains_key(*id))
            .collect();
        for shape in shapes {
            if let (Some(old), Some(stamp)) = (inherited.get(&shape.id), deleted.get_mut(&shape.id))
            {
                if !present.contains(&shape.id)
                    && !newer(&old.data["version"], stamp)
                    && old.same_projection(shape)
                {
                    shape.projections(|id| native.insert(id))?;
                    // Metadata can advance the version without drawing.
                    if newer(&shape.data["version"], stamp) {
                        *stamp = shape.data["version"].clone();
                    }
                    continue;
                }
            }
            shape.projections(|id| claims.insert(id, &shape.id).is_none())?;
        }
    }
    let mut visible = HashSet::new();
    if !live.is_empty() || !draft.is_empty() || !native.is_empty() {
        let lines = crate::ink::live_lines(ink)?;
        let before = crate::ink::live_lines(current_ink)?;
        for id in native {
            if live.contains_key(&id)
                || draft.contains_key(&id)
                || lines
                    .get(&id)
                    .is_some_and(|line| before.get(&id) != Some(line))
            {
                return None;
            }
        }
        // An ID can survive a tablet edit with a different pen or parent.
        // Compare each surviving projection with its actual input branch.
        for id in live.keys() {
            if let Some(line) = lines.get(id) {
                if before.get(id) != Some(line) {
                    return None;
                }
                visible.insert(*id);
            }
        }
        if !draft.is_empty() {
            let incoming = crate::ink::live_lines(incoming_ink)?;
            for (id, owner) in draft {
                if let Some(line) = lines.get(&id) {
                    if incoming.get(&id) != Some(line)
                        || before.contains_key(&id) && live.get(&id) != Some(&owner)
                    {
                        return None;
                    }
                    visible.insert(id);
                }
            }
        }
    }
    let mut obsolete = HashSet::new();
    let (page, original) = if same || prior == incoming {
        (left, current)
    } else if prior == current {
        // Resolved projections use one envelope order, whether the native
        // edit and the presentation change arrived together or separately.
        // Shape props retain the writer's exact JSON for render hashes.
        (right, incoming.filter(|_| base.is_none()))
    } else {
        let projected = match base.zip(prior) {
            Some((base, prior)) => shared_projections(
                base,
                prior,
                (current_ink, &left),
                (incoming_ink, &right),
                ink,
            )?,
            None => HashMap::new(),
        };
        (
            left.merge(right, &inherited, projected, &mut obsolete)?,
            None,
        )
    };
    // Exactly one winning shape must own each surviving projection.
    for shape in &page.shapes {
        shape.projections(|item| visible.remove(&item))?;
    }
    if !visible.is_subset(&obsolete) {
        return None;
    }
    let bytes = original
        .map(|b| b.to_vec())
        .or_else(|| serde_json::to_vec(&page).ok())?;
    Some((bytes, visible))
}

#[cfg(test)]
fn merge_shapes(
    current_ink: &[u8],
    incoming_ink: &[u8],
    ink: &[u8],
    prior: Option<&[u8]>,
    incoming: Option<&[u8]>,
    current: Option<&[u8]>,
) -> Option<(Vec<u8>, HashSet<Portable>)> {
    merge_overlay(
        None,
        current_ink,
        incoming_ink,
        ink,
        [prior, incoming, current],
    )
}

#[cfg(test)]
fn two_strokes() -> (Vec<u8>, Vec<u8>, &'static str) {
    // Two native lines authored at clocks 14 and 15. Undo drops the last.
    let mut both = b"reMarkable .lines file, version=6          ".to_vec();
    let first = concat!(
        "1900000000000009010c1300000010111111111111111111111111111111110100",
        "45000000000002051f00012f010e3f00004f000054000000006c2f0000000314110000002400000000",
        "38000000000000004044000000005c0e00000000000000000000000000140000806f010e",
    );
    let second = concat!(
        "45000000000002051f00012f010f3f010e4f000054000000006c2f0000000314110000002400000000",
        "38000000000000004044000000005c0e0000000000803f000000000000140000806f010f",
    );
    both.extend(hex::decode(first).unwrap());
    let ink = both.clone();
    both.extend(hex::decode(second).unwrap());
    let old = r#"{"shapes":[{"shapeId":"a","kind":"text","props":{},"state":"live",
        "x":1,"y":0,"rotation":0,"renderRevision":"a","version":{"ts":1,"actor":"a"},
        "rendered":[{"partKey":"a","contentHash":"x","items":[
        {"authorUuid":"11111111-1111-1111-1111-111111111111","clock":14},
        {"authorUuid":"11111111-1111-1111-1111-111111111111","clock":15}]}]}]}"#;
    (both, ink, old)
}

#[test]
fn only_a_whole_suffix_can_shorten_a_label() {
    let (both, first, old) = two_strokes();
    let mut original: Value = serde_json::from_str(old).unwrap();
    let shape = &mut original["shapes"][0];
    let items = shape["rendered"][0]["items"].take();
    let prefix = serde_json::json!({"type":"text","text":"🦆a ","marks":[{"type":"bold"}]});
    shape["props"] = serde_json::json!({"richText":{"type":"doc","content":[
        {"type":"paragraph","content":[prefix,{"type":"text","text":"b"}]}
    ]}});
    for (keys, state) in [([1, 3], "live"), ([3, 1], "detached")] {
        original["shapes"][0]["rendered"] = Value::Array(keys.iter().enumerate().map(|(i, k)| {
            serde_json::json!({"partKey":format!("glyph:{k}"),"contentHash":"x","items":[items[i]]})
        }).collect());
        let next =
            reconcile_overlay(&both, &first, &serde_json::to_vec(&original).unwrap()).unwrap();
        let page: Value = serde_json::from_slice(&next).unwrap();
        let label = &page["shapes"][0];
        assert_eq!(label["state"], state);
        assert_eq!(
            label["props"]["richText"]["content"][0]["content"][0],
            prefix
        );
        assert_eq!(
            label["props"]["richText"]["content"][0]["content"][1].is_null(),
            state == "live"
        );
        assert_eq!(reconcile_overlay(&first, &first, &next).unwrap(), next);
        // Erasing one letter at a time can leave the same projection
        // detached. A branch cannot claim the inverse as a native edit.
        let mut alternate = page.clone();
        alternate["shapes"][0]["state"] = if state == "live" { "detached" } else { "live" }.into();
        let old = serde_json::to_vec(&original).unwrap();
        let alternate = serde_json::to_vec(&alternate).unwrap();
        if state == "detached" {
            assert!(inherited(
                &both,
                &first,
                &old,
                &Overlay::read(Some(&alternate)).unwrap()
            )
            .unwrap()
            .is_empty());
            continue;
        }
        for (draft, live) in [(&alternate, &next), (&next, &alternate)] {
            let (bytes, _) = merge_overlay(
                Some(&both),
                &first,
                &first,
                &first,
                [Some(&old), Some(draft), Some(live)],
            )
            .unwrap();
            let merged: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(merged["shapes"][0]["state"], "detached");
        }
    }
}

#[test]
fn an_interior_erase_can_later_become_a_suffix() {
    use serde_json::json;
    let (_, _, old) = two_strokes();
    let mut page = Overlay::read(Some(old.as_bytes())).unwrap();
    let label = &mut page.shapes[0];
    let author = label.data["rendered"][0]["items"][0]["authorUuid"].clone();
    label.props = serde_json::value::to_raw_value(&json!({"richText":{"type":"doc","content":[
        {"type":"paragraph","content":[{"type":"text","text":"ab cd"}]}
    ]}}))
    .unwrap();
    label.data["rendered"] = Value::Array([0,1,3,4].map(|i| json!({
        "partKey":format!("glyph:{i}"), "contentHash":"x","items":[{"authorUuid":author,"clock":14+i}]
    })).into());
    label.data["rendered"][2]["items"]
        .as_array_mut()
        .unwrap()
        .push(json!({"authorUuid":author, "clock":19}));
    let erase = |clock| crate::ink::LineChanges {
        erased: HashSet::from([([0x11; 16], clock)]),
        ..Default::default()
    };
    let mut grouped = Overlay::read(Some(&serde_json::to_vec(&page).unwrap())).unwrap();
    let label = &mut page.shapes[0];
    label.rebind(&erase(18)).unwrap();
    label.rebind(&erase(15)).unwrap();
    let mut both = erase(15);
    both.erased.insert(([0x11; 16], 18));
    grouped.shapes[0].rebind(&both).unwrap();
    assert!(grouped.shapes[0].same_source(label));
    assert_eq!(label.data["state"], "detached");
    let mut saved = Overlay::read(Some(&serde_json::to_vec(&page).unwrap())).unwrap();
    let label = &mut saved.shapes[0];
    // A partial erase of the next glyph must not lose the earlier hole.
    label.rebind(&erase(17)).unwrap();
    label.rebind(&erase(19)).unwrap();
    let props: Value = serde_json::from_str(label.props.get()).unwrap();
    assert_eq!(props["richText"]["content"][0]["content"][0]["text"], "a ");
    assert_eq!(label.data["rendered"].as_array().unwrap().len(), 1);
    assert_eq!(label.data["state"], "detached");
}

#[test]
fn partial_erases_keep_the_original_and_only_surviving_lines() {
    let (both, first, old) = two_strokes();
    let mut original: Value = serde_json::from_str(old).unwrap();
    let shape = &mut original["shapes"][0];
    let items = shape["rendered"][0]["items"].take();
    for (kind, keys) in [
        ("arrow", ["contour:0", "contour:1"]),
        ("geo", ["fill:0", "contour:0"]),
        ("text", ["glyph:0", "highlight:0"]),
    ] {
        let shape = &mut original["shapes"][0];
        shape["kind"] = kind.into();
        shape["rendered"] = Value::Array(
            keys.iter()
                .enumerate()
                .map(|(i, k)| serde_json::json!({"partKey":k,"contentHash":"x","items":[items[i]]}))
                .collect(),
        );
        let next =
            reconcile_overlay(&both, &first, &serde_json::to_vec(&original).unwrap()).unwrap();
        let page: Value = serde_json::from_slice(&next).unwrap();
        let detached = &page["shapes"][0];
        assert_eq!(detached["state"], "detached");
        assert_eq!(
            detached["rendered"],
            serde_json::json!([original["shapes"][0]["rendered"][0]])
        );
        assert_eq!(reconcile_overlay(&first, &first, &next).unwrap(), next);
        let empty = &first[..43 + 33]; // v6 header plus the author table
        let gone = reconcile_overlay(&first, empty, &next).unwrap();
        assert!(Overlay::read(Some(&gone)).unwrap().shapes.is_empty());
    }
}

#[test]
fn release_leaves_native_ink_even_with_concurrent_opacity() {
    let (ink, _, old) = two_strokes();
    let edit = old
        .replace(r#""ts":1"#, r#""ts":2"#)
        .replace(r#""x":1"#, r#""x":1,"opacity":0.4"#);
    let released = br#"{"shapes":[],"tombstones":{"a":{"ts":3,"actor":"b"}}}"#;
    let merge = |current: &[u8], incoming: &[u8]| {
        merge_shapes(
            &ink,
            &ink,
            &ink,
            Some(old.as_bytes()),
            Some(incoming),
            Some(current),
        )
    };
    assert_eq!(merge(old.as_bytes(), released).unwrap().0, released);
    for (a, b) in [
        (edit.as_bytes(), released.as_slice()),
        (released.as_slice(), edit.as_bytes()),
    ] {
        let (bytes, _) = merge(a, b).unwrap();
        let page = Overlay::read(Some(&bytes)).unwrap();
        assert!(page.shapes.is_empty());
        assert_eq!(page.tombstones["a"]["ts"], 3);
    }
    assert!(merge(old.as_bytes(), br#"{"shapes":[]}"#).is_none());
}

#[test]
fn opacity_cannot_revive_a_partially_erased_shape() {
    let (both, ink, old) = two_strokes();
    let ink = ink.as_slice();
    let edit = old
        .replace(r#""ts":1"#, r#""ts":2"#)
        .replace(r#""x":1"#, r#""x":1,"opacity":0.4"#);
    let old = old.as_bytes();
    let erased = reconcile_overlay(&both, ink, old).unwrap();
    let merge = |after: &[u8], change: &[u8]| {
        merge_shapes(ink, &both, after, Some(old), Some(change), Some(&erased))
    };
    let changed = edit.replace(r#""x":1"#, r#""x":2"#);
    let edit = edit.as_bytes();
    let merged = merge(ink, edit).unwrap().0;
    let result = Overlay::read(Some(&merged)).unwrap();
    let shape = &result.shapes[0].data;
    assert_eq!(shape["state"], "detached");
    assert_eq!(shape["opacity"], 0.4);
    assert_eq!(shape["opacityVersion"]["ts"], 2);
    assert_eq!(shape["version"]["ts"], 1);
    assert_eq!(reconcile_overlay(ink, ink, &merged).unwrap(), merged);
    assert!(merge(&both, edit).is_none());
    assert!(merge(ink, changed.as_bytes()).is_none());
    let intact = merge_shapes(&both, &both, &both, Some(old), Some(edit), Some(old));
    assert_eq!(intact.unwrap().0, edit);
    // Neither a new claim on unrelated ink nor reuse of a replaced
    // glyph under the same author and clock proves shape ownership.
    assert!(merge_shapes(&both, &both, &both, None, Some(edit), None).is_none());
    let mut changed = both.clone();
    changed[ink.len() - 17] ^= 1;
    let merged = |live: &[u8], draft: &[u8]| {
        merge_shapes(live, draft, &changed, Some(old), Some(edit), Some(old))
    };
    assert!(merged(&changed, &both).is_none());
    assert!(merged(&both, &changed).is_none());
}

#[test]
fn conflicting_stamps_hold_and_recreation_starts_without_old_order() {
    let old = r#"{"shapes":[{"shapeId":"a","kind":"text","state":"live","props":{"v":"x"},
        "x":1,"y":0,"rotation":0,"rendered":[],"renderRevision":"r",
        "version":{"ts":1,"actor":"a"},"browserIndex":"a1"}]}"#;
    let merge = |a: &str, b: &str| {
        merge_shapes(&[], &[], &[], None, Some(a.as_bytes()), Some(b.as_bytes()))
    };
    for other in [old.replace(r#""x":1"#, r#""x":2"#), old.replace("a1", "a2")] {
        assert!(merge(old, &other).is_none());
        assert!(merge(&other, old).is_none());
    }
    let escaped =
        |value: &str| Overlay::read(Some(old.replacen(r#""x""#, value, 1).as_bytes())).is_some();
    assert!(!escaped(r#""\uD800""#));
    assert!(escaped(r#""\uD800\uDC00""#));
    let new = r#"{"shapes":[{"shapeId":"a","kind":"text","state":"live","props":{},
        "x":2,"y":0,"rotation":0,"rendered":[],"renderRevision":"s",
        "version":{"ts":3,"actor":"a"}}],"tombstones":{"a":{"ts":2,"actor":"a"}}}"#;
    let (merged, _) = merge(new, old).unwrap();
    let page = Overlay::read(Some(&merged)).unwrap();
    assert!(page.shapes[0].data.get("browserIndex").is_none());
}

#[test]
fn shape_order_and_opacity_have_independent_clocks() {
    let older = br#"{"shapes":[{"shapeId":"a","kind":"geo","props":{},"state":"live",
        "x":1,"y":0,"rotation":0,"rendered":[],"renderRevision":"old","version":{"ts":3,"actor":"a"},
        "browserIndex":"a2","browserIndexVersion":{"ts":5,"actor":"a"},"opacity":0.5}]}"#;
    let newer = br#"{"shapes":[{"shapeId":"a","kind":"geo","props":{"z":1,"a":2},"state":"live",
        "x":2,"y":0,"rotation":0,"rendered":[],"renderRevision":"new","version":{"ts":4,"actor":"b"},
        "propsVersion":{"ts":3,"actor":"b"},"poseVersion":{"ts":4,"actor":"b"},
        "browserIndex":"a1","opacity":1,"opacityVersion":{"ts":1,"actor":"a"}}],
        "tombstones":{"a":{"ts":2,"actor":"b"}}}"#;
    for (a, b) in [
        (older.as_slice(), newer.as_slice()),
        (newer.as_slice(), older.as_slice()),
    ] {
        let (merged, _) = merge_shapes(&[], &[], &[], None, Some(a), Some(b)).unwrap();
        let page = Overlay::read(Some(&merged)).unwrap();
        let shape = &page.shapes[0];
        assert_eq!(shape.props.get(), r#"{"z":1,"a":2}"#);
        assert_eq!(
            shape.data["propsVersion"],
            serde_json::json!({"ts":3,"actor":"b"})
        );
        assert_eq!(shape.data["poseVersion"], shape.data["version"]);
        assert_eq!(shape.data["browserIndex"], "a2");
        assert_eq!(shape.data["opacity"], 0.5);
        let deleted = br#"{"shapes":[],"tombstones":{"a":{"ts":4,"actor":"b"}}}"#;
        let (erased, _) = merge_shapes(&[], &[], &[], None, Some(deleted), Some(&merged)).unwrap();
        assert!(Overlay::read(Some(&erased)).unwrap().shapes.is_empty());
    }
}

#[test]
fn native_sources_follow_only_the_unchanged_shape_identity() {
    use serde_json::json;
    let (base, live, prior) = two_strokes();
    let derived = reconcile_overlay(&base, &live, prior.as_bytes()).unwrap();
    let mut page: Value = serde_json::from_slice(&derived).unwrap();
    page["shapes"][0]["x"] = json!(1.0);
    let mut other = page["shapes"][0].clone();
    other["shapeId"] = json!("peer");
    other["rendered"] = json!([]);
    other["props"] = json!({"text":"edited"});
    page["shapes"].as_array_mut().unwrap().insert(0, other);
    page["shapes"][1]["browserIndex"] = json!("a2");
    page["shapes"][1]["browserIndexVersion"] = json!({"ts":2, "actor":"c"});
    let source = |doc: &Value| {
        let bytes = serde_json::to_vec(doc).unwrap();
        let current = Overlay::read(Some(&bytes)).unwrap();
        inherited(&base, &live, prior.as_bytes(), &current)
            .unwrap()
            .remove("a")
    };
    assert!(source(&page).is_some());
    for (field, value) in [
        ("props", json!({"text":"changed"})),
        ("x", json!(5)),
        ("version", json!({"ts":3,"actor":"c"})),
        ("propsVersion", json!({"ts":3,"actor":"c"})),
        ("poseVersion", json!({"ts":3,"actor":"c"})),
        ("shapeId", json!("new")),
    ] {
        let mut changed = page.clone();
        changed["shapes"][1][field] = value;
        assert!(source(&changed).is_none(), "{field}");
    }
    let mut replaced = page.clone();
    replaced["shapes"][1]["rendered"][0]["items"][0]["clock"] = json!(16);
    assert!(source(&replaced).is_none());
    page["tombstones"] = json!({"a":{"ts":0,"actor":"a"}});
    assert!(source(&page).is_none());
}

#[test]
fn only_verified_presentation_writes_can_accompany_a_native_projection() {
    use serde_json::json;
    let (base, draft, old) = two_strokes();
    let old = old.as_bytes();
    let projection = reconcile_overlay(&base, &draft, old).unwrap();
    let mut shape: Value = serde_json::from_slice(&projection).unwrap();
    shape["shapes"][0]["opacity"] = json!(0.5);
    shape["shapes"][0]["opacityVersion"] = json!({"ts":2,"actor":"c"});
    let edits = |page: &Value| {
        let bytes = serde_json::to_vec(page).unwrap();
        let actual = Overlay::read(Some(&bytes))?;
        inherited(&base, &draft, old, &actual)?.remove("a")
    };
    assert!(edits(&shape).is_some());
    for (key, value) in [
        ("props", json!({"text":"new"})),
        ("rendered", json!([])),
        ("x", json!(12)),
        ("poseVersion", json!({"ts":2,"actor":"c"})),
        ("propsVersion", json!({"ts":2,"actor":"c"})),
    ] {
        let mut changed = shape.clone();
        changed["shapes"][0][key] = value;
        assert!(edits(&changed).is_none(), "{key}");
        let changed = serde_json::to_vec(&changed).unwrap();
        let result = merge_shapes(
            &draft,
            &draft,
            &draft,
            Some(old),
            Some(&changed),
            Some(&projection),
        );
        assert!(result.is_none(), "{key}");
    }
    shape["shapes"][0]["opacity"] = json!(2);
    assert!(edits(&shape).is_none());
    for key in ["poseVersion", "propsVersion"] {
        let mut changed = shape.clone();
        changed["shapes"][0][key] = json!({"ts":2});
        assert!(Overlay::read(Some(&serde_json::to_vec(&changed).unwrap())).is_none());
    }
}
