//! Preserve changes to independent fields. The on-disk entry is a field
//! assignment, not a serialized copy of the entire library or catalogue.
use super::*;
use serde_json::{Map, Value};

type Field = (String, String);
type Cells = BTreeMap<Field, Value>;
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Updates {
    // Use JSON bytes for individual values. Postcard does not have a
    // self-describing value type. An absent value is an explicit removal.
    writes: BTreeMap<Field, Option<Vec<u8>>>,
    // The first complete observation is already a lossless field set.
    original: Option<Vec<u8>>,
    spelling: Option<Vec<u8>>,
    // An open follows the same page across insertions and draft forks.
    pub(super) reading: Option<String>,
    // A listing change must advance a native clock even if a concurrent
    // open took the same version. Each save counts the earlier observations
    // with which its own update could conflict.
    observed_inputs: Option<u64>,
}

fn read(bytes: &[u8]) -> R<Value> {
    serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))
        .map_err(|_| INVALID)
}
fn json(v: &Value) -> R<Vec<u8>> {
    serde_json::to_vec(v).map_err(|_| INVALID)
}
fn attrs(s: &Value) -> R<&Map<String, Value>> {
    s.as_object().ok_or(INVALID)
}

fn directory_cells(scope: &str, b: &[u8]) -> R<Cells> {
    let mut out = Cells::new();
    for item in crate::directory::decode(b, scope)? {
        let id = item.document;
        let meta: Value = serde_json::from_str(&item.metadata).map_err(|_| INVALID)?;
        for (k, v) in attrs(&meta)? {
            out.insert((id.clone(), format!("m/{k}")), v.clone());
        }
        if let Some(book) = item.book {
            out.insert(
                (id.clone(), "book".into()),
                serde_json::to_value(book).map_err(|_| INVALID)?,
            );
        }
        if let Some(index) = item.indexed {
            out.insert((id.clone(), "indexed".into()), index.into());
        }
        if item.excluded {
            out.insert((id.clone(), "excluded".into()), true.into());
        }
        for d in item.trashed_by {
            out.insert((id.clone(), format!("t/{d}")), true.into());
        }
    }
    Ok(out)
}

// A future register may be nested under a field we cannot draw.
// Only translate its structured timestamp, never free text or a similar ID.
fn registers(value: &mut Value, convert: &mut impl FnMut(&str) -> R<Option<String>>) -> R<()> {
    match value {
        Value::Array(values) => {
            for value in values {
                registers(value, convert)?;
            }
        }
        Value::Object(map) => {
            let register = map.contains_key("value");
            for (name, v) in map {
                if register && name == "timestamp" {
                    if let Value::String(stamp) = v {
                        if let Some(next) = convert(stamp)? {
                            *stamp = next;
                        }
                        continue;
                    }
                }
                registers(v, convert)?;
            }
        }
        _ => (),
    }
    Ok(())
}

const POSITIONS: [&str; 2] = ["coverPageNumber", "lastOpenedPage"];

