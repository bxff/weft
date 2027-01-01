//! Browser shapes own native lines by author UUID and clock, never by file-local slot.
use crate::ink::Portable;
use serde::{Deserialize, Serialize};
use serde_json::{value::RawValue, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Shape {
    #[serde(rename = "shapeId")]
    pub(crate) id: String,
    // The browser hashes JSON.stringify(props), including object key order.
    pub(crate) props: Box<RawValue>,
    #[serde(flatten)]
    pub(crate) data: Value,
    // Only a verified whole-object move supplies these bounds.
    #[serde(skip)]
    translated: Option<[(f64, f64); 2]>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Overlay {
    pub(crate) shapes: Vec<Shape>,
    #[serde(default)]
    pub(crate) tombstones: BTreeMap<String, Value>,
}

pub(crate) fn version(v: &Value) -> bool {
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

// A projection can prove its ownership range in the same complete sheet
// validation pass. Ordinary reads keep the unconstrained global ID check.
#[derive(Clone, Copy)]
enum ClaimRange {
    Any,
    Within { first: Portable, last: Portable, nonempty: bool },
}

impl Overlay {
    fn decode(bytes: &[u8]) -> Option<Self> {
        let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
        // Serde accepts positional arrays for structs; an overlay must be an object.
        if !bytes.trim_ascii_start().starts_with(b"{") {
            return None;
        }
        serde_json::from_slice(bytes).ok()
    }

    pub(crate) fn read(bytes: Option<&[u8]>) -> Option<Self> {
        Self::read_with_claims(bytes, |_| Some(ClaimRange::Any))
    }

    fn read_with_claims(
        bytes: Option<&[u8]>,
        mut range_for: impl FnMut(&Shape) -> Option<ClaimRange>,
    ) -> Option<Self> {
        let Some(bytes) = bytes else {
            return Some(Self::default());
        };
        let mut page = Self::decode(bytes)?;
        let mut ids = HashSet::new();
        let mut claims = HashSet::new();
        for shape in &mut page.shapes {
            shape.validate()?;
            if !ids.insert(&shape.id) {
                return None;
            }
            let range = range_for(shape)?;
            let mut claimed = false;
            shape.projections(|id| {
                claimed = true;
                match range {
                    ClaimRange::Any => claims.insert(id),
                    ClaimRange::Within { first, last, .. } =>
                        id.0 == first.0 && id.0 == last.0 && first.1 <= id.1 &&
                        id.1 <= last.1 && claims.insert(id),
                }
            })?;
            if matches!(range, ClaimRange::Within { nonempty: true, .. }) && !claimed {
                return None;
            }
        }
        page.tombstones.values().all(version).then_some(page)
    }

    pub(crate) fn still_claims(&self, retired: &RetiredClaims) -> bool {
        self.shapes.iter().any(|shape| {
            retired
                .get(&shape.id)
                .is_some_and(|ids| shape.projections(|id| !ids.contains(&id)).is_none())
        })
    }

    // The signed archive supplied the erase proof. Use the regular tablet
    // gesture rules, but never drop an unresolved placement or a shape
    // which still owns ink. A dangling browser link is not an erase.
    pub(crate) fn apply_archived_erases(
        mut self,
        page: &[u8],
        erased: HashSet<Portable>,
    ) -> Option<Vec<u8>> {
        if erased.is_empty() || rebind_placements(&mut self, &[], page)? {
            return None;
        }
        let changes = crate::ink::LineChanges {
            erased,
            ..Default::default()
        };
        let mut retired = HashSet::new();
        for mut shape in std::mem::take(&mut self.shapes) {
            let mut affected = false;
            let mut kept = false;
            shape.projections(|id| {
                affected |= changes.erased.contains(&id);
                kept |= !changes.erased.contains(&id);
                true
            })?;
            if affected && shape.data["state"] == "detached" {
                // A later signed erase can remove another stroke from
                // the same damaged glyph. Never reflow its edited text.
                if !kept || shape.data["kind"] != "text" || shape.data["renderRevision"] != "" {
                    return None;
                }
                shape.drop_archived_claims(&changes.erased)?;
            } else if affected {
                if !kept {
                    retired.insert(shape.id.clone());
                    self.retire(shape.id, shape.data["version"].take());
                    continue;
                }
                shape.bind_lines(&changes, BindingMode::NewEdit)?;
            }
            self.shapes.push(shape);
        }
        for shape in &self.shapes {
            if shape.data["parentId"]
                .as_str()
                .is_some_and(|id| retired.contains(id))
            {
                return None;
            }
            shape.arrow_links(|target| (!retired.contains(target)).then_some(()))?;
        }
        serde_json::to_vec(&self).ok()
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
}

pub(crate) type RetiredClaims = HashMap<String, HashSet<Portable>>;

fn archived_glyph(part: &Value) -> Option<u32> {
    let name = part["partKey"].as_str()?.strip_prefix("glyph:")?;
    let index = name.parse::<u32>().ok()?;
    (index.to_string() == name).then_some(index)
}

// A newly rendered glyph can collide with a retired range previously
// used by this same label. Keep the entire edited source for Rebuild.
// Never transfer the old glyph's text offsets into the new text.
pub(crate) fn covered_redraw(
    before: &[u8],
    after: &[u8],
    projected: &[u8],
    pens: &BTreeSet<Portable>,
) -> Option<(Vec<u8>, Vec<Portable>)> {
    let old = Overlay::read(Some(before))?;
    let next = Overlay::read(Some(after))?;
    for shape in old.shapes.iter().chain(&next.shapes) {
        if shape.layer().is_some_and(|p| pens.contains(&p)) {
            return None;
        }
        for link in ["inkChildren", "inkTargets"]
            .iter()
            .filter_map(|key| shape.data[*key].as_array())
            .flatten()
        {
            if pens.contains(&reference(&link["item"])?) {
                return None;
            }
        }
    }
    let part = |p: &Value, fresh: bool| {
        let glyph = archived_glyph(p)?;
        if p["contentHash"] == "" {
            return None;
        }
        let items = p["items"].as_array()?;
        let offset = if fresh {
            0
        } else {
            items.len().checked_sub(pens.len())?
        };
        if !items
            .get(offset..offset + pens.len())?
            .iter()
            .map(reference)
            .eq(pens.iter().copied().map(Some))
        {
            return None;
        }
        // The compact erase may end inside the new glyph. Its remaining
        // pen sequence must be live and stays part of the detached label.
        let suffix = items[offset + pens.len()..]
            .iter()
            .map(reference)
            .collect::<Option<Vec<_>>>()?;
        Some((glyph, p["contentHash"].clone(), suffix))
    };
    let (label, glyph) = next.shapes.iter().find_map(|s| {
        Some((
            s,
            s.data["rendered"]
                .as_array()?
                .iter()
                .find_map(|p| part(p, true))?,
        ))
    })?;
    let prior = old.shapes.iter().find(|s| s.id == label.id)?;
    let previous = prior.data["rendered"]
        .as_array()?
        .iter()
        .find_map(|p| part(p, false))?;
    if previous.0 == glyph.0
        || previous.1 == glyph.1
        || label.data["kind"] != "text"
        || label.data["state"] != "live"
        || old.tombstones.get(&label.id) != next.tombstones.get(&label.id)
        || label.data["version"]["actor"] != prior.data["version"]["actor"]
        || !newer(&label.data["version"], &prior.data["version"])
        || label.data["renderRevision"] == ""
        || label.data["renderRevision"] == prior.data["renderRevision"]
        || label.data["poseVersion"] != prior.data["poseVersion"]
        || label.props.get() == prior.props.get()
    {
        return None;
    }
    let mut geometry = label.clone();
    geometry.data["rendered"] = prior.data["rendered"].clone();
    geometry.data["renderRevision"] = prior.data["renderRevision"].clone();
    geometry.props = prior.props.clone();
    if !prior.same_projection(&geometry) {
        return None;
    }
    let claims = RetiredClaims::from([(label.id.clone(), pens.iter().copied().collect())]);
    let (bytes, removed) = archived_labels(after, projected, Some(&claims))?;
    (removed == claims).then_some((bytes, glyph.2))
}

// A v2 label could reuse strokes an older label still claimed after a
// tablet erase. Only the archive reader may recover such an overlap. A
// later edit can leave one of those stale labels in the source unchanged.
pub(crate) fn archived_labels(
    bytes: &[u8],
    ink: &[u8],
    prior: Option<&RetiredClaims>,
) -> Option<(Vec<u8>, RetiredClaims)> {
    let mut page = Overlay::decode(bytes)?;
    let mut owners = HashMap::new();
    let mut shared = HashSet::new();
    let mut affected = HashSet::new();
    for (index, shape) in page.shapes.iter_mut().enumerate() {
        shape.validate()?;
        shape.projections(|id| {
            if let Some(other) = owners.insert(id, index) {
                if other == index {
                    return false;
                }
                shared.insert(id);
                affected.extend([index, other]);
            }
            true
        })?;
    }
    if shared.is_empty() && prior.is_none() {
        return None;
    }
    let erased = crate::ink::erased_pen_layers(ink, &owners.into_keys().collect())?;
    let live = crate::ink::live_lines(ink)?;
    if !shared.iter().all(|id| erased.contains_key(id)) {
        return None;
    }
    let mut dropped = RetiredClaims::new();
    let mut placements = None;
    for (index, shape) in page.shapes.iter_mut().enumerate() {
        for field in ["inkChildren", "inkTargets"] {
            if let Some(items) = shape.data.get(field) {
                let live = placements
                    .get_or_insert_with(|| crate::ink::live_placements(ink))
                    .as_ref()?;
                for link in items.as_array()? {
                    if !live.contains(&reference(&link["item"])?) {
                        return None;
                    }
                }
            }
        }
        let inherited = prior.and_then(|old| old.get(&shape.id));
        let mut layer = shape.layer();
        let mut missing = HashSet::new();
        let mut kept = false;
        shape.projections(|id| {
            if let Some(line) = live.get(&id) {
                kept = true;
                !erased.contains_key(&id) && *layer.get_or_insert(line.1) == line.1
            } else {
                erased
                    .get(&id)
                    .is_some_and(|&parent| *layer.get_or_insert(parent) == parent)
                    && (affected.contains(&index) || inherited.is_some_and(|ids| ids.contains(&id)))
                    && missing.insert(id)
            }
        })?;
        if missing.is_empty() {
            continue;
        }
        if !kept || shape.data["kind"] != "text" || shape.data["state"] != "live" {
            return None;
        }
        shape.drop_archived_claims(&missing)?;
        dropped.insert(shape.id.clone(), missing);
    }
    let rebound = serde_json::to_vec(&page).ok()?;
    Overlay::read(Some(&rebound))?;
    Some((rebound, dropped))
}

// A previously written edit can legitimately carry a live shortened
// label. Folding or verifying its exact claims must not change its state.
#[derive(Clone, Copy)]
enum BindingMode<'a> {
    NewEdit,
    Replay,
    // Older journals kept split fragments as independent ink. Never
    // acquire those marks retroactively while checking a supplied edit.
    Verify(&'a HashSet<Portable>),
}

impl Shape {
    // Keep the original text and its glyph intervals for Rebuild. Once
    // detached, only a previously invalidated glyph can lose more ink.
    fn drop_archived_claims(&mut self, missing: &HashSet<Portable>) -> Option<()> {
        let detached = self.data["state"] == "detached";
        for part in self.data["rendered"].as_array_mut()? {
            let items = part["items"].as_array_mut()?;
            let count = items.len();
            items.retain(|item| !missing.contains(&reference(item).unwrap())); // checked by projections
            if count != items.len() {
                if detached && (part["contentHash"] != "" || archived_glyph(part).is_none()) {
                    return None;
                }
                part["contentHash"] = "".into();
            }
        }
        self.data["state"] = "detached".into();
        self.data["renderRevision"] = "".into();
        Some(())
    }

    pub(crate) fn layer(&self) -> Option<Portable> {
        let layer = self.data.get("layer")?;
        if layer.get("authorUuid")?.is_null() {
            let clock = layer["clock"].as_u64()?;
            (clock > 0 && clock < 1 << 48).then_some(([0; 16], clock))
        } else {
            reference(layer)
        }
    }

    pub(crate) fn validate(&mut self) -> Option<()> {
        if self.id.is_empty() || self.data.get("layer").is_some() && self.layer().is_none() {
            return None;
        }
        // RawValue preserves the browser's key order but skips checking
        // whether escaped surrogate pairs form valid Unicode.
        if self.props.get().contains("\\u") {
            serde_json::from_str::<Value>(self.props.get()).ok()?;
        }
        let s = &mut self.data;
        for axis in ["x", "y", "rotation"] {
            s[axis] = coordinate(s[axis].as_f64()?)?;
        }
        if !matches!(
            s["kind"].as_str()?,
            "text" | "geo" | "arrow" | "line" | "draw-native" | "note" | "highlight" | "group"
        ) || s
            .get("parentId")
            .is_some_and(|parent| !parent.is_string() || parent == &self.id)
            || s.get("browserIndex")
                .is_some_and(|value| !value.is_string())
            || s.get("coordinateSpace")
                .is_some_and(|value| value != "page")
            || s.get("opacity")
                .is_some_and(|v| v.as_f64().is_none_or(|n| !(0.0..=1.0).contains(&n)))
            || s["kind"] == "group" && !s["rendered"].as_array()?.is_empty()
            || s.get("inkChildren").is_some_and(|children| {
                s["kind"] != "group"
                    || children.as_array().is_none_or(|members| {
                        members.iter().any(|member| {
                            !member["shapeId"].is_string()
                                || !member["index"].is_string()
                                || reference(&member["item"]).is_none()
                        })
                    })
            })
            || s.get("inkTargets").is_some_and(|targets| {
                s["kind"] != "arrow"
                    || targets.as_array().is_none_or(|links| {
                        links.len() > 2
                            || links.iter().any(|link| {
                                !link["shapeId"].is_string() || reference(&link["item"]).is_none()
                            })
                    })
            })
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
        let mut keys = HashSet::new();
        let mut glyphs = Vec::new();
        for part in s["rendered"].as_array()? {
            let key = part["partKey"].as_str()?;
            if !keys.insert(key) {
                return None;
            }
            let length = part.get("sourceLength").map_or(Some(1), Value::as_u64)?;
            if !(1..1 << 32).contains(&length) {
                return None;
            }
            if let Some(offset) = key
                .strip_prefix("label:")
                .unwrap_or(key)
                .strip_prefix("glyph:")
            {
                if !offset.is_empty() && offset.bytes().all(|b| b.is_ascii_digit()) {
                    let start = offset.parse::<u32>().ok()? as u64;
                    if start + length > 1 << 32 {
                        return None;
                    }
                    glyphs.push((start, start + length));
                }
            }
        }
        glyphs.sort_unstable();
        if glyphs.windows(2).any(|p| p[0].1 > p[1].0) {
            return None;
        }
        Some(())
    }

    pub(crate) fn same_projection(&self, other: &Self) -> bool {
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

    pub(crate) fn same_source(&self, other: &Self) -> bool {
        self.id == other.id && self.same_revision(&other.data) && self.same_projection(other)
    }

    // One writer may erase a suffix in a single gesture while another
    // detaches it with an interior erase before reaching the same result.
    // An explicit browser re-attachment has its own object version.
    pub(crate) fn keep_detached(&mut self, other: &Self) {
        if self.data["state"] == "live" && other.data["state"] == "detached" {
            self.data["state"] = "detached".into();
            if !self.same_source(other) {
                self.data["state"] = "live".into();
            }
        }
    }

    // A tablet moved some strokes while another tablet independently
    // erased or moved others. Both projections can therefore name retired
    // strokes. An inherited part keeps its identity and stroke order on a
    // verified translation. Never borrow strokes from a browser redraw.
    pub(crate) fn recover_moves(
        &mut self,
        others: &[Self],
        erased: &HashSet<Portable>,
        origins: &HashMap<Portable, Portable>,
    ) -> Option<()> {
        if self.data["renderRevision"] != "" {
            return Some(());
        }
        let mut replacements = HashMap::new();
        for source in others {
            if source.data["renderRevision"] != ""
                || source.data["kind"] != self.data["kind"]
                || source.data["layer"] != self.data["layer"]
                || !self.same_revision(&source.data)
            {
                continue;
            }
            for part in source.data["rendered"].as_array()? {
                if part["contentHash"] != "" {
                    continue;
                }
                let key = part["partKey"].as_str()?;
                let width = part["sourceLength"].as_u64().unwrap_or(1);
                let items = part["items"].as_array()?;
                for (index, item) in items.iter().enumerate() {
                    if let Some(&origin) = origins.get(&reference(item)?) {
                        replacements.insert((key, width, items.len(), index), (item, origin));
                    }
                }
            }
        }
        if replacements.is_empty() {
            return Some(());
        }
        let mut moved = false;
        for part in self.data["rendered"].as_array_mut()? {
            let key = part["partKey"].as_str()?.to_owned();
            let width = part["sourceLength"].as_u64().unwrap_or(1);
            let items = part["items"].as_array_mut()?;
            let count = items.len();
            let mut changed = false;
            for (index, item) in items.iter_mut().enumerate() {
                let id = reference(item)?;
                if erased.contains(&id) {
                    if let Some(&(replacement, origin)) =
                        replacements.get(&(key.as_str(), width, count, index))
                    {
                        // On repeated moves the link names the *first*
                        // placement, already absent from both candidates.
                        // Never borrow the successor of another live slot.
                        if origin == id || !erased.contains(&origin) {
                            *item = replacement.clone();
                            changed = true;
                        }
                    }
                }
            }
            if changed {
                part["contentHash"] = "".into();
                moved = true;
            }
        }
        if moved {
            // No individual save proves a uniform move of the combined
            // selection. Keep all the ink for explicit re-attachment.
            self.data["state"] = "detached".into();
        }
        Some(())
    }

    // Offline saves can detach a shape before later erases resolve a hole.
    // Accept that loss of editability only when the entire source still
    // matches. Reattachment must be an explicit browser edit.
    fn verify_projection(&mut self, actual: &Self) -> Option<()> {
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
        self.same_source(actual).then_some(())
    }

    // Detachment prevents automatic positioning. A detached label still
    // owns its remaining glyphs, including across separate tablet saves.
    pub(crate) fn rebind(&mut self, changes: &crate::ink::LineChanges) -> Option<()> {
        self.bind_lines(changes, BindingMode::Replay)
    }

    fn bind_lines(&mut self, changes: &crate::ink::LineChanges, mode: BindingMode) -> Option<()> {
        let detached = self.data["state"] == "detached";
        let mut uniform = !detached;
        let mut shift = None;
        let text = self.data["kind"] == "text";
        let prefix = if text { "glyph:" } else { "label:glyph:" };
        let mut partial = false;
        let mut displaced = false;
        let parts = self.data["rendered"].as_array_mut()?;
        let mut missing = BTreeMap::new();
        let mut last = 0;
        for part in parts.iter_mut() {
            let glyph = part["partKey"]
                .as_str()?
                .strip_prefix(prefix)
                .and_then(|key| key.parse::<usize>().ok());
            let length =
                usize::try_from(part.get("sourceLength").map_or(Some(1), Value::as_u64)?).ok()?;
            let pending = detached && part["contentHash"] == "";
            let items = part["items"].as_array_mut()?;
            let mut moved = false;
            let mut erased = false;
            for mut item in std::mem::take(items) {
                let id = reference(&item)?;
                if let Some(&((author, clock), delta)) = changes.moved.get(&id) {
                    uniform &= delta.include(&mut shift);
                    moved |= delta.delta != [0., 0.];
                    item["authorUuid"] = crate::ink::uuid_string(author).into();
                    item["clock"] = clock.into();
                    items.push(item);
                    continue;
                }
                uniform = false;
                if !changes.erased.contains(&id) {
                    items.push(item);
                    continue;
                }
                erased = true;
                let Some(pieces) = changes.split.get(&id) else {
                    continue;
                };
                if let BindingMode::Verify(claims) = mode {
                    if !pieces.iter().any(|p| claims.contains(p)) {
                        continue;
                    }
                }
                for &(author, clock) in pieces {
                    items.push(serde_json::json!({
                        "authorUuid": crate::ink::uuid_string(author), "clock": clock
                    }));
                }
            }
            let gone = items.is_empty();
            displaced |= moved || erased;
            if moved || erased {
                part["contentHash"] = "".into();
            }
            if erased || pending && gone {
                match glyph {
                    Some(start) if gone => {
                        missing.insert(start, (start.checked_add(length)?, part.clone()));
                    }
                    _ => partial = true,
                }
            }
            if let Some(start) = glyph.filter(|_| !gone) {
                last = last.max(start.checked_add(length)?);
            }
        }
        // A pure reorder changes native IDs, never glyph coverage or pose.
        // Keep the hashes so a later keystroke can still reuse its prefix.
        if !displaced {
            return Some(());
        }
        parts.retain(|part| !part["items"].as_array().unwrap().is_empty());
        if parts.is_empty() || text && last == 0 && !missing.is_empty() {
            return None;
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
        // Interior holes stay after the live parts so the first retained
        // stroke still supplies the layer. Keep each full source interval
        // across saves. A later erase can turn the hole into a suffix.
        let mut suffix = missing.split_off(&last);
        partial |= !missing.is_empty();
        if !suffix.is_empty() {
            let mut props: Value = serde_json::from_str(self.props.get()).ok()?;
            if erase_glyphs(&mut props, &suffix) {
                // The tablet erased ink without moving any surviving letters.
                // Shortening a centered or wrapped label can move those same
                // letters in the editor. Keep showing the actual ink until the
                // owner previews the newly laid-out, shortened label.
                let reflows = matches!(mode, BindingMode::NewEdit)
                    && last != 0
                    && suffix_can_reflow(text, &props, self.data["rendered"].as_array()?);
                self.props = serde_json::value::to_raw_value(&props).ok()?;
                if !reflows && !partial && shift.is_none_or(|shift| shift.delta == [0., 0.]) {
                    return Some(());
                }
            } else {
                missing.append(&mut suffix);
            }
        }
        self.data["rendered"]
            .as_array_mut()?
            .extend(missing.into_values().map(|(_, part)| part));
        self.data["state"] = "detached".into();
        Some(())
    }

    // A group or arrow can refer to a loose pen or photo without owning
    // its rendering. Copying strokes must not select an older desktop item.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub(crate) fn copied_with(&self, added: &HashSet<Portable>) -> Option<()> {
        self.projections(|id| added.contains(&id))?;
        for field in ["inkChildren", "inkTargets"] {
            if let Some(links) = self.data.get(field) {
                for link in links.as_array()? {
                    added.contains(&reference(&link["item"])?).then_some(())?;
                }
            }
        }
        Some(())
    }

    pub(crate) fn has_native_placements(&self) -> bool {
        ["inkChildren", "inkTargets"].iter().any(|field| {
            self.data[*field]
                .as_array()
                .is_some_and(|items| !items.is_empty())
        })
    }

    // Arrow links are browser bindings. Their targets need not be on this
    // page. Native placements in inkTargets are checked separately.
    fn arrow_links(&self, mut visit: impl FnMut(&str) -> Option<()>) -> Option<()> {
        if self.data["kind"] == "arrow" {
            let props: Value = serde_json::from_str(self.props.get()).ok()?;
            if let Some(links) = props["weftArrowLinks"].as_array() {
                for link in links {
                    visit(link["toId"].as_str()?)?;
                }
            }
        }
        Some(())
    }

    pub(crate) fn projections(&self, mut check: impl FnMut(([u8; 16], u64)) -> bool) -> Option<()> {
        // A label usually repeats one author for every pen, across glyphs.
        let mut author = None;
        for part in self.data["rendered"].as_array()? {
            part["partKey"].as_str()?;
            part["contentHash"].as_str()?;
            for item in part["items"].as_array()? {
                if !check(next_reference(item, &mut author)?) {
                    return None;
                }
            }
        }
        Some(())
    }
}

// An old detached shape, group or arrow can retain a reference to a pen
// absent from the display. Never drop a row that an overlay still uses.
pub(crate) fn excludes_pen(
    bytes: Option<&[u8]>,
    pen: Portable,
    projected: Option<&[u8]>,
) -> Option<()> {
    excludes_pens(bytes, &BTreeSet::from([pen]), projected, None)
}

pub(crate) fn excludes_pens(
    bytes: Option<&[u8]>,
    pens: &BTreeSet<Portable>,
    projected: Option<&[u8]>,
    unchanged_prior: Option<&[u8]>,
) -> Option<()> {
    let page = Overlay::read(bytes)?;
    if page.shapes.is_empty() {
        return Some(());
    }
    // Historical, detached bindings can predate this erase. Only an
    // unchanged overlay can carry an already-absent, unrelated item.
    let visible = if let Some(ink) = projected {
        Some((
            crate::ink::live_lines(ink)?,
            crate::ink::live_placements(ink)?,
        ))
    } else {
        None
    };
    let normalized;
    let prior_bytes = if let Some(raw) = unchanged_prior {
        if crate::ink::live_lines(raw).is_none() {
            normalized = crate::ink::identity_apply(&[crate::ink::native_changes(None, raw)?])?;
            Some(normalized.page())
        } else {
            Some(raw)
        }
    } else {
        None
    };
    let prior = if let Some(ink) = prior_bytes {
        Some((
            crate::ink::live_lines(ink)?,
            crate::ink::live_placements(ink)?,
        ))
    } else {
        None
    };
    // An unchanged label may refer to an implicit position in a compact
    // erase. Both signed observations must prove it was already retired on
    // this exact layer. A gap, a layer change or a moved pen is insufficient.
    let retired = |ink: &[u8]| {
        let erased = crate::ink::erased_pen_layers(ink, &pens.iter().copied().collect())?;
        let origins = crate::ink::live_line_origins(ink)?;
        (!origins.values().any(|v| pens.contains(v))).then_some(erased)
    };
    let old_erases = prior_bytes.and_then(retired);
    let new_erases = projected.and_then(retired);
    // A raw file can still contain the later pen inside an earlier
    // compact erase. Inspect that physical range before materialization,
    // since replay itself can create tombstones for losing moves.
    let signed_erases = unchanged_prior.and_then(|raw| {
        let requested = pens.iter().copied().collect();
        crate::ink::erased_pen_layers(raw, &requested).or_else(|| {
            let (physical, _) = crate::ink::covered_tail(raw, &BTreeMap::new(), raw)?;
            crate::ink::erased_pen_layers(&physical, &requested)
        })
    });
    for shape in &page.shapes {
        let mut layer = shape.layer();
        if layer.is_some_and(|p| pens.contains(&p)) {
            return None;
        }
        // Infer a missing layer from the survivors first. The order of
        // strokes in a shape cannot make a missing mark valid or invalid.
        let mut erased = Vec::new();
        shape.projections(|id| {
            if pens.contains(&id) {
                erased.push(id);
                return true;
            }
            visible
                .as_ref()
                .is_none_or(|(lines, _)| match lines.get(&id) {
                    Some(line) => *layer.get_or_insert(line.1) == line.1,
                    None => prior
                        .as_ref()
                        .is_some_and(|(lines, _)| !lines.contains_key(&id)),
                })
        })?;
        for id in erased {
            let required = layer?;
            if old_erases.as_ref()?.get(&id) != Some(&required)
                || new_erases.as_ref()?.get(&id) != Some(&required)
                || signed_erases.as_ref()?.get(&id) != Some(&required)
                || prior.as_ref()?.0.contains_key(&id)
                || visible.as_ref()?.0.contains_key(&id)
            {
                return None;
            }
        }
        for field in ["inkChildren", "inkTargets"] {
            if let Some(links) = shape.data.get(field) {
                for link in links.as_array()? {
                    let id = reference(&link["item"])?;
                    if pens.contains(&id)
                        || visible
                            .as_ref()
                            .is_some_and(|(_, items)| !items.contains(&id))
                            && prior.as_ref().is_none_or(|(_, items)| items.contains(&id))
                    {
                        return None;
                    }
                }
            }
        }
    }
    Some(())
}

fn reference(item: &Value) -> Option<Portable> {
    next_reference(item, &mut None)
}

fn next_reference<'a>(item: &'a Value, last: &mut Option<(&'a str, [u8; 16])>) -> Option<Portable> {
    let id = item["authorUuid"].as_str()?;
    let clock = item["clock"].as_u64()?;
    if clock >= 1 << 48 {
        return None;
    }
    let author = match *last {
        Some((prior, author)) if prior == id => author,
        _ => {
            if !crate::catalogue::uuid(id) {
                return None;
            }
            let mut author = [0; 16];
            #[cfg(test)]
            REFERENCE_PARSES.set(REFERENCE_PARSES.get() + 1);
            hex::decode_to_slice(id.replace('-', ""), &mut author).ok()?;
            *last = Some((id, author));
            author
        }
    };
    (author != [0; 16] || clock != 0).then_some((author, clock))
}

/// A restore explicitly allocates new marks. Relink just those marks while
/// preserving the original shape IDs, property JSON, clocks and group links.
pub(crate) fn restore_refs(overlay: &[u8], ids: &BTreeMap<Portable, Portable>) -> Option<Vec<u8>> {
    let mut page = Overlay::read(Some(overlay))?;
    let mut changed = false;
    let mut seen = HashSet::new();
    let mut remap = |item: &mut Value, owns: bool| {
        let old = reference(item)?;
        let &(author, clock) = ids.get(&old).unwrap_or(&old);
        if (owns && !seen.insert((author, clock)))
            || clock >= 1 << 48
            || (author == [0; 16] && clock == 0)
        {
            return None;
        }
        if old != (author, clock) {
            item["authorUuid"] = crate::ink::uuid_string(author).into();
            item["clock"] = clock.into();
            changed = true;
        }
        Some(())
    };
    for shape in &mut page.shapes {
        for part in shape.data["rendered"].as_array_mut()? {
            for item in part["items"].as_array_mut()? {
                remap(item, true)?;
            }
        }
        if let Some(children) = shape.data.get_mut("inkChildren") {
            for child in children.as_array_mut()? {
                remap(&mut child["item"], true)?;
            }
        }
        if let Some(targets) = shape.data.get_mut("inkTargets") {
            for target in targets.as_array_mut()? {
                remap(&mut target["item"], false)?;
            }
        }
    }
    if changed {
        serde_json::to_vec(&page).ok()
    } else {
        Some(overlay.to_vec())
    }
}

/// Loose group members and arrow targets do not own a rendered stroke.
/// Follow only explicit predecessor links, including image drags. A second
/// copy of the same photo is never evidence of the first one's placement.
fn rebind_placements(page: &mut Overlay, sources: &[&[u8]], ink: &[u8]) -> Option<bool> {
    if !page.shapes.iter().any(Shape::has_native_placements) {
        return Some(false);
    }
    let live = crate::ink::live_placements(ink)?;
    let mut links: Option<HashMap<Portable, Portable>> = None;
    let mut changed = false;
    for shape in &mut page.shapes {
        for field in ["inkChildren", "inkTargets"] {
            let Some(items) = shape.data.get_mut(field) else {
                continue;
            };
            let items = items.as_array_mut()?;
            for member in items.iter_mut() {
                let item = &mut member["item"];
                let id = reference(item)?;
                if live.contains(&id) {
                    continue;
                }
                if links.is_none() {
                    let mut map = HashMap::new();
                    for source in sources {
                        for (from, to) in crate::ink::placement_changes(source, ink)? {
                            if map.insert(from, to).is_some_and(|old| old != to) {
                                return None;
                            }
                        }
                    }
                    links = Some(map);
                }
                if let Some(&(author, clock)) = links.as_ref()?.get(&id) {
                    item["authorUuid"] = crate::ink::uuid_string(author).into();
                    item["clock"] = clock.into();
                } else {
                    *member = Value::Null;
                }
                changed = true;
            }
            items.retain(|member| !member.is_null());
        }
    }
    Some(changed)
}

// An auto-sized text shape with a fixed start edge keeps its prefix in
// place. A fixed width can wrap the last word differently. Geometry, note
// and arrow labels also have a constrained box or follow a centered handle.
// A highlight or list marker can also outlive its covered letters.
fn suffix_can_reflow(text: bool, props: &Value, parts: &[Value]) -> bool {
    !text
        || props["autoSize"] == false
        || !matches!(props["textAlign"].as_str(), None | Some("start"))
        || parts.iter().any(|part| {
            part["partKey"]
                .as_str()
                .is_some_and(|key| key.starts_with("marker:") || key.starts_with("highlight:"))
        })
}

// Match the code point offsets in rm-ink. Both a hard break and the
// separator between paragraphs occupy one position without a glyph.
fn erase_glyphs(props: &mut Value, cut: &BTreeMap<usize, (usize, Value)>) -> bool {
    struct Erase<'a> {
        cut: &'a BTreeMap<usize, (usize, Value)>,
        first: usize,
        position: usize,
        erased: usize,
        suffix: bool,
    }

    impl Erase<'_> {
        fn remove(&mut self, value: &mut String) {
            value.retain(|ch| {
                let index = self.position;
                self.position += 1;
                if self
                    .cut
                    .range(..=index)
                    .next_back()
                    .is_some_and(|(_, (end, _))| index < *end)
                {
                    self.erased += 1;
                    return false;
                }
                // A legacy export may have omitted an unsupported glyph.
                // Its absence is not proof that an earlier erase was final.
                if index >= self.first && !ch.is_whitespace() {
                    self.suffix = false;
                }
                true
            });
        }

        fn visit(&mut self, node: &mut Value) -> bool {
            let block = match node["type"].as_str() {
                Some("text") => {
                    if let Some(Value::String(s)) = node.get_mut("text") {
                        self.remove(s);
                        return !s.is_empty();
                    }
                    false
                }
                Some("paragraph" | "heading" | "hardBreak") => true,
                _ => false,
            };
            if let Some(Value::Array(children)) = node.get_mut("content") {
                children.retain_mut(|child| self.visit(child));
            }
            self.position += usize::from(block);
            true
        }
    }

    let expected = cut.iter().try_fold(0usize, |total, (start, (end, _))| {
        total.checked_add(end.checked_sub(*start)?)
    });
    let mut erase = Erase {
        cut,
        first: *cut.keys().next().unwrap(),
        position: 0,
        erased: 0,
        suffix: true,
    };
    match props.get_mut("richText") {
        Some(Value::String(s)) => {
            let Ok(mut rich) = serde_json::from_str(s) else {
                return false;
            };
            erase.visit(&mut rich);
            *s = rich.to_string();
        }
        Some(rich) => {
            erase.visit(rich);
        }
        None => {
            let Some(Value::String(text)) = props.get_mut("text") else {
                return false;
            };
            erase.remove(text);
        }
    }
    erase.suffix && expected == Some(erase.erased)
}

// Older shapes have a single clock for all fields.
fn clock<'a>(s: &'a Value, stamp: &str) -> &'a Value {
    s.get(stamp).unwrap_or(&s["version"])
}

/// Only the resolved page proves an erase: stock may omit a stroke it
/// hasn't received yet. Keep surviving ink editable as native lines when
/// a tablet changes part of a shape. A uniform move can keep it editable
/// when all successor lines are identified.
#[cfg(any(test, unix, target_arch = "wasm32"))]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn reconcile_overlay(current_ink: &[u8], merged_ink: &[u8], overlay: &[u8]) -> Option<Vec<u8>> {
    reconcile_edit(current_ink, merged_ink, overlay, None)
}

