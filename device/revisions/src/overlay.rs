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
        let page: Self = serde_json::from_slice(bytes).ok()?;
        let mut ids = HashSet::new();
        for shape in &page.shapes {
            // RawValue preserves the browser's key order but skips checking
            // whether escaped surrogate pairs form valid Unicode.
            if shape.props.get().contains("\\u") {
                serde_json::from_str::<Value>(shape.props.get()).ok()?;
            }
            let s = &shape.data;
            if !ids.insert(&shape.id)
                || !matches!(
                    s["kind"].as_str()?,
                    "text" | "geo" | "arrow" | "line" | "draw-native" | "note" | "highlight"
                )
                || !matches!(s["state"].as_str()?, "live" | "detached")
                || !s["renderRevision"].is_string()
                || !["x", "y", "rotation"].iter().all(|k| s[k].is_number())
                || !version(&s["version"])
                || !["opacityVersion", "browserIndexVersion"]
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
        obsolete: &mut HashSet<crate::ink::Portable>,
    ) -> Option<Self> {
        for (id, stamp) in other.tombstones {
            self.retire(id, stamp);
        }
        // Preserve local paint order, then append new incoming shapes.
        let mut pairs: IndexMap<String, (Shape, Option<Value>)> = IndexMap::new();
        for mut s in self.shapes.into_iter().chain(other.shapes) {
            if let Some((winner, peer)) = pairs.get_mut(&s.id) {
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
                            && !winner.same_projection(&s)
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
                        | "opacity"
                        | "opacityVersion"
                        | "browserIndex"
                        | "browserIndexVersion"
                )
            })
        }
        self.props.get() == other.props.get() && content(&self.data).eq(content(&other.data))
    }

    // Follow proven successors and drop erased references in one pass.
    // A uniform move or a whole glyph suffix can also update the source.
    // For mixed edits keep the original for explicit reattachment.
    fn rebind(&mut self, changes: &crate::ink::LineChanges) -> Option<()> {
        let mut uniform = self.data["state"] == "live";
        let mut shift = None;
        let mut repair = self.data["kind"] == "text" && uniform;
        let parts = self.data["rendered"].as_array_mut()?;
        let mut cut = HashSet::new();
        let mut last = None;
        for part in parts.iter_mut() {
            let glyph = part["partKey"]
                .as_str()?
                .strip_prefix("glyph:")
                .and_then(|key| key.parse::<usize>().ok());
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
            if n != items.len() {
                match glyph {
                    Some(i) if items.is_empty() => {
                        cut.insert(i);
                    }
                    _ => repair = false,
                }
            } else if let Some(i) = glyph {
                last = Some(i.max(last.unwrap_or(0)));
            }
            if moved || n != items.len() {
                part["contentHash"] = "".into();
            }
        }
        parts.retain(|p| !p["items"].as_array().unwrap().is_empty());
        if parts.is_empty() {
            return None;
        }
        self.data["renderRevision"] = "".into();
        if let Some(shift) = shift {
            if uniform {
                // Match RM_SCALE in packages/rm-ink/src/pen.ts.
                for (axis, delta) in ["x", "y"].into_iter().zip(shift.delta) {
                    let at = self.data[axis].as_f64()? + delta * (144. / 226.);
                    self.data[axis] = serde_json::Number::from_f64(at)?.into();
                }
                return Some(());
            }
        }
        // Even a detached label must not bring an erased suffix back
        // when the user reattaches it.
        if repair && !cut.is_empty() && last.is_some_and(|end| cut.iter().all(|&i| i > end)) {
            let mut props: Value = serde_json::from_str(self.props.get()).ok()?;
            if props
                .get_mut("richText")
                .is_some_and(|text| erase_glyphs(text, &mut cut))
            {
                self.props = serde_json::value::to_raw_value(&props).ok()?;
                if shift.is_none() {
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

// Reordering and explicit opacity writes can outlive a concurrent geometry edit.
fn metadata(shape: &mut Value, other: Option<&Value>, deleted: Option<&Value>) -> Option<()> {
    for (field, stamp) in [
        ("browserIndex", "browserIndexVersion"),
        ("opacity", "opacityVersion"),
    ] {
        fn clock<'a>(s: &'a Value, stamp: &str) -> &'a Value {
            s.get(stamp).unwrap_or(&s["version"])
        }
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
    reconcile_native(current_ink, merged_ink, overlay, None)
}

// A browser can change opacity, order, or another object between two
// native edits. Recover only sources whose actual projection, version
// and deletion history match the tablet's adjustment to the common page.
fn native_sources(
    base: &[u8],
    live: &[u8],
    old: &[u8],
    current: &Overlay,
) -> Option<HashMap<String, Shape>> {
    let expected = Overlay::read(Some(&reconcile_overlay(base, live, old)?))?;
    let previous = Overlay::read(Some(old))?;
    let mut originals = previous.shapes.into_iter();
    let actual: HashMap<_, _> = current.shapes.iter().map(|s| (&s.id, s)).collect();
    let mut sources = HashMap::new();
    // Reconciliation preserves the original order of surviving shapes.
    for derived in expected.shapes {
        let mut original = originals.find(|s| s.id == derived.id)?;
        let Some(shape) = actual.get(&derived.id) else {
            continue;
        };
        if expected.tombstones.get(&derived.id) != current.tombstones.get(&derived.id)
            || derived.data["version"] != shape.data["version"]
            || !derived.same_projection(shape)
            || original.same_projection(&derived)
        {
            continue;
        }
        metadata(
            &mut original.data,
            Some(&shape.data),
            current.tombstones.get(&derived.id),
        )?;
        sources.insert(derived.id, original);
    }
    Some(sources)
}

pub(super) fn reconcile_native(
    current_ink: &[u8],
    merged_ink: &[u8],
    overlay: &[u8],
    original: Option<(&[u8], &[u8])>,
) -> Option<Vec<u8>> {
    let mut page = Overlay::read(Some(overlay))?;
    if page.shapes.iter().all(|shape| {
        shape.data["state"] == "live"
            && shape.data["rendered"].as_array().is_some_and(Vec::is_empty)
    }) {
        return Some(overlay.to_vec());
    }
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
    let mut sources = original
        .and_then(|(base, old)| native_sources(base, current_ink, old, &page))
        .unwrap_or_default();
    let mut ancestor = None;
    let mut moves = None;
    let mut changed = false;
    for mut shape in std::mem::take(&mut page.shapes) {
        let (current_ink, before, moves) = if let Some(source) = sources.remove(&shape.id) {
            shape = source;
            changed = true;
            let (base, _) = original?;
            if ancestor.is_none() {
                ancestor = Some((crate::ink::live_lines(base)?, None));
            }
            let (lines, edits) = ancestor.as_mut()?;
            (base, &*lines, edits)
        } else {
            (current_ink, &before, &mut moves)
        };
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
    if !changed {
        Some(overlay.to_vec())
    } else {
        serde_json::to_vec(&page).ok()
    }
}

pub fn merge_overlay(
    current_ink: &[u8],
    incoming_ink: &[u8],
    ink: &[u8],
    prior: Option<&[u8]>,
    incoming: Option<&[u8]>,
    current: Option<&[u8]>,
) -> Option<(Vec<u8>, HashSet<crate::ink::Portable>)> {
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
        (right, incoming)
    } else {
        (left.merge(right, &inherited, &mut obsolete)?, None)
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
    }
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
        merge_overlay(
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
        merge_overlay(ink, &both, after, Some(old), Some(change), Some(&erased))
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
    let intact = merge_overlay(&both, &both, &both, Some(old), Some(edit), Some(old));
    assert_eq!(intact.unwrap().0, edit);
    // Neither a new claim on unrelated ink nor reuse of a replaced
    // glyph under the same author and clock proves shape ownership.
    assert!(merge_overlay(&both, &both, &both, None, Some(edit), None).is_none());
    let mut changed = both.clone();
    changed[ink.len() - 17] ^= 1;
    let merged = |live: &[u8], draft: &[u8]| {
        merge_overlay(live, draft, &changed, Some(old), Some(edit), Some(old))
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
        merge_overlay(&[], &[], &[], None, Some(a.as_bytes()), Some(b.as_bytes()))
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
        "browserIndex":"a1","opacity":1,"opacityVersion":{"ts":1,"actor":"a"}}],
        "tombstones":{"a":{"ts":2,"actor":"b"}}}"#;
    for (a, b) in [
        (older.as_slice(), newer.as_slice()),
        (newer.as_slice(), older.as_slice()),
    ] {
        let (merged, _) = merge_overlay(&[], &[], &[], None, Some(a), Some(b)).unwrap();
        let page = Overlay::read(Some(&merged)).unwrap();
        let shape = &page.shapes[0];
        assert_eq!(shape.props.get(), r#"{"z":1,"a":2}"#);
        assert_eq!(shape.data["browserIndex"], "a2");
        assert_eq!(shape.data["opacity"], 0.5);
        let deleted = br#"{"shapes":[],"tombstones":{"a":{"ts":4,"actor":"b"}}}"#;
        let (erased, _) = merge_overlay(&[], &[], &[], None, Some(deleted), Some(&merged)).unwrap();
        assert!(Overlay::read(Some(&erased)).unwrap().shapes.is_empty());
    }
}

#[test]
fn native_sources_follow_only_the_unchanged_shape_identity() {
    use serde_json::json;
    let (base, live, prior) = two_strokes();
    let derived = reconcile_overlay(&base, &live, prior.as_bytes()).unwrap();
    let mut page: Value = serde_json::from_slice(&derived).unwrap();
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
        native_sources(&base, &live, prior.as_bytes(), &current)
            .unwrap()
            .remove("a")
    };
    let shape = source(&page).unwrap();
    assert_eq!(shape.data["browserIndex"], "a2");
    assert_eq!(
        shape.data["rendered"][0]["items"].as_array().unwrap().len(),
        2
    );
    for (field, value) in [
        ("props", json!({"text":"changed"})),
        ("x", json!(5)),
        ("version", json!({"ts":3,"actor":"c"})),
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