fn object_cells(key: &str, bytes: &[u8]) -> R<Cells> {
    let mut out = Cells::new();
    let mut root = read(bytes)?;
    // A slot is local to this particular order. Keep the identity before
    // integrating insertions by other writers, then number the final list.
    if key == "content" {
        if let Some(order) = crate::catalogue::document_order(&root) {
            for name in POSITIONS {
                if let Some(page) = root[name]
                    .as_u64()
                    .and_then(|p| order.get(usize::try_from(p).ok()?))
                {
                    root[name] = format!("@{page}").into();
                }
            }
        }
    }
    if key == "content" && (root["formatVersion"] == 2 || root["cPages"]["pages"].is_array()) {
        let cp = root["cPages"].as_object_mut().ok_or(INVALID)?;
        let pages = cp.get("pages").and_then(Value::as_array).ok_or(INVALID)?;
        // Some stock catalogues omit the empty author table. Their pages
        // still own individual registers, just as with an explicit [].
        let authors = match cp.get("uuids") {
            Some(v) => v.as_array().ok_or(INVALID)?.as_slice(),
            None => {
                out.insert(("@catalogue".into(), "uuids".into()), Value::Null);
                &[]
            }
        };
        let mut slots = BTreeMap::new();
        for info in authors {
            let id = info["first"]
                .as_str()
                .filter(|s| crate::catalogue::uuid(s))
                .ok_or(INVALID)?;
            let slot = info["second"]
                .as_u64()
                .filter(|s| (1..=65535).contains(s))
                .ok_or(INVALID)?;
            if slots.insert(slot, id.to_owned()).is_some()
                || out
                    .insert(("@authors".into(), id.into()), info.clone())
                    .is_some()
            {
                return Err(INVALID);
            }
        }
        // xochitl keeps native array order for tied fractional positions.
        // Record adjacent IDs only within a tie. An insertion by another
        // author can then land in the same gap without reversing either run.
        let mut ties = BTreeMap::<_, Vec<_>>::new();
        for entry in pages {
            let id = entry["id"]
                .as_str()
                .filter(|s| crate::catalogue::uuid(s))
                .ok_or(INVALID)?;
            ties.entry(crate::catalogue::position(entry))
                .or_default()
                .push(id);
        }
        for group in ties.values().filter(|g| g.len() > 1) {
            for (i, &id) in group.iter().enumerate() {
                let prior = i.checked_sub(1).and_then(|j| group.get(j));
                out.insert(
                    ("@tie".into(), id.into()),
                    serde_json::json!([prior, group.get(i + 1)]),
                );
            }
        }
        let mut collect = |id: &str, field: &str, v: &Value| -> R<()> {
            // A positive slot in a known native register belongs to this
            // observation. Never borrow a same-numbered slot from a peer.
            let native = if id == "@catalogue" {
                matches!(field, "original" | "lastOpened")
            } else {
                matches!(
                    field,
                    "idx" | "template" | "deleted" | "redir" | "scrollTime" | "verticalScroll"
                )
            };
            if native {
                if let Some(stamp) = v.get("timestamp") {
                    let (slot, clock) = stamp
                        .as_str()
                        .and_then(|v| v.split_once(':'))
                        .ok_or(INVALID)?;
                    let slot = slot.parse::<u64>().map_err(|_| INVALID)?;
                    let clock = clock.parse::<u64>().map_err(|_| INVALID)?;
                    if (slot != 0 && !slots.contains_key(&slot)) || clock >= 1 << 48 {
                        return Err(INVALID);
                    }
                }
            }
            let mut value = v.clone();
            registers(&mut value, &mut |stamp| {
                if stamp.starts_with('@') {
                    return Ok(Some(format!("@{stamp}")));
                }
                let Some((slot, clock)) = stamp.split_once(':') else {
                    return Ok(None);
                };
                let (Ok(n), Ok(_)) = (slot.parse::<u64>(), clock.parse::<u64>()) else {
                    return Ok(None);
                };
                if n == 0 {
                    return Ok(None);
                }
                // A field in an unknown extension can contain an ordinary
                // time ("12:34"). Only translate registered author numbers.
                // Do not turn the whole catalogue into a file replacement.
                Ok(slots.get(&n).map(|author| format!("@{author}:{clock}")))
            })?;
            if out.insert((id.into(), field.into()), value).is_some() {
                return Err(INVALID);
            }
            Ok(())
        };
        for entry in pages {
            let id = entry["id"]
                .as_str()
                .filter(|s| crate::catalogue::uuid(s))
                .ok_or(INVALID)?;
            for (k, v) in attrs(entry)? {
                collect(id, k, v)?;
            }
        }
        for (k, v) in cp.iter() {
            if k != "pages" && k != "uuids" {
                collect("@catalogue", k, v)?;
            }
        }
        *cp = Map::new();
    }
    for (k, v) in attrs(&root)? {
        out.insert((String::new(), k.clone()), v.clone());
    }
    Ok(out)
}

fn cells(scope: &str, key: &str, bytes: &[u8]) -> R<Cells> {
    if key == "directory" {
        directory_cells(scope, bytes)
    } else {
        object_cells(key, bytes)
    }
}

// A malformed v2 register set must not turn into a whole-file assignment
// which can erase a peer's pages. Retain the exact input for a newer reader.
fn unsupported_catalogue(key: &str, bytes: &[u8]) -> bool {
    key == "content" && read(bytes).is_ok_and(|v| v["formatVersion"] == 2)
}

impl Updates {
    pub(super) fn changes_sheet(&self) -> bool {
        self.original.is_some()
            || self.writes.iter().any(|((id, field), value)| {
                if id.is_empty() {
                    matches!(
                        field.as_str(),
                        "pages" | "cPages" | "fileType" | "redirectionPageMap" | "formatVersion"
                    )
                } else {
                    matches!(field.as_str(), "redir" | "deleted")
                        || field == "id" && value.is_none()
                }
            })
    }
    pub(super) fn touches_layout(&self, page: &str) -> bool {
        self.original.is_some()
            || self.writes.keys().any(|(id, field)| {
                id == page
                    || id.is_empty()
                        && matches!(
                            field.as_str(),
                            "pages" | "cPages" | "fileType" | "redirectionPageMap"
                        )
            })
    }
    pub fn capture(scope: &str, key: &str, old: Option<&[u8]>, new: &[u8], force: bool) -> R<Self> {
        let original = || Self {
            writes: BTreeMap::new(),
            original: Some(new.into()),
            spelling: None,
            observed_inputs: None,
            reading: None,
        };
        let mut after = match cells(scope, key, new) {
            Ok(values) => values,
            Err(_) if unsupported_catalogue(key, new) => return Ok(original()),
            Err(e) => return Err(e),
        };
        let Some(before) = old.and_then(|bytes| cells(scope, key, bytes).ok()) else {
            return Ok(original());
        };
        // A legacy list may reorder its page IDs without rewriting the
        // matching numeric slots. Resolve unchanged slots against the base.
        let pages = (String::new(), "pages".into());
        if key == "content" && after.contains_key(&pages) && before.get(&pages) != after.get(&pages)
        {
            let raw = read(new)?;
            let base = read(old.ok_or(INVALID)?)?;
            for name in POSITIONS {
                let field = (String::new(), name.into());
                if raw[name].is_u64() && raw[name] == base[name] {
                    if let Some(value) = before.get(&field) {
                        after.insert(field, value.clone());
                    }
                }
            }
        }
        let mut writes = BTreeMap::new();
        for (field, value) in &after {
            if force || before.get(field) != Some(value) {
                writes.insert(field.clone(), Some(json(value)?));
            }
        }
        for field in before.keys() {
            if !after.contains_key(field) {
                writes.insert(field.clone(), None);
            }
        }
        // A page number belongs to a particular open. A later open can
        // select the same slot, and a page turn can keep the same time.
        if matches!(key, "metadata" | "directory") {
            let (time, page) = reading_fields(key);
            let locations: BTreeSet<_> = writes
                .keys()
                .filter_map(|(id, k)| (k == time || k == page).then_some(id.clone()))
                .collect();
            for id in locations {
                for name in [time, page] {
                    let path = (id.clone(), name.to_string());
                    if let Some(value) = after.get(&path) {
                        writes.insert(path, Some(json(value)?));
                    }
                }
            }
        }
        let observed_inputs = if key == "metadata"
            && writes.keys().any(|(g, k)| {
                g.is_empty()
                    && (crate::catalogue::LISTING.contains(&k.as_str())
                        || matches!(k.as_str(), "version" | "lastModified"))
            }) {
            let field = (String::new(), "version".to_string());
            if let Some(version) = after.get(&field) {
                writes.insert(field, Some(json(version)?));
            }
            Some(0)
        } else {
            None
        };
        Ok(Self {
            writes,
            observed_inputs,
            reading: None,
            original: None,
            spelling: (key != "directory" && new.len() <= 8192).then(|| new.into()),
        })
    }
    pub fn empty(&self) -> bool {
        self.original.is_none() && self.writes.is_empty()
    }
    pub fn validate(&self, scope: &str, key: &str) -> R<()> {
        if self
            .reading
            .as_deref()
            .is_some_and(|s| key != "metadata" || !crate::catalogue::uuid(s))
            || self.observed_inputs.is_some() && key != "metadata"
        {
            return Err(INVALID);
        }
        if let Some(raw) = &self.original {
            if !self.writes.is_empty() {
                return Err(INVALID);
            }
            if let Err(e) = cells(scope, key, raw) {
                if !unsupported_catalogue(key, raw) {
                    return Err(e);
                }
            }
        }
        if self.writes.len() > 2_000_000 {
            return Err(INVALID);
        }
        for ((object, field), value) in &self.writes {
            if object.len() > 256 || field.len() > 16384 {
                return Err(INVALID);
            }
            if let Some(b) = value {
                read(b)?;
            }
        }
        Ok(())
    }
}