/// Strict native ownership was already checked for the exact page. With
/// every claim live, no shape can have moved. Validate the browser links
/// but leave native placements to ordinary reconciliation.
#[cfg(unix)]
pub(crate) fn checked_bound_overlay(
    overlay: &[u8],
    mut bound: impl FnMut(Portable) -> bool,
) -> bool {
    let Some(page) = Overlay::read(Some(overlay)) else {
        return false;
    };
    page.shapes.iter().all(|s| checked_bound_shape(s, &mut bound))
}

#[cfg(unix)]
fn checked_bound_shape(s: &Shape, bound: &mut impl FnMut(Portable) -> bool) -> bool {
    !s.has_native_placements()
        && s.arrow_links(|_| Some(())).is_some()
        && s.projections(bound).is_some()
}

/// Use the identical sheet decoder and simple-shape predicate on the exact
/// newly serialized row, at the same JSON nesting depth as the full sheet.
#[cfg(unix)]
pub(crate) fn checked_bound_row(
    row: &[u8],
    id: &str,
    mut bound: impl FnMut(Portable) -> bool,
) -> bool {
    let mut bytes = Vec::with_capacity(row.len() + 13);
    bytes.extend_from_slice(br#"{"shapes":["#);
    bytes.extend_from_slice(row);
    bytes.extend_from_slice(b"]}");
    let Some(page) = Overlay::read(Some(&bytes)) else {
        return false;
    };
    matches!(page.shapes.as_slice(), [s] if s.id == id && checked_bound_shape(s, &mut bound))
}

pub(super) fn reconcile_edit(
    before: &[u8],
    after: &[u8],
    prior: &[u8],
    edited: Option<&[u8]>,
) -> Option<Vec<u8>> {
    reconcile_edit_with_validated(before, after, prior, edited).map(|(bytes, _)| bytes)
}

/// When an explicit browser edit required no reconciliation changes, both
/// decoded sheets have already passed the exact normal validation. Reuse
/// them only for capture of those same before/after bytes.
pub(crate) fn reconcile_edit_with_validated(
    before: &[u8],
    after: &[u8],
    prior: &[u8],
    edited: Option<&[u8]>,
) -> Option<(Vec<u8>, Option<(Overlay, Overlay)>)> {
    let input = edited.unwrap_or(prior);
    let (page, changed, old) = project(
        before, after, input, edited.map(|_| prior), BindingMode::NewEdit,
    )?;
    if changed {
        Some((serde_json::to_vec(&page).ok()?, None))
    } else {
        Some((input.to_vec(), old.filter(|_| edited.is_some()).map(|old| (old, page))))
    }
}

// An exact semantic comparison only skips canonical record serialization
// when it proves the serialized fields match. Raw props preserve JSON key
// spelling/order, flattened data uses the same map iteration order, and
// floating-point signed zero must not be collapsed by Value equality.
pub(crate) fn exact_json(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a == b && a.is_f64() == b.is_f64()
            && (!a.is_f64() || a.as_f64().map(f64::to_bits) == b.as_f64().map(f64::to_bits)),
        (Value::Array(a), Value::Array(b)) => a.len() == b.len()
            && a.iter().zip(b).all(|(a,b)| exact_json(a,b)),
        (Value::Object(a), Value::Object(b)) => a.len() == b.len()
            && a.iter().zip(b).all(|((ak,av),(bk,bv))| ak == bk && exact_json(av,bv)),
        (Value::Null, Value::Null) | (Value::Bool(_), Value::Bool(_)) |
        (Value::String(_), Value::String(_)) => a == b,
        _ => false,
    }
}