// A queued, standalone layout gesture is based on the page that was
// visible when the editor signed it. Its decision cannot follow a deleted
// page into a later one that happens to use the same ID. Preserve the
// assignment in History and project only the author's slot declaration,
// which a subsequent edit to a different page may already reference.
impl Updates {
    fn layout_only(&self) -> bool {
        self.writes.keys().all(|(id, name)| match id.as_str() {
            "@authors" | "@tie" => true,
            "@catalogue" => name == "lastOpened",
            "" => matches!(
                name.as_str(),
                "coverPageNumber" | "lastOpenedPage" | "pageCount"
            ),
            _ => {
                crate::catalogue::uuid(id)
                    && matches!(name.as_str(), "idx" | "deleted" | "template")
            }
        })
    }

    pub(super) fn use_authors(&mut self, other: &Self) {
        if self.original.is_none() {
            for (path, value) in &other.writes {
                if path.0 == "@authors" && value.is_some() {
                    self.writes
                        .entry(path.clone())
                        .or_insert_with(|| value.clone());
                }
            }
        }
    }
    pub(super) fn authors_only(&self) -> Self {
        let mut kept = self.clone();
        kept.writes
            .retain(|(id, _), value| id == "@authors" && value.is_some());
        kept.spelling = None;
        kept
    }
}

impl Log {
    // A private fork keeps the original rank of every inherited assignment.
    // Comparing those ranks across the two complete logs distinguishes a
    // genuinely shared retirement from an ID reused on only one side, even
    // when both live sheets have identical paper and empty native bytes.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub(super) fn retirements(&self, page: &str) -> R<BTreeSet<Rank>> {
        if self.prefix.is_some() {
            return Err(HISTORY);
        }
        let mut cuts = BTreeSet::new();
        let ink = format!("{page}/ink");
        let visible = self.paper_scope(None)?;
        for (at, row) in self.paths.get(&ink).into_iter().flatten() {
            if matches!(row.data, Change::Remove) && row.visible(None)
                || matches!(row.data, Change::ArchiveAppend(..))
                    && row.visible(visible.for_key(&ink))
            {
                cuts.insert(at.clone());
            }
        }
        let id = (page.to_owned(), "id".into());
        let deleted = (page.to_owned(), "deleted".into());
        for (at, row) in self.paths.get("content").into_iter().flatten() {
            let Change::Fields(f) = &row.data else {
                continue;
            };
            if row.visible(None)
                && !visible.layout.contains_key(at)
                && (f.writes.get(&id) == Some(&None)
                    || f.writes
                        .get(&deleted)
                        .and_then(|v| v.as_deref())
                        .map(read)
                        .transpose()?
                        .is_some_and(|v| v["value"] == 1))
            {
                cuts.insert(at.clone());
            }
        }
        Ok(cuts)
    }

    pub(super) fn held_layout(&self, have: Option<&[Have]>) -> R<BTreeMap<Rank, BTreeSet<String>>> {
        let mut held = BTreeMap::<Rank, BTreeSet<String>>::new();
        let Some(content) = self.paths.get("content") else {
            return Ok(held);
        };
        let visible = |at: &Rank| have.is_none_or(|h| at.in_set(h)) && !at.in_set(&self.archived);
        let mut closed = Vec::new();
        let mut reopened = BTreeMap::<&str, Vec<&Rank>>::new();
        let mut recreated = BTreeMap::<&str, Vec<&Rank>>::new();
        for at in self.removals.iter().filter(|at| visible(at)) {
            for key in &self.timeline.get(at).ok_or(MISSING)?.removed {
                let Some(page) = key.strip_suffix("/ink") else {
                    continue;
                };
                closed.push((page, at, true));
                if recreated.contains_key(page) {
                    continue;
                }
                let entries = recreated.entry(page).or_default();
                for row in self.paths.get(key).into_iter().flat_map(|p| p.values()) {
                    if row.data.present() {
                        entries.extend(row.publications.iter().filter(|r| visible(r)));
                    }
                }
            }
        }
        for row in content.values().filter(|v| v.visible(have)) {
            let Change::Fields(f) = &row.data else {
                continue;
            };
            for ((page, field), value) in &f.writes {
                if !matches!(field.as_str(), "id" | "deleted") || !crate::catalogue::uuid(page) {
                    continue;
                }
                let deleted = if field == "id" {
                    value.is_none()
                } else {
                    value
                        .as_deref()
                        .map(read)
                        .transpose()?
                        .is_some_and(|v| v["value"] == 1)
                };
                for at in row.publications.iter().filter(|r| visible(r)) {
                    if deleted {
                        closed.push((page.as_str(), at, false));
                    } else {
                        reopened.entry(page).or_default().push(at);
                    }
                }
            }
        }
        for (page, cut, file) in closed {
            // Two independent removals must not cancel one another. A newly
            // written ink file cannot by itself supersede a catalogue removal.
            let next = if file { &recreated } else { &reopened };
            if !next.get(page).is_some_and(|next| {
                next.iter()
                    .any(|at| self.timeline.get(at).is_some_and(|e| cut.in_set(&e.seen)))
            }) {
                continue;
            }
            let removed = self.timeline.get(cut).ok_or(MISSING)?;
            for (at, row) in content {
                let Change::Fields(f) = &row.data else {
                    continue;
                };
                if at == cut
                    || !visible(at)
                    || !row.publications.contains(at)
                    || at.in_set(&removed.seen)
                    || !f.writes.keys().any(|(id, k)| {
                        id == page && matches!(k.as_str(), "idx" | "deleted" | "template")
                    })
                {
                    continue;
                }
                let entry = self.timeline.get(at).ok_or(MISSING)?;
                if entry.kind == "edit"
                    && entry.changed == ["content"]
                    && !cut.in_set(&entry.seen)
                    && f.layout_only()
                {
                    held.entry(at.clone()).or_default().insert(page.to_owned());
                }
            }
        }
        Ok(held)
    }
}

fn reading_fields(key: &str) -> (&'static str, &'static str) {
    if key == "directory" {
        ("m/lastOpened", "m/lastOpenedPage")
    } else {
        ("lastOpened", "lastOpenedPage")
    }
}

fn keep_newer(field: &Field, prev: &Value, next: &Value) -> bool {
    let (group, name) = field;
    if matches!(
        name.as_str(),
        "lastOpened" | "lastModified" | "m/lastOpened" | "m/lastModified" | "version" | "m/version"
    ) {
        let number = |v: &Value| v.as_u64().or_else(|| v.as_str()?.parse().ok());
        if let (Some(a), Some(b)) = (number(prev), number(next)) {
            return a > b;
        }
    }
    if !group.is_empty() && name != "m/parent" {
        // cPages compares standard UUID bytes, unlike the .rm author table.
        // Equal clocks prefer the smaller author (3.29, idx/template/deleted).
        let clock = |v: &Value| -> Option<(u64, std::cmp::Reverse<String>)> {
            let (writer, n) = v["timestamp"].as_str()?.split_once(':')?;
            let canonical = if writer == "0" {
                "00000000-0000-0000-0000-000000000000"
            } else {
                writer.strip_prefix('@')?
            };
            Some((
                n.parse().ok()?,
                std::cmp::Reverse(canonical.to_ascii_lowercase()),
            ))
        };
        if let (Some(a), Some(b)) = (clock(prev), clock(next)) {
            return a > b;
        }
    }
    false
}

fn move_ok(state: &Cells, child: &str, parent: &str) -> bool {
    let mut current = parent;
    for _ in 0..=state.len() {
        if current == child {
            return false;
        }
        if current.is_empty() || current == "trash" {
            return true;
        }
        let Some(next) = state
            .get(&(current.to_owned(), "m/parent".into()))
            .and_then(Value::as_str)
        else {
            // A folder born later in the same transaction is valid. The
            // complete directory is checked before a caller can install it.
            return true;
        };
        current = next;
    }
    false
}

fn assign(data: &mut Cells, field: &Field, value: &Option<Vec<u8>>, directory: bool) -> R<()> {
    let Some(bytes) = value else {
        data.remove(field);
        return Ok(());
    };
    let next = read(bytes)?;
    if directory && field.1 == "m/parent" && !move_ok(data, &field.0, next.as_str().ok_or(INVALID)?)
    {
        data.entry(field.clone())
            .or_insert_with(|| Value::String(String::new()));
    } else if !data
        .get(field)
        .is_some_and(|prior| keep_newer(field, prior, &next))
    {
        data.insert(field.clone(), next);
    }
    Ok(())
}