/// An opaque certificate produced only by complete fresh append validation.
/// The old rows need neither re-serialization nor a second comparison.
/// Fresh indices are in input order, and extraction in reverse index
/// order cannot displace any lower yet-unextracted row.
pub(crate) struct FreshAppend {
    next: Overlay,
    fresh: Vec<usize>,
    raw_prefix: bool,
    #[cfg(test)]
    prior: Overlay,
    #[cfg(test)]
    complete_next: Option<Overlay>,
}

impl FreshAppend {
    pub(crate) fn into_rows(self) -> Vec<Shape> {
        let Self { mut next, fresh, .. } = self;
        fresh.into_iter().rev()
            .map(|i| next.shapes.swap_remove(i))
            .collect()
    }

    pub(crate) fn used_raw_prefix(&self) -> bool {
        self.raw_prefix
    }

    #[cfg(test)]
    pub(crate) fn parsed(&self) -> (&Overlay, &Overlay) {
        (&self.prior, self.complete_next.as_ref().unwrap_or(&self.next))
    }
}

/// The caller has proved an exact current plain pen run, then verified
/// that the ordinary merged checkpoint extended only that same run.
/// All inherited rows and claims must remain exact, and only entirely
/// fresh native draw rows can claim the new suffix. Use the same sheet
/// decoder as project(), including its global ownership/ID checks.
pub(crate) fn reconcile_fresh_append(
    prior: &[u8],
    edited: &[u8],
    old_run: crate::ink::PenRun,
    next_run: crate::ink::PenRun,
) -> Option<FreshAppend> {
    if old_run.first != next_run.first
        || old_run.parent != next_run.parent
        || old_run.last.0 != next_run.last.0
        || old_run.last.1 >= next_run.last.1
    {
        return None;
    }
    let plain = |shape: &Shape| {
        shape.data["kind"] == "draw-native"
            && shape.data["state"] == "live"
            && shape.data.get("parentId").is_none()
            && !shape.has_native_placements()
            && (shape.data.get("layer").is_none() || shape.layer() == Some(old_run.parent))
    };
    let inherited_range = ClaimRange::Within {
        first: old_run.first, last: old_run.last, nonempty: false,
    };
    let old = Overlay::read_with_claims(Some(prior), |shape| plain(shape).then_some(inherited_range))?;
    if !old.tombstones.is_empty() {
        return None;
    }
    reconcile_fresh_append_rows(prior, old.shapes.iter(), edited, old_run, next_run)
}