// A native listing can advance version or lastModified. A concurrent
// edit can use up that exact number. Remember only counts and the highest
// supplied version, so a late rename can be installed over any earlier tip.
#[derive(Default)]
struct ListingVersions<'a> {
    listings: u64,
    clocks: u64,
    highest: u64,
    different_listings: bool,
    last_clock: Option<&'a Updates>,
}

impl<'a> ListingVersions<'a> {
    fn observe(&mut self, state: &mut Cells, change: &'a Updates, initial_matches: bool) -> R<()> {
        let field = (String::new(), "version".into());
        let supplied = if let Some(raw) = &change.original {
            // The joined value may already contain increments from other
            // initial reports. Count the incoming clock only once.
            read(raw)?["version"].as_u64()
        } else if let Some(Some(bytes)) = change.writes.get(&field) {
            read(bytes)?.as_u64()
        } else {
            None
        };
        self.highest = self.highest.max(supplied.unwrap_or(0));
        let listing = change.changes_listing();
        // A move can conflict with a clock-only open in either order.
        // Two opens by themselves cannot change the name or parent.
        let competing = if listing { self.clocks } else { self.listings };
        let prior = change.observed_inputs.unwrap_or(0);
        self.different_listings |= listing && self.listings > 0 && !initial_matches;
        // Only coalesce adjacent observations. An intervening clock
        // can have been installed already by a different tablet.
        let repeated =
            (initial_matches && !self.different_listings) || self.last_clock == Some(change);
        if competing > prior && !repeated {
            if let Some(v) = state.get_mut(&field) {
                // An incoming high version can absorb earlier increments.
                // Use its original value as a floor, so n concurrent updates
                // require linear rather than triangular version growth.
                let floor = self
                    .highest
                    .checked_add(competing - prior)
                    .ok_or(UNREADABLE)?;
                *v = v
                    .as_u64()
                    .and_then(|n| n.checked_add(1))
                    .map(|n| n.max(floor))
                    .filter(|&n| n < u64::MAX)
                    .ok_or(UNREADABLE)?
                    .into();
            }
        }
        self.clocks += 1;
        self.last_clock = Some(change);
        if listing {
            self.listings += 1;
        }
        Ok(())
    }
}

pub(super) fn fold<'a>(
    scope: &str,
    key: &str,
    updates: impl Iterator<Item = &'a Updates>,
) -> R<Vec<u8>> {
    let mut state = Cells::new();
    let mut removed_authors = Cells::new();
    let mut versions = ListingVersions::default();
    let mut updates = updates.peekable();
    if updates.peek().is_none_or(|first| first.original.is_none()) {
        return Err(UNREADABLE);
    }
    while let Some(change) = updates.next() {
        if let Some(raw) = &change.original {
            let mut same_listing = false;
            if state.is_empty() {
                if updates.peek().is_none() && key != "content" {
                    return Ok(raw.clone());
                }
                state = cells(scope, key, raw).map_err(|_| UNREADABLE)?;
                if updates.peek().is_none() {
                    return Ok(raw.clone());
                }
            } else {
                let other = cells(scope, key, raw).map_err(|_| UNREADABLE)?;
                if key == "metadata" {
                    same_listing = crate::catalogue::LISTING.iter().all(|&name| {
                        let k = (String::new(), name.into());
                        state.get(&k) == other.get(&k)
                    });
                }
                let (time, page) = reading_fields(key);
                for (field, value) in &other {
                    if matches!(key, "metadata" | "directory") && field.1 == page {
                        let opened = (field.0.clone(), time.to_string());
                        if let (Some(prior), Some(next)) = (state.get(&opened), other.get(&opened))
                        {
                            if keep_newer(&opened, prior, next) {
                                continue;
                            }
                        }
                    }
                    assign(&mut state, field, &Some(json(value)?), key == "directory")?;
                }
            }
            if key == "metadata" {
                versions.observe(&mut state, change, same_listing)?;
            }
            continue;
        }
        // The tablet assigns a real author to newly initialized pages.
        // Their clock values stay the same. Author tie-breaking before
        // recognizing this transition would undo the first open.
        if key == "content"
            && change.writes.keys().any(|(group, _)| group == "@authors")
            && state
                .keys()
                .filter(|(group, _)| group == "@authors")
                .count()
                == 1
        {
            let mut initialized = state.clone();
            for (path, value) in &change.writes {
                if let Some(bytes) = value {
                    initialized.insert(path.clone(), read(bytes)?);
                } else {
                    initialized.remove(path);
                }
            }
            if let (Ok(before), Ok(after)) =
                (object(key, state.clone()), object(key, initialized.clone()))
            {
                if crate::catalogue::initialized_view(&before, &after).is_some() {
                    state = initialized;
                    if updates.peek().is_none() {
                        if let Some(raw) = &change.spelling {
                            if cells(scope, key, raw)? == state {
                                return Ok(raw.clone());
                            }
                        }
                        return Ok(after);
                    }
                    continue;
                }
            }
        }
        // Untie old edges first when a single valid transaction both
        // detaches an ancestor and moves one of its prior ancestors below it.
        let mut moves = Vec::new();
        let (time, page) = reading_fields(key);
        for (path, v) in &change.writes {
            if matches!(key, "metadata" | "directory") && path.1 == page {
                let opened = (path.0.clone(), time.into());
                if let (Some(prior), Some(Some(bytes))) =
                    (state.get(&opened), change.writes.get(&opened))
                {
                    if keep_newer(&opened, prior, &read(bytes)?) {
                        continue;
                    }
                }
            }
            if key == "directory" && path.1 == "m/parent" && v.is_some() {
                moves.push((path, v));
            } else if key == "content" && path.0 == "@authors" && v.is_none() {
                if let Some(author) = state.remove(path) {
                    removed_authors.insert(path.clone(), author);
                }
            } else {
                assign(&mut state, path, v, key == "directory")?;
            }
        }
        if change.observed_inputs.is_some() {
            versions.observe(&mut state, change, false)?;
        }
        while !moves.is_empty() {
            let len = moves.len();
            let mut retry = Vec::new();
            for (path, v) in moves {
                let parent = read(v.as_deref().ok_or(INVALID)?)?;
                if move_ok(&state, &path.0, parent.as_str().ok_or(INVALID)?) {
                    assign(&mut state, path, v, true)?;
                } else {
                    retry.push((path, v))
                }
            }
            if retry.len() == len {
                // A real cycle across concurrent moves. Keep the previous
                // valid parent of each impossible edge, in stable UUID order.
                for (path, v) in retry {
                    assign(&mut state, path, v, true)?;
                }
                break;
            }
            moves = retry
        }
        if updates.peek().is_none() {
            if let Some(raw) = &change.spelling {
                if cells(scope, key, raw)? == state {
                    return Ok(raw.clone());
                }
            }
        }
    }
    if key == "directory" {
        directory(scope, state)
    } else {
        // Restoring an older catalogue can drop a slot while a more recent
        // native register still wins. Keep only the definitions it needs.
        if !removed_authors.is_empty() {
            let mut needed = Cells::new();
            for ((group, _), value) in &mut state {
                if group.is_empty() || group == "@authors" {
                    continue;
                }
                registers(value, &mut |stamp| {
                    if let Some((author, _)) =
                        stamp.strip_prefix('@').and_then(|s| s.split_once(':'))
                    {
                        if let Some((key, info)) =
                            removed_authors.remove_entry(&("@authors".into(), author.into()))
                        {
                            needed.insert(key, info);
                        }
                    }
                    Ok(None)
                })?;
            }
            for (key, info) in needed {
                state.entry(key).or_insert(info);
            }
        }
        object(key, state)
    }
}

impl Updates {
    fn changes_listing(&self) -> bool {
        self.original.is_some()
            || self
                .writes
                .keys()
                .any(|(g, k)| g.is_empty() && crate::catalogue::LISTING.contains(&k.as_str()))
    }

    pub(super) fn bind_listing(&mut self, log: &Log, observed: &[Have], archived: bool) {
        if self.observed_inputs.is_none() {
            return;
        }
        let listing = self.changes_listing();
        let count = log
            .paths
            .get("metadata")
            .into_iter()
            .flat_map(|path| path.values().rev())
            .filter(|row| (archived || !row.archive) && row.visible(Some(observed)))
            // Match the lifetime boundary used by delta::fold.
            .take_while(|row| !matches!(row.data, Change::Remove | Change::File(_)))
            .filter(|row| matches!(&row.data,Change::Fields(c) if c.original.is_some() || c.observed_inputs.is_some() && (listing || c.changes_listing())))
            .count();
        self.observed_inputs = Some(count as u64);
    }
}

#[cfg(any(target_arch = "wasm32", all(unix, feature = "relay")))]
impl Located {
    // A concurrent open can see an older name without assigning it. Check
    // the signed fields, not the whole file rendered at that revision.
    pub(super) fn writes_listing(&self, name: bool, parent: bool, pinned: bool) -> bool {
        match &self.data {
            Change::Fields(change) if change.original.is_none() => {
                change.writes.keys().any(|(_, field)| match field.as_str() {
                    "type" | "deleted" => true,
                    "visibleName" => name,
                    "parent" => parent,
                    "pinned" => pinned,
                    _ => false,
                })
            }
            _ => true,
        }
    }
}

impl Log {
    /// Return the live metadata pin and whether a listing field was written
    /// since the last check. Two renames can cancel between polls. Inspect
    /// their assignments without materializing each historical file.
    #[cfg(all(unix, feature = "relay"))]
    pub fn directory_update(&self, from: &str) -> R<Option<(&str, bool)>> {
        let prior = self.selection(from)?;
        let mut listing = None;
        let mut reading = None;
        for row in self
            .paths
            .get("metadata")
            .into_iter()
            .flat_map(|p| p.values())
        {
            if !row.visible(None) || row.visible(Some(&prior)) {
                continue;
            }
            if row.writes_listing(true, true, true) {
                listing = listing.max(row.publications.last());
            } else if matches!(&row.data, Change::Fields(change)
                if change.writes.keys().any(|(_, field)| field == "lastOpened"))
            {
                reading = reading.max(row.publications.last());
            }
        }
        let Some(latest) = listing.or(reading) else {
            return Ok(None);
        };
        let receipt = self.timeline.get(latest).ok_or(MISSING)?;
        Ok(Some((&receipt.id, listing.is_some())))
    }