/// The full edited sheet is still supplied; this is a lexical proof that
/// every old serialized row is literally unchanged. Only enter after the
/// one-hot Replay's exact current bytes, ranks, read and native ownership
/// checks. Its ordered binding map is the complete inherited ID domain.
pub(crate) fn reconcile_raw_prefix_fresh_append(
    prior: &[u8],
    edited: &[u8],
    old_run: crate::ink::PenRun,
    next_run: crate::ink::PenRun,
    mut inherited_id: impl FnMut(&str) -> bool,
) -> Option<FreshAppend> {
    const START: &[u8] = b"{\"shapes\":[";
    let prefix = prior.strip_suffix(b"]}")?;
    if !prefix.starts_with(START) || prefix.len() <= START.len()
        || prefix.last() != Some(&b'}')
        || old_run.first != next_run.first
        || old_run.parent != next_run.parent
        || old_run.first.0 != old_run.last.0
        || old_run.last.0 != next_run.last.0
        || old_run.last.1 >= next_run.last.1
    {
        return None;
    }
    let tail = edited.strip_prefix(prefix)?.strip_prefix(b",")?;
    if !tail.ends_with(b"]}") {
        return None;
    }
    // Decode only the actual new tail using the ordinary strict overlay
    // decoder, shape checks and global claim uniqueness. No partial JSON
    // or advisory payload is accepted.
    let mut bytes = Vec::with_capacity(START.len() + tail.len());
    bytes.extend_from_slice(START);
    bytes.extend_from_slice(tail);
    let range = ClaimRange::Within {
        first: (old_run.last.0, old_run.last.1.checked_add(1)?),
        last: next_run.last,
        nonempty: true,
    };
    let next = Overlay::read_with_claims(Some(&bytes), |shape| {
        (shape.data["kind"] == "draw-native"
            && shape.data["state"] == "live"
            && shape.data.get("parentId").is_none()
            && !shape.has_native_placements()
            && (shape.data.get("layer").is_none() || shape.layer() == Some(old_run.parent))
            && !inherited_id(&shape.id)).then_some(range)
    })?;
    if next.shapes.is_empty() || !next.tombstones.is_empty() {
        return None;
    }
    // The certified prior owns only earlier native claims. All new claims
    // lie in the strictly disjoint suffix and all IDs are globally new.
    let fresh = (0..next.shapes.len()).collect();
    #[cfg(test)]
    let (prior, complete_next) = {
        let ordinary = reconcile_fresh_append(prior, edited, old_run, next_run)
            .expect("raw prefix must pass ordinary complete sheet proof");
        assert_eq!(ordinary.fresh.len(), next.shapes.len());
        for (at, shape) in ordinary.fresh.iter().zip(&next.shapes) {
            assert_eq!(serde_json::to_vec(&ordinary.next.shapes[*at]).unwrap(),
                serde_json::to_vec(shape).unwrap());
        }
        // Independently reconstruct the full sheet out of certified old
        // and new-only rows, and check the full reference decoder.
        let complete = Overlay {
            shapes: ordinary.prior.shapes.iter().cloned()
                .chain(next.shapes.iter().cloned()).collect(),
            tombstones: BTreeMap::new(),
        };
        assert_eq!(serde_json::to_vec(&complete).unwrap(),
            serde_json::to_vec(&ordinary.next).unwrap());
        (ordinary.prior, Some(complete))
    };
    Some(FreshAppend {
        next,
        fresh,
        raw_prefix: true,
        #[cfg(test)]
        prior,
        #[cfg(test)]
        complete_next,
    })
}