    // A notebook can have thousands of pages. Cache the stable identity
    // list across turns. Pinned historical views always use their own list.
    fn order_for(&self, have: Option<&[Have]>) -> R<Option<std::sync::Arc<[String]>>> {
        if have.is_none() {
            if let Some(order) = self.page_order.get() {
                return Ok(Some(order.clone()));
            }
        }
        let delta::Cached::File(delta::File::Inline(content)) = self.view("content", have)? else {
            return Ok(None);
        };
        let Some(order) = read(&content).ok().and_then(|v| {
            crate::catalogue::document_order(&v).or_else(|| retired_all(&v).then(Vec::new))
        }) else {
            return Ok(None);
        };
        let order = std::sync::Arc::<[String]>::from(order);
        if have.is_none() {
            let _ = self.page_order.set(order.clone());
        }
        Ok(Some(order))
    }
    pub(super) fn reading_page(&self, batch: &Batch, observed: &[Have]) -> Option<String> {
        let (before, after) = batch.entries.get("metadata")?;
        let next = read(after.as_ref()?).ok()?;
        let slot = usize::try_from(next["lastOpenedPage"].as_u64()?).ok()?;
        if !batch.force.contains("metadata")
            && before.as_ref().and_then(|b| read(b).ok()).is_some_and(|v| {
                v["lastOpenedPage"] == next["lastOpenedPage"]
                    && v["lastOpened"] == next["lastOpened"]
            })
        {
            return None;
        }
        if let Some((_, value)) = batch.entries.get("content") {
            let content = read(value.as_ref()?).ok()?;
            return crate::catalogue::document_order(&content)?
                .get(slot)
                .cloned();
        }
        if let Some(bytes) = &batch.reading_basis {
            return crate::catalogue::document_order(&read(bytes).ok()?)?
                .get(slot)
                .cloned();
        }
        let selection = if batch.named_draft.is_some() {
            Some(observed.to_vec())
        } else if observed == self.index.have {
            None
        } else {
            Some(missing(observed, &self.archived).ok()?)
        };
        self.order_for(selection.as_deref())
            .ok()??
            .get(slot)
            .cloned()
    }
}

// The position is signed with the original save. Resolve its slot after
// integrating page moves even if the original writer belongs to a fork.
pub(super) fn metadata<'a>(
    log: &Log,
    have: Option<&[Have]>,
    bytes: Vec<u8>,
    rows: impl DoubleEndedIterator<Item = &'a Updates>,
) -> R<Vec<u8>> {
    let mut result = read(&bytes)?;
    if result["lastOpenedPage"].as_u64().is_none() {
        return Ok(bytes);
    }
    for change in rows.rev() {
        let time = if let Some(original) = &change.original {
            read(original)?["lastOpened"].clone()
        } else if change
            .writes
            .contains_key(&(String::new(), "lastOpenedPage".into()))
        {
            change
                .writes
                .get(&(String::new(), "lastOpened".into()))
                .and_then(Option::as_deref)
                .map(read)
                .transpose()?
                .unwrap_or(Value::Null)
        } else {
            continue;
        };
        if time != result["lastOpened"] {
            continue;
        }
        let Some(page) = &change.reading else { break };
        let Some(order) = log.order_for(have)? else {
            break;
        };
        let slot = order
            .iter()
            .position(|id| id == page)
            .map_or(-1, |n| n as i64);
        if result["lastOpenedPage"] != slot {
            result["lastOpenedPage"] = slot.into();
            return json(&result);
        }
        break;
    }
    Ok(bytes)
}

fn directory(scope: &str, data: Cells) -> R<Vec<u8>> {
    let mut entries = BTreeMap::new();
    for ((id, k), v) in data {
        let row = entries
            .entry(id.clone())
            .or_insert_with(|| serde_json::json!({"document":id,"metadata":{}}));
        if let Some(name) = k.strip_prefix("m/") {
            row["metadata"][name] = v;
        } else if let Some(d) = k.strip_prefix("t/") {
            if v != true {
                return Err(INVALID);
            }
            if row["trashed_by"].is_null() {
                row["trashed_by"] = Value::Array(vec![])
            }
            row["trashed_by"]
                .as_array_mut()
                .ok_or(INVALID)?
                .push(d.into());
        } else {
            row[&k] = v;
        }
    }
    for row in entries.values_mut() {
        row["metadata"] = serde_json::to_string(&row["metadata"])
            .map_err(|_| INVALID)?
            .into();
    }
    let bytes = json(&Value::Array(entries.into_values().collect()))?;
    crate::directory::decode(&bytes, scope).map_err(|_| UNREADABLE)?;
    Ok(bytes)
}

// Only records sharing the same native position can constrain one another.
// Prefer the least UUID when two runs are concurrent. If offline reorders
// contradict, start the cycle at its least remaining UUID on every peer.
fn order_tie(rows: &mut [Value], ties: &BTreeMap<String, Value>) -> R<()> {
    if rows.len() < 2 {
        return Ok(());
    }
    let mut degrees = BTreeMap::new();
    for row in rows.iter() {
        degrees.insert(row["id"].as_str().ok_or(INVALID)?, 0usize);
    }
    let mut out = BTreeMap::<_, BTreeSet<_>>::new();
    for row in rows.iter() {
        let id = row["id"].as_str().ok_or(INVALID)?;
        let Some(pair) = ties.get(id) else { continue };
        let Some([prev, next]) = pair.as_array().map(Vec::as_slice) else {
            return Err(INVALID);
        };
        for (from, to) in [(prev.as_str(), Some(id)), (Some(id), next.as_str())] {
            if let (Some(a), Some(b)) = (from, to) {
                if degrees.contains_key(a)
                    && degrees.contains_key(b)
                    && out.entry(a).or_default().insert(b)
                {
                    *degrees.get_mut(b).ok_or(INVALID)? += 1;
                }
            }
        }
    }
    let mut ready: BTreeSet<_> = degrees
        .iter()
        .filter_map(|(&id, &n)| (n == 0).then_some(id))
        .collect();
    let mut order = BTreeMap::new();
    while let Some((&first, _)) = degrees.first_key_value() {
        let id = ready.pop_first().unwrap_or(first);
        degrees.remove(id);
        order.insert(id.to_owned(), order.len());
        if let Some(neighbors) = out.get(id) {
            for &next in neighbors {
                if let Some(n) = degrees.get_mut(next) {
                    *n -= 1;
                    if *n == 0 {
                        ready.insert(next);
                    }
                }
            }
        }
    }
    rows.sort_by_key(|r| order[r["id"].as_str().unwrap()]);
    Ok(())
}