/// Only called by the one-hot Replay after checking exact current bytes,
/// exact visible ranks, and its normal-materialization certificate. The
/// borrowed rows have already passed the whole-sheet prior proof.
pub(crate) fn reconcile_checked_fresh_append<'a>(
    prior: &[u8],
    inherited_rows: impl Iterator<Item = &'a Shape>,
    edited: &[u8],
    old_run: crate::ink::PenRun,
    next_run: crate::ink::PenRun,
) -> Option<FreshAppend> {
    let result = reconcile_fresh_append_rows(prior, inherited_rows, edited, old_run, next_run);
    #[cfg(test)]
    if let Some(checked) = &result {
        // Independently revalidate the actual prior sheet, all of its
        // inherited claims and ID domain, then compare fresh index order.
        let ordinary = reconcile_fresh_append(prior, edited, old_run, next_run)
            .expect("cached proof must also pass ordinary full prior validation");
        assert_eq!(checked.fresh, ordinary.fresh);
        assert_eq!(serde_json::to_vec(&checked.next).unwrap(),
            serde_json::to_vec(&ordinary.next).unwrap());
    }
    result
}

fn reconcile_fresh_append_rows<'a>(
    _prior: &[u8],
    inherited_rows: impl Iterator<Item = &'a Shape>,
    edited: &[u8],
    old_run: crate::ink::PenRun,
    next_run: crate::ink::PenRun,
) -> Option<FreshAppend> {
    if old_run.first != next_run.first
        || old_run.parent != next_run.parent
        || old_run.last.0 != next_run.last.0
        || old_run.last.1 >= next_run.last.1
    {
        return None;
    }
    let plain = |shape: &Shape| {
        shape.data["kind"] == "draw-native"
            && shape.data["state"] == "live"
            && shape.data.get("parentId").is_none()
            && !shape.has_native_placements()
            && (shape.data.get("layer").is_none() || shape.layer() == Some(old_run.parent))
    };
    let suffix_range = ClaimRange::Within {
        first: (old_run.last.0, old_run.last.1.checked_add(1)?),
        last: next_run.last, nonempty: true,
    };
    // Keep the original ID domain throughout the walk. Consuming a
    // reference must not turn a duplicate old ID into a fresh shape.
    let mut inherited = HashMap::new();
    for shape in inherited_rows {
        if inherited.insert(shape.id.as_str(), Some(shape)).is_some() {
            return None;
        }
    }
    let mut remaining = inherited.len();
    let mut fresh = Vec::new();
    let mut fresh_ids = HashSet::new();
    let mut fresh_claims = HashSet::new();
    // Decode exactly the same complete sheet as read_with_claims.
    let mut next = Overlay::decode(edited)?;
    if !next.tombstones.is_empty() {
        return None;
    }
    for (at, shape) in next.shapes.iter_mut().enumerate() {
        if let Some(previous) = inherited.get_mut(shape.id.as_str()) {
            let previous = previous.take()?;
            // The prior row has passed normal Shape::validate and its
            // global claim/ID checks. Exact canonical props/data equality
            // proves this row is already in the same validated form,
            // including normalized coordinates. A raw value which would
            // need normalization instead takes the ordinary path.
            if previous.props.get() != shape.props.get()
                || !exact_json(&previous.data, &shape.data)
            {
                return None;
            }
            remaining -= 1;
            continue;
        }

        // Only fresh rows need ordinary per-shape validation again.
        // Their ID cannot occur in the original domain; each is unique
        // among fresh IDs, and each claimed pen lies strictly beyond the
        // already globally validated inherited range.
        shape.validate()?;
        if !plain(shape) || !fresh_ids.insert(shape.id.as_str()) {
            return None;
        }
        let ClaimRange::Within { first, last, .. } = suffix_range else {
            return None;
        };
        let mut claimed = false;
        shape.projections(|id| {
            claimed = true;
            id.0 == first.0 && id.0 == last.0
                && first.1 <= id.1 && id.1 <= last.1
                && fresh_claims.insert(id)
        })?;
        if !claimed {
            return None;
        }
        fresh.push(at);
    }
    if remaining != 0 || fresh.is_empty() {
        return None;
    }
    // Native placement rebinding and arrow following cannot apply to
    // these rows. Every inherited projection is identical in the two
    // exact native prefixes, and every new claim is live in the suffix.
    Some(FreshAppend {
        next,
        fresh,
        raw_prefix: false,
        #[cfg(test)]
        prior: Overlay::read(Some(_prior)).expect("certified prior overlay must decode"),
        #[cfg(test)]
        complete_next: None,
    })
}