fn retired_all(doc: &Value) -> bool {
    doc["cPages"]["pages"].as_array().is_some_and(|pages| {
        !pages.is_empty()
            && pages
                .iter()
                .all(|p| crate::catalogue::deleted(p) == Some(true))
    })
}

fn object(key: &str, data: Cells) -> R<Vec<u8>> {
    let mut result = Value::Object(Map::new());
    let mut rows = BTreeMap::new();
    let mut registry = BTreeMap::new();
    let mut authors = vec![];
    let mut taken = BTreeSet::new();
    let mut next = 1;
    let mut catalogue = Map::new();
    let mut ties = BTreeMap::new();
    for ((group, name), v) in &data {
        if group != "@authors" {
            continue;
        }
        let suggested = v["second"]
            .as_u64()
            .filter(|s| (1..=65535).contains(s))
            .ok_or(UNREADABLE)?;
        let slot = if taken.insert(suggested) {
            suggested
        } else {
            while taken.contains(&next) {
                next += 1
            }
            if next > 65535 {
                return Err(UNREADABLE);
            }
            taken.insert(next);
            next
        };
        let mut author = v.clone();
        author["second"] = slot.into();
        authors.push(author);
        registry.insert(name.clone(), slot);
    }
    for ((group, name), mut v) in data {
        if group.is_empty() {
            result[&name] = v;
            continue;
        }
        if group == "@authors" {
            continue;
        }
        if group == "@tie" {
            ties.insert(name, v);
            continue;
        }
        registers(&mut v, &mut |stamp| {
            let Some(mark) = stamp.strip_prefix('@') else {
                return Ok(None);
            };
            if mark.starts_with('@') {
                return Ok(Some(mark.to_owned()));
            }
            let (author, clock) = mark.split_once(':').ok_or(UNREADABLE)?;
            Ok(Some(format!(
                "{}:{clock}",
                registry.get(author).ok_or(UNREADABLE)?
            )))
        })?;
        if group == "@catalogue" {
            catalogue.insert(name, v);
        } else {
            let page = rows
                .entry(group)
                .or_insert_with(|| Value::Object(Map::new()));
            page[&name] = v;
        }
    }
    if key == "content"
        && (!rows.is_empty()
            || !catalogue.is_empty()
            || !authors.is_empty()
            || result["cPages"] == serde_json::json!({}))
    {
        let mut pages = rows.into_values().collect::<Vec<_>>();
        pages.sort_by(|a, b| crate::catalogue::position(a).cmp(&crate::catalogue::position(b)));
        for tied in pages
            .chunk_by_mut(|a, b| crate::catalogue::position(a) == crate::catalogue::position(b))
        {
            order_tie(tied, &ties)?;
        }
        authors.sort_by_key(|a| a["second"].as_u64());
        catalogue.insert("pages".into(), pages.into());
        if catalogue.remove("uuids").is_none() || !authors.is_empty() {
            catalogue.insert("uuids".into(), authors.into());
        }
        result["cPages"] = catalogue.into();
    }
    if key == "content" {
        if let Some(live) = crate::catalogue::document_order(&result) {
            if result.get("pageCount").is_some()
                && result.get("formatVersion") == Some(&Value::from(2))
            {
                result["pageCount"] = live.len().into();
            }
            for name in POSITIONS {
                if let Some(id) = result[name]
                    .as_str()
                    .and_then(|s| s.strip_prefix('@'))
                    .filter(|s| crate::catalogue::uuid(s))
                {
                    let fallback = if name == "lastOpenedPage" { -1 } else { 0 };
                    result[name] = live
                        .iter()
                        .position(|p| p == id)
                        .map_or(fallback, |n| n as i64)
                        .into();
                }
            }
            if result["cPages"]["lastOpened"]["value"]
                .as_str()
                .is_some_and(|id| !live.iter().any(|p| p == id))
            {
                result["cPages"]["lastOpened"]["value"] = "".into();
            }
        } else if retired_all(&result) {
            // A provisional review can encounter two independent removals
            // that retire every sheet. Keep the tombstones available so
            // the reviewer can choose a live page. A normal open rejects it.
            result["pageCount"] = 0.into();
            if result["cPages"]["lastOpened"]["value"].is_string() {
                result["cPages"]["lastOpened"]["value"] = "".into();
            }
            for name in POSITIONS {
                if result[name].as_str().is_some_and(|v| v.starts_with('@')) {
                    result[name] = (-1).into();
                }
            }
        } else if (result["formatVersion"] == 2 && result["cPages"]["pages"].is_array())
            || POSITIONS
                .iter()
                .any(|&name| result[name].as_str().is_some_and(|v| v.starts_with('@')))
        {
            return Err(UNREADABLE);
        }
    }
    json(&result)
}