// A gesture can erase native ink and edit a different browser object.
// Follow inherited strokes through the native edit. New browser drawings
// already refer to the result and must have distinct, live strokes there.
fn project(
    current_ink: &[u8],
    merged_ink: &[u8],
    overlay: &[u8],
    prior: Option<&[u8]>,
    mode: BindingMode,
) -> Option<(Overlay, bool, Option<Overlay>)> {
    let mut page = Overlay::read(Some(overlay))?;
    let mut changed = rebind_placements(&mut page, &[current_ink], merged_ink)?;
    if prior.is_none()
        && page.shapes.iter().all(|shape| {
            shape.data["state"] == "live"
                && shape.data["rendered"].as_array().is_some_and(Vec::is_empty)
        })
    {
        return Some((page, changed, None));
    }
    let before = crate::ink::live_lines(current_ink)?;
    // A journal validation compares the very same slice. Still parse it
    // and check every claimed line, but build the projection only once.
    let other = if std::ptr::eq(current_ink, merged_ink) {
        None
    } else {
        Some(crate::ink::live_lines(merged_ink)?)
    };
    let after = other.as_ref().unwrap_or(&before);
    let mut seen = HashSet::new();
    // A bound arrow recomputes its endpoints from the target shape. Moving
    // one without the other could put the browser and tablet out of step.
    let mut bound = HashSet::new();
    for shape in &page.shapes {
        shape.arrow_links(|target| {
            bound.insert(shape.id.clone());
            bound.insert(target.to_owned());
            Some(())
        })?;
    }
    let original = Overlay::read(prior)?;
    let sources: HashMap<_, _> = original.shapes.iter().map(|s| (&s.id, s)).collect();
    let mut moves = None;
    let mut projected: Option<HashMap<String, Shape>> = None;
    for mut shape in std::mem::take(&mut page.shapes) {
        if prior.is_some()
            && (original.tombstones.get(&shape.id) != page.tombstones.get(&shape.id)
                || !sources
                    .get(&shape.id)
                    .is_some_and(|old| old.same_projection(&shape)))
        {
            // A local tablet journal may already have followed the native
            // edit. A new pose, text or set of owned marks without a fresh
            // browser stamp must be reproducible from those exact pages.
            if let Some(old) = sources.get(&shape.id) {
                if old.data["version"] == shape.data["version"]
                    && !old.data["rendered"].as_array()?.is_empty()
                {
                    if original.tombstones.get(&shape.id) != page.tombstones.get(&shape.id) {
                        return None;
                    }
                    if projected.is_none() {
                        let mut claims = HashSet::new();
                        for shape in Overlay::read(Some(overlay))?.shapes {
                            shape.projections(|p| claims.insert(p))?;
                        }
                        let derived = project(
                            current_ink,
                            merged_ink,
                            prior?,
                            None,
                            BindingMode::Verify(&claims),
                        )?
                        .0;
                        projected = Some(
                            derived
                                .shapes
                                .into_iter()
                                .map(|s| (s.id.clone(), s))
                                .collect(),
                        );
                    }
                    projected
                        .as_mut()?
                        .get_mut(&shape.id)?
                        .verify_projection(&shape)?;
                }
            }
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
        let movable = shape.data["coordinateSpace"] == "page";
        let mut moved = false;
        let proven = missing.iter().all(|id| {
            before.contains_key(id)
                && (changes.erased.contains(id)
                    || changes.moved.get(id).is_some_and(|(to, shift)| {
                        moved |= shift.delta != [0., 0.];
                        (movable || shift.delta == [0., 0.])
                            && after.contains_key(to)
                            && !before.contains_key(to)
                    }))
        });
        // Keep the proven native successors but freeze the original pose.
        // Repositioning a bound shape here would also move an endpoint
        // the user didn't move on the tablet.
        if moved && bound.contains(&shape.id) {
            shape.data["state"] = "detached".into();
        }
        if proven && shape.bind_lines(changes, mode).is_some() {
            shape.projections(|id| {
                before.contains_key(&id) || (after.contains_key(&id) && seen.insert(id))
            })?;
            page.shapes.push(shape)
        } else {
            page.retire(shape.id, shape.data["version"].take())
        }
    }
    Some((page, changed, prior.map(|_| original)))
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
fn fresh_append_overlay_proof_matches_normal_and_rejects_mixed_rows() {
    let (both, first, old) = two_strokes();
    let mut old: Value = serde_json::from_str(old).unwrap();
    let shape = &mut old["shapes"][0];
    shape["kind"] = "draw-native".into();
    shape["extra"] = serde_json::from_str(r#"{"nested":{"a":1,"b":2},"float":0.0}"#).unwrap();
    let second = shape["rendered"][0]["items"].as_array_mut().unwrap().pop().unwrap();
    let mut next = old.clone();
    let mut added = next["shapes"][0].clone();
    added["shapeId"] = "fresh".into();
    added["rendered"][0]["items"] = serde_json::json!([second]);
    // The stable JSON sheet can place new random IDs before old ones.
    next["shapes"].as_array_mut().unwrap().insert(0, added);
    let old_pen = ([0x11; 16], 14);
    let parent = crate::ink::live_lines(&first).unwrap()[&old_pen].1;
    let run = crate::ink::PenRun { first: old_pen, last: old_pen, parent };
    let end = crate::ink::PenRun { last: ([0x11; 16], 15), ..run };
    let old_bytes = serde_json::to_vec(&old).unwrap();
    let next_bytes = serde_json::to_vec(&next).unwrap();
    let fast = reconcile_fresh_append(&old_bytes, &next_bytes, run, end).unwrap();
    let (reference, parsed) =
        reconcile_edit_with_validated(&first, &both, &old_bytes, Some(&next_bytes)).unwrap();
    assert_eq!(reference, next_bytes);
    let (old_ref, next_ref) = parsed.unwrap();
    let (old_fast, next_fast) = fast.parsed();
    assert_eq!(serde_json::to_vec(old_fast).unwrap(), serde_json::to_vec(&old_ref).unwrap());
    assert_eq!(serde_json::to_vec(next_fast).unwrap(), serde_json::to_vec(&next_ref).unwrap());
    let rows = fast.into_rows();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "fresh");
    for case in ["changed-old", "group", "parent", "detached", "missing", "duplicate",
        "foreign", "outside", "tombstone", "signed-zero", "version",
        "no-claim", "duplicate-shape"] {
        let mut mixed = next.clone();
        match case {
            "changed-old" => mixed["shapes"][1]["x"] = 99.into(),
            "group" => mixed["shapes"][0]["kind"] = "group".into(),
            "parent" => mixed["shapes"][0]["parentId"] = "other".into(),
            "detached" => mixed["shapes"][0]["state"] = "detached".into(),
            "missing" => { mixed["shapes"].as_array_mut().unwrap().pop(); }
            "duplicate" => mixed["shapes"][0]["rendered"][0]["items"][0]["clock"] = 14.into(),
            "foreign" => mixed["shapes"][0]["rendered"][0]["items"][0]["authorUuid"] =
                "22222222-2222-2222-2222-222222222222".into(),
            "outside" => mixed["shapes"][0]["rendered"][0]["items"][0]["clock"] = 16.into(),
            "tombstone" => mixed["tombstones"] = serde_json::json!({"gone":{"ts":2,"actor":"a"}}),
            "signed-zero" => mixed["shapes"][1]["extra"]["float"] =
                serde_json::from_str("-0.0").unwrap(),
            "version" => mixed["shapes"][1]["version"]["ts"] = 2.into(),
            "no-claim" => mixed["shapes"][0]["rendered"][0]["items"] = serde_json::json!([]),
            "duplicate-shape" => mixed["shapes"][0]["shapeId"] = "a".into(),
            _ => unreachable!(),
        }
        assert!(reconcile_fresh_append(
            &old_bytes, &serde_json::to_vec(&mixed).unwrap(), run, end,
        ).is_none(), "{case}");
    }

    // The original-ID map must retain consumed IDs. Here the genuine old
    // row is seen first, then a duplicate old ID with a distinct *valid*
    // fresh suffix claim. Fresh-claim uniqueness alone cannot reject it.
    let extended = crate::ink::PenRun { last: ([0x11; 16], 16), ..run };
    for duplicate_id in ["a", "fresh", "second-fresh"] {
        let mut mixed = next.clone();
        let mut duplicate = mixed["shapes"][0].clone();
        duplicate["shapeId"] = duplicate_id.into();
        if duplicate_id != "second-fresh" {
            duplicate["rendered"][0]["items"][0]["clock"] = 16.into();
        }
        mixed["shapes"].as_array_mut().unwrap().push(duplicate);
        assert!(reconcile_fresh_append(
            &old_bytes, &serde_json::to_vec(&mixed).unwrap(), run, extended,
        ).is_none(), "duplicate inherited ID, duplicate fresh ID or duplicate fresh claim: {duplicate_id}");
    }
    let mut duplicate = next.clone();
    duplicate["shapes"].as_array_mut().unwrap().push(next["shapes"][1].clone());
    assert!(reconcile_fresh_append(
        &old_bytes, &serde_json::to_vec(&duplicate).unwrap(), run, end,
    ).is_none(), "an exact repeated old row still has a duplicate ID");

    // A raw coordinate requiring normalization is not a previously
    // validated row. The full path still accepts the normalized result.
    let mut noncanonical = String::from_utf8(next_bytes.clone()).unwrap();
    let at = noncanonical.rfind(r#""x":1"#).unwrap();
    noncanonical.replace_range(at..at+r#""x":1"#.len(), r#""x":1.0"#);
    assert!(reconcile_fresh_append(&old_bytes, noncanonical.as_bytes(), run, end).is_none());
    let (unchanged, _) = reconcile_edit_with_validated(
        &first, &both, &old_bytes, Some(noncanonical.as_bytes()),
    ).unwrap();
    assert_eq!(unchanged, noncanonical.as_bytes());

    // Reordering input keys is only a real signed change when the decoder
    // retains that order. Exercise raw bytes so this test also checks a
    // serde_json build with preserve_order enabled.
    for (ordered, reversed) in [
        (r#""nested":{"a":1,"b":2}"#, r#""nested":{"b":2,"a":1}"#),
        (r#""x":1,"y":0"#, r#""y":0,"x":1"#),
    ] {
        let mut mixed = String::from_utf8(next_bytes.clone()).unwrap();
        // The second (old) row is the last occurrence of these fields.
        let at = mixed.rfind(ordered).expect("ordered adversarial fields");
        mixed.replace_range(at..at+ordered.len(), reversed);
        let mixed_page = Overlay::read(Some(mixed.as_bytes())).unwrap();
        let old_page = Overlay::read(Some(&old_bytes)).unwrap();
        let row = mixed_page.shapes.iter().find(|s| s.id == "a").unwrap();
        let canonical_changed =
            serde_json::to_vec(row).unwrap() != serde_json::to_vec(&old_page.shapes[0]).unwrap();
        assert_eq!(
            reconcile_fresh_append(&old_bytes, mixed.as_bytes(), run, end).is_none(),
            canonical_changed,
        );
    }
}

#[test]
fn same_page_reconciliation_still_checks_ownership_and_framing() {
    let (both, first, overlay) = two_strokes();
    let overlay = overlay.as_bytes();
    let check = |page: &[u8], shapes: &[u8]| {
        let result = reconcile_overlay(page, page, shapes);
        assert_eq!(result, reconcile_overlay(page, &page.to_vec(), shapes));
        result
    };
    assert_eq!(check(&both, overlay).as_deref(), Some(overlay));
    assert_ne!(check(&first, overlay).as_deref(), Some(overlay));
    assert!(check(&both[..both.len() - 1], overlay).is_none());
    let mut duplicate: Value = serde_json::from_slice(overlay).unwrap();
    let items = &mut duplicate["shapes"][0]["rendered"][0]["items"];
    items[1] = items[0].clone();
    assert!(check(&both, &serde_json::to_vec(&duplicate).unwrap()).is_none());

    // A shorter slice of the same allocation can be a genuine erase.
    let shorter = &both[..first.len()];
    assert_eq!(shorter, first);
    let erased = reconcile_overlay(&both, shorter, overlay).unwrap();
    assert_ne!(erased, overlay);
    assert_eq!(erased, reconcile_overlay(&both, &first, overlay).unwrap());
}

#[test]
fn restoring_relinks_just_the_recreated_marks() {
    let (_, _, old) = two_strokes();
    let old = old.as_bytes();
    let first = ([0x11; 16], 14);
    let second = ([0x11; 16], 15);
    let new = ([0x22; 16], 105);
    assert_eq!(restore_refs(old, &BTreeMap::new()).unwrap(), old);
    assert!(restore_refs(old, &BTreeMap::from([(first, second)])).is_none());
    let bytes = restore_refs(old, &BTreeMap::from([(first, new)])).unwrap();
    let page = Overlay::read(Some(&bytes)).unwrap();
    let items = &page.shapes[0].data["rendered"][0]["items"];
    assert_eq!(reference(&items[0]), Some(new));
    assert_eq!(reference(&items[1]), Some(second));
    assert_eq!(page.shapes[0].props.get(), "{}");
}

#[test]
fn shortening_only_reuses_a_prefix_with_a_stable_text_origin() {
    use serde_json::json;
    let start = json!({"textAlign":"start","autoSize":true});
    assert!(!suffix_can_reflow(true, &json!({}), &[]));
    assert!(!suffix_can_reflow(
        true,
        &start,
        &[json!({"partKey":"glyph:0"})]
    ));
    for align in ["middle", "end"] {
        assert!(suffix_can_reflow(
            true,
            &json!({"textAlign":align,"autoSize":true}),
            &[]
        ));
    }
    for key in ["marker:0", "highlight:0"] {
        assert!(suffix_can_reflow(true, &start, &[json!({"partKey":key})]));
    }
    assert!(suffix_can_reflow(
        true,
        &json!({"textAlign":"start","autoSize":false}),
        &[]
    ));
    assert!(suffix_can_reflow(false, &json!({"align":"middle"}), &[]));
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
fn grouped_loose_ink_and_native_arrow_targets_follow_restored_placements_without_claiming_a_copy() {
    use serde_json::json;
    let (both, first, old) = two_strokes();
    let mut label: Value = serde_json::from_str::<Value>(old).unwrap()["shapes"][0].take();
    let member = label["rendered"][0]["items"]
        .as_array_mut()
        .unwrap()
        .pop()
        .unwrap();
    label["parentId"] = "group".into();
    let mut group = label.clone();
    group["shapeId"] = "group".into();
    group["kind"] = "group".into();
    group["rendered"] = json!([]);
    group.as_object_mut().unwrap().remove("parentId");
    group["inkChildren"] = json!([{"shapeId":"loose","index":"a1","item":member}]);
    let mut arrow = label.clone();
    arrow["kind"] = "arrow".into();
    arrow["shapeId"] = "arrow".into();
    arrow["rendered"] = json!([]);
    arrow["inkTargets"] = json!([{"shapeId":"loose","item":member}]);
    let source = serde_json::to_vec(&json!({"shapes":[group,label,arrow]})).unwrap();
    let next = restore_refs(
        &source,
        &BTreeMap::from([(([0x11; 16], 15), ([0x22; 16], 75))]),
    )
    .unwrap();
    let restored: Value = serde_json::from_slice(&next).unwrap();
    let shapes = &restored["shapes"];
    assert_eq!(shapes[0]["inkChildren"][0]["item"]["clock"], 75);
    assert_eq!(shapes[1]["rendered"][0]["items"][0]["clock"], 14);
    assert_eq!(
        shapes[2]["inkTargets"][0]["item"],
        shapes[0]["inkChildren"][0]["item"]
    );
    let erased = reconcile_overlay(&both, &first, &source).unwrap();
    let erased: Value = serde_json::from_slice(&erased).unwrap();
    assert_eq!(erased["shapes"][0]["inkChildren"], json!([]));
    assert_eq!(erased["shapes"][2]["inkTargets"], json!([]));
    assert_eq!(erased["shapes"][1]["parentId"], "group");
}

#[test]
fn embedded_labels_erase_only_complete_source_clusters_and_keep_the_body() {
    use serde_json::json;
    let (both, first, old) = two_strokes();
    let mut sheet: Value = serde_json::from_str(old).unwrap();
    let items = sheet["shapes"][0]["rendered"][0]["items"].clone();
    for kind in ["arrow", "geo", "note"] {
        let shape = &mut sheet["shapes"][0];
        shape["kind"] = kind.into();
        shape["props"] = json!({"color":"red","richText":{"type":"doc","content":[
            {"type":"paragraph","content":[{"type":"text","text":"e\u{301}","marks":[{"type":"bold"}]}]}
        ]}});
        shape["rendered"] = json!([
            {"partKey":"contour:0","contentHash":"body","items":[items[0]]},
            {"partKey":"label:glyph:0","sourceLength":2,"contentHash":"label","items":[items[1]]}
        ]);
        let before = serde_json::to_vec(&sheet).unwrap();
        let bytes = reconcile_overlay(&both, &first, &before).unwrap();
        let output: Value = serde_json::from_slice(&bytes).unwrap();
        let shape = &output["shapes"][0];
        assert_eq!(shape["state"], "live");
        assert_eq!(shape["props"]["color"], "red");
        assert_eq!(
            shape["props"]["richText"]["content"][0]["content"],
            json!([])
        );
        assert_eq!(
            shape["rendered"],
            json!([sheet["shapes"][0]["rendered"][0]])
        );
        assert_eq!(reconcile_overlay(&first, &first, &bytes).unwrap(), bytes);
    }
}

#[test]
fn a_missing_joined_character_is_one_source_interval_even_across_paragraphs() {
    use serde_json::json;
    let (both, first, old) = two_strokes();
    let mut sheet: Value = serde_json::from_str(old).unwrap();
    let shape = &mut sheet["shapes"][0];
    let items = shape["rendered"][0]["items"].take();
    let initial = json!({"type":"heading","content":[{"type":"text","text":"🦆"}]});
    shape["props"] = json!({"richText":{"type":"doc","content":[initial,
        {"type":"paragraph","content":[{"type":"hardBreak"},{"type":"text","text":"👨‍👩‍👦"}]}
    ]}});
    shape["rendered"] = json!([
        {"partKey":"glyph:0","contentHash":"x","items":[items[0]]},
        {"partKey":"glyph:3","sourceLength":5,"contentHash":"y","items":[items[1]]},
    ]);
    let source = serde_json::to_vec(&sheet).unwrap();
    let erased = reconcile_overlay(&both, &first, &source).unwrap();
    let out: Value = serde_json::from_slice(&erased).unwrap();
    let content = &out["shapes"][0]["props"]["richText"]["content"];
    assert_eq!(out["shapes"][0]["state"], "live");
    assert_eq!(content[0], initial);
    assert_eq!(content[1]["content"], json!([{"type":"hardBreak"}]));
    let shape = &mut sheet["shapes"][0];
    shape["rendered"] =
        json!([{"partKey":"glyph:3","sourceLength":5,"contentHash":"y","items":items}]);
    let erased = reconcile_overlay(&both, &first, &serde_json::to_vec(&sheet).unwrap()).unwrap();
    let out: Value = serde_json::from_slice(&erased).unwrap();
    assert_eq!(out["shapes"][0]["state"], "detached");
    assert_eq!(out["shapes"][0]["props"], sheet["shapes"][0]["props"]);
    assert_eq!(out["shapes"][0]["rendered"][0]["items"], json!([items[0]]));
}

#[test]
fn overlapping_glyphs_and_invalid_portable_claims_are_rejected() {
    use serde_json::json;
    let (_, _, old) = two_strokes();
    let mut sheet: Value = serde_json::from_str(old).unwrap();
    let items = sheet["shapes"][0]["rendered"][0]["items"].take();
    let valid = |sheet: &Value| Overlay::read(Some(&serde_json::to_vec(sheet).unwrap())).is_some();
    for key in ["glyph:0", "glyph:1"] {
        sheet["shapes"][0]["rendered"] = json!([
            {"partKey":"glyph:0","sourceLength":2,"contentHash":"x","items":[items[0]]},
            {"partKey":key,"contentHash":"x","items":[items[1]]}
        ]);
        assert!(!valid(&sheet));
    }
    sheet["shapes"][0]["rendered"][1]["partKey"] = "glyph:2".into();
    assert!(valid(&sheet));
    sheet["shapes"][0]["rendered"][1]["items"][0] = items[0].clone();
    assert!(!valid(&sheet));
    sheet["shapes"][0]["rendered"][1]["items"][0]["clock"] = (1u64 << 48).into();
    assert!(!valid(&sheet));
    sheet["shapes"][0]["rendered"][1]["items"][0] = items[1].clone();
    sheet["shapes"][0]["layer"] = json!({"clock":11});
    assert!(!valid(&sheet));
    sheet["shapes"][0]["layer"] = json!({"clock":11,"authorUuid":null});
    assert!(valid(&sheet));
}

#[test]
fn only_explicitly_erased_claims_between_archived_text_labels_can_be_detached() {
    use serde_json::json;
    let raw = include_bytes!("../../../fixtures/ferrari-bridge-real-page.rm");
    let mut pens = crate::ink::live_lines(raw)
        .unwrap()
        .into_keys()
        .collect::<Vec<_>>();
    pens.sort_unstable();
    let item =
        |i: usize| json!({"authorUuid":crate::ink::uuid_string(pens[i].0),"clock":pens[i].1});
    let shape = |name: &str, i| {
        json!({"shapeId":name,"kind":"text","props":{},
        "x":1,"y":2,"rotation":0,"version":{"actor":"a","ts":1},"state":"live","renderRevision":"c",
        "rendered":[{"partKey":"glyph:0","sourceLength":2,"contentHash":"b","items":[item(0),item(i),item(1)]}]})
    };
    let old = json!({"shapes":[shape("a",2),shape("b",3)]});
    let props = r#"{"z":1, "text":"\u0061b"}"#;
    let bytes = old.to_string().replace("{}", props).into_bytes();
    let mut partial = raw.to_vec();
    crate::ink::retire_lines(&mut partial, [pens[0]].into()).unwrap();
    let mut erased = partial.clone();
    crate::ink::retire_lines(&mut erased, [pens[1]].into()).unwrap();
    assert!(Overlay::read(Some(&bytes)).is_none());
    assert!(restore_refs(&bytes, &BTreeMap::new()).is_none());
    for page in [raw.as_slice(), &partial, &erased[..20]] {
        assert!(archived_labels(&bytes, page, None).is_none());
    }
    let (repaired, _) = archived_labels(&bytes, &erased, None).unwrap();
    let parsed = Overlay::read(Some(&repaired)).unwrap();
    for (i, shape) in parsed.shapes.iter().enumerate() {
        assert_eq!(shape.props.get(), props);
        assert_eq!(shape.data["state"], "detached");
        assert_eq!(
            shape.data["rendered"][0],
            json!({
                "partKey":"glyph:0","sourceLength":2,"contentHash":"","items":[item(i+2)]
            })
        );
    }
    let refuse = |edit: fn(&mut Value)| {
        let mut page = old.clone();
        edit(&mut page["shapes"][1]);
        assert!(archived_labels(page.to_string().as_bytes(), &erased, None).is_none());
    };
    refuse(|shape| shape["kind"] = "geo".into());
    refuse(|shape| shape["shapeId"] = "a".into());
    refuse(|shape| shape["layer"] = json!({"authorUuid":null,"clock":90}));
    refuse(|shape| shape["rendered"][0]["items"][1]["clock"] = (1u64 << 47).into());
    refuse(|shape| shape["rendered"][0]["items"][1] = shape["rendered"][0]["items"][0].clone());
    refuse(|shape| shape["rendered"][0]["sourceLength"] = 0.into());
    for (kind, field) in [("arrow", "inkTargets"), ("group", "inkChildren")] {
        let mut page = old.clone();
        let mut loose = shape("c", 4);
        loose["kind"] = kind.into();
        loose["rendered"] = json!([]);
        loose[field] = json!([{"shapeId":"e","index":"a1","item":item(0)}]);
        page["shapes"].as_array_mut().unwrap().push(loose);
        assert!(archived_labels(page.to_string().as_bytes(), &erased, None).is_none());
        page["shapes"][2][field][0]["item"] = item(4);
        assert!(archived_labels(page.to_string().as_bytes(), &erased, None).is_some());
    }
}

#[test]
fn covered_pen_guard_checks_detached_and_rebound_claims() {
    use serde_json::json;
    let page = include_bytes!("../../../fixtures/ferrari-bridge-real-page.rm");
    let lines = crate::ink::live_lines(page).unwrap();
    let &pen = lines.keys().min().unwrap();
    let other = (pen.0, (1 << 48) - 1);
    assert!(!lines.contains_key(&other));
    let link = |(author, clock): Portable| json!({"authorUuid":crate::ink::uuid_string(author),"clock":clock});
    let accepts = |shape: &Value, id| {
        let bytes = serde_json::to_vec(&json!({"shapes":[shape]})).unwrap();
        excludes_pen(Some(&bytes), id, Some(page)).is_some()
    };
    let base = json!({"shapeId":"a","kind":"geo","props":{},"state":"detached",
        "x":1,"y":0,"rotation":0,"renderRevision":"a","version":{"ts":1,"actor":"a"},
        "rendered":[]});
    let mut shape = base.clone();
    shape["rendered"] = json!([{"partKey":"a","contentHash":"x","items":[link(pen)]}]);
    assert!(accepts(&shape, other));
    assert!(!accepts(&shape, pen));
    // The original claim is sound, but applying an unrelated alias may
    // move it to a missing placement or the wrong layer.
    let bytes = serde_json::to_vec(&json!({"shapes":[shape]})).unwrap();
    let rebound = restore_refs(&bytes, &BTreeMap::from([(pen, other)])).unwrap();
    assert!(excludes_pen(Some(&rebound), pen, Some(page)).is_none());
    let unrelated = (pen.0, other.1 - 1);
    shape["layer"] = link(other);
    assert!(!accepts(&shape, unrelated));
    for (kind, field) in [("group", "inkChildren"), ("arrow", "inkTargets")] {
        let mut shape = base.clone();
        shape["kind"] = kind.into();
        shape[field] = json!([{"shapeId":"b","index":"0","item":link(pen)}]);
        assert!(accepts(&shape, other));
        assert!(!accepts(&shape, pen));
        shape[field][0]["item"] = link(other);
        assert!(!accepts(&shape, pen));
    }
}

#[cfg(test)]
thread_local! {
    pub(crate) static REFERENCE_PARSES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[test]
fn a_pasted_label_decodes_each_consecutive_author_once_but_checks_all_clocks() {
    use serde_json::json;
    let a = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    let b = "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB";
    let item = |id: &str, clock: u64| json!({"authorUuid":id,"clock":clock});
    let mut shape: Shape = serde_json::from_value(json!({
        "shapeId":"quoted", "props":{}, "rendered":[
            {"partKey":"glyph:0","contentHash":"a","items":[item(a,14),item(a,15)]},
            {"partKey":"glyph:1","contentHash":"b","items":[item(a,16),item(b,17),item(a,18)]}
        ]
    }))
    .unwrap();
    REFERENCE_PARSES.set(0);
    let mut seen = vec![];
    shape
        .projections(|id| {
            seen.push(id);
            true
        })
        .unwrap();
    assert_eq!(
        seen,
        [
            ([0xaa; 16], 14),
            ([0xaa; 16], 15),
            ([0xaa; 16], 16),
            ([0xbb; 16], 17),
            ([0xaa; 16], 18)
        ]
    );
    assert_eq!(REFERENCE_PARSES.get(), 3);
    for invalid in [
        item(a, 1 << 48),
        item("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaax", 16),
        item("00000000-0000-0000-0000-000000000000", 0),
    ] {
        shape.data["rendered"][1]["items"][0] = invalid;
        assert!(shape.projections(|_| true).is_none());
    }
    // Reuse of an all-zero author must not bypass the forbidden zero clock.
    shape.data["rendered"][0]["items"] = json!([
        item("00000000-0000-0000-0000-000000000000", 1),
        item("00000000-0000-0000-0000-000000000000", 0)
    ]);
    assert!(shape.projections(|_| true).is_none());
}

#[test]
fn all_1219_projected_references_in_48_labels_are_still_checked() {
    use serde_json::json;
    let author = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    let mut clock = 1u64;
    let mut seen = 0u64;
    REFERENCE_PARSES.set(0);
    for i in 0..48 {
        let count = if i < 19 { 26 } else { 25 };
        let split = count / 2;
        let mut entries = |n: usize| {
            (0..n)
                .map(|_| {
                    let item = json!({"authorUuid":author,"clock":clock});
                    clock += 1;
                    item
                })
                .collect::<Vec<_>>()
        };
        let shape: Shape = serde_json::from_value(json!({
            "shapeId": format!("label:{i}"), "props":{}, "rendered":[
                {"partKey":"glyph:0","contentHash":"a","items":entries(split)},
                {"partKey":"glyph:1","contentHash":"b","items":entries(count-split)}
            ]
        }))
        .unwrap();
        shape
            .projections(|(id, n)| {
                seen += 1;
                assert_eq!(id, [0xaa; 16]);
                assert_eq!(n, seen);
                true
            })
            .unwrap();
    }
    assert_eq!(seen, 1219);
    assert_eq!(REFERENCE_PARSES.get(), 48);
}
