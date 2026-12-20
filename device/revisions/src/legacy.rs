//! This read-only decoder handles v1/v2 archives exactly once. The
//! published, inherited, restored and physically split files of an old
//! revision were implicit in the ciphertext. Preserve those rules until
//! the original plaintext for each logical change has been authenticated.
use crate::{identifier, ink, Kind, Vault, INVALID, NONCE, TAG};
use indexmap::IndexMap;
use lz4_flex::block;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
#[cfg(unix)]
pub(crate) mod disk;
mod restore;
#[cfg(test)]
pub(crate) use restore::check_archived_position;
mod source;
#[cfg(test)]
mod tests;
#[cfg(test)]
pub(crate) use tests::{assert_covered_glyph, assert_no_archived_erase};
pub(crate) const OVERLAP: &str = "Overlapping edits";
pub(crate) const RETIRED: &str = "Concurrent page retirement";
pub(crate) const RESTORED: &str = "Draft predates a page restore";
const ROOT: &str = "new";
const STALE: &str = "Revision does not follow this history";
const LIMIT: usize = 32 * 1024 * 1024;
const MAX_PLAIN: usize = LIMIT - 1 - NONCE - TAG;
#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
struct Fingerprint {
    digest: [u8; 32],
    len: u32,
}

impl Fingerprint {
    fn verified_prefix(self, bytes: &[u8]) -> Option<&[u8]> {
        let old = bytes.get(..self.len as usize)?;
        (hash(Some(old)) == Some(self)).then_some(old)
    }
}

#[derive(Default, Deserialize)]
struct Patch {
    before: Option<Fingerprint>,
    after: Option<Fingerprint>,
    prefix: u32,
    suffix: u32,
    #[serde(with = "serde_bytes")]
    insert: Vec<u8>,
}

fn hash(bytes: Option<&[u8]>) -> Option<Fingerprint> {
    bytes.map(|b| Fingerprint {
        digest: Sha256::digest(b).into(),
        len: b.len() as u32,
    })
}

// The high bit is invalid in a v1 suffix (files are at most 32 MiB).
const MIDDLE: u32 = 1 << 31;

#[derive(Default, Deserialize)]
struct CopyRun {
    start: u32,
    len: u32,
    split: u32,
}

impl Patch {
    // A restore can point at a verified version without repeating its bytes.
    fn reference(&self, action: Action) -> bool {
        action == Action::Restore && self.prefix == 0 && self.suffix == 0 && self.insert.is_empty()
    }

    // The copy and both literals are relative to the trimmed region.
    fn runs(&self) -> Option<(CopyRun, &[u8])> {
        let (run, literals) = if self.suffix & MIDDLE != 0 {
            let (run, data) = postcard::take_from_bytes::<CopyRun>(&self.insert).ok()?;
            if run.len < 4096 || run.split as usize > data.len() {
                return None;
            }
            (run, data)
        } else {
            (CopyRun::default(), self.insert.as_slice())
        };
        let outer = u64::from(self.prefix) + u64::from(self.suffix & !MIDDLE);
        let retained = outer + u64::from(run.len);
        let size = retained + literals.len() as u64;
        (retained + u64::from(run.start) <= self.before.map_or(0, |f| u64::from(f.len))
            && size <= LIMIT as u64
            && size == self.after.map_or(0, |f| u64::from(f.len)))
        .then_some((run, literals))
    }

    // The output of a replacement is checked again on materialization.
    fn valid(&self, action: Action, retained_overlay: bool) -> bool {
        if self.before == self.after {
            return (action == Action::Merge || retained_overlay)
                && self.before.is_some_and(|v| v.len == self.prefix)
                && self.insert.is_empty()
                && self.suffix == 0;
        }
        if self.reference(action) {
            return true;
        }
        self.runs().is_some()
            && (self.prefix != 0
                || self.suffix != 0
                || self.after.is_none()
                || self.after == hash(Some(&self.insert)))
    }

    fn apply(&self, prior: Option<Vec<u8>>) -> Result<Option<Vec<u8>>, &'static str> {
        if hash(prior.as_deref()) != self.before {
            return Err(STALE);
        }
        if self.after.is_none() {
            return Ok(None);
        }
        let mut data = prior.unwrap_or_default();
        let (run, literals) = self.runs().ok_or(INVALID)?;
        let start = self.prefix as usize;
        let end = data.len() - (self.suffix & !MIDDLE) as usize;
        let middle = start + run.start as usize;
        let (left, right) = literals.split_at(run.split as usize);
        if run.len == 0 {
            data.splice(start..end, right.iter().copied());
        } else {
            // Build the result once. Applying two splices in place could
            // grow the buffer past the file limit before the second splice.
            data = [
                &data[..start],
                left,
                &data[middle..middle + run.len as usize],
                right,
                &data[end..],
            ]
            .concat();
        }
        if hash(Some(&data)) != self.after {
            return Err(INVALID);
        }
        Ok(Some(data))
    }
}

// On disk a change set was only the sorted list of patches. Transient
// information used when proposing edits was never part of the packet.
#[derive(Default, Deserialize)]
#[serde(transparent)]
struct Changes(Vec<(String, Patch)>);

impl Changes {
    fn apply(&self, key: &str, before: Option<Vec<u8>>) -> Result<Option<Vec<u8>>, &'static str> {
        let i = self.index(key).map_err(|_| INVALID)?;
        self.0[i].1.apply(before)
    }

    fn index(&self, key: &str) -> Result<usize, usize> {
        self.0.binary_search_by(|(k, _)| k.as_str().cmp(key))
    }

    fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}
// Postcard encoded the index. Keep every historical action in this order.
#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
enum Action {
    Edit,
    Fork,
    Merge,
    Restore,
    Adopt,
    // A device writer opts in to automatic integration. Ordinary forks
    // remain independent until their owner explicitly merges them.
    Replica,
    // Internal storage for a large edit. Only its closing Edit is a revision.
    Part,
    // Advances the live key after checking all old branch tips.
    Rotate,
    // The file replaced by cloud sync may be newer than the page its
    // author edited. Missing ink on this writer is never proof of Undo.
    Mirror,
    // An existing editor copy first joined with independent ink. Only
    // the first adoption establishes the editor's common starting page.
    Import,
    // A named draft is closed, but its branch remains in the authenticated frontier.
    Retire,
}

impl Action {
    fn replica(self) -> bool {
        matches!(self, Self::Replica | Self::Mirror | Self::Import)
    }

    fn fork(self) -> bool {
        self == Self::Fork || self.replica()
    }
}

#[derive(Deserialize)]
struct Header {
    branch: String,
    parent: String,
    action: Action,
    source: String,
}

#[derive(Deserialize)]
struct Packet {
    header: Header,
    changes: Changes,
}

impl Header {
    // Fork labels are encrypted with the header and never routed as revision IDs.
    fn dependency(&self) -> &str {
        if self.action == Action::Fork {
            ""
        } else {
            &self.source
        }
    }
}
struct File {
    value: Option<Fingerprint>,
    from_source: bool,
    appended: bool,
}
type Files = BTreeMap<String, File>;
type Incoming = Option<(Header, Files)>;

struct Entry {
    parent: Option<usize>,
    header: Header,
    files: Files,
}

// The first component groups a page with its images and overlay.
// Top-level files belong to the notebook catalogue.
fn page(key: &str) -> &str {
    key.split_once('/').map_or("", |(id, _)| id)
}

fn native_ink(key: &str) -> bool {
    key.strip_suffix("/ink").is_some_and(crate::catalogue::uuid)
}

fn photo(key: &str) -> bool {
    key.split_once('/').is_some_and(|(page, name)| {
        crate::catalogue::uuid(page) && crate::catalogue::valid_asset_filename(name)
    })
}

struct Branch {
    name: Option<String>,
    kind: Action,
    tip: String,
}

// The index keeps the original ancestry, including physical parts.
// The importer owns the corresponding sealed packets.
pub struct History {
    vault: Vault,
    rotations: usize,
    entries: IndexMap<String, Entry>,
    heads: BTreeMap<String, Branch>,
    parts: BTreeMap<String, String>,
    live: String,
}

impl History {
    fn retirement(&self, branch: &str) -> Option<&String> {
        self.tip(branch)
            .filter(|id| self.entries[*id].header.action == Action::Retire)
    }

    fn current_key(&self) -> bool {
        self.rotations + 1 == self.vault.keys.len()
    }

    fn frontier_digest(&self) -> [u8; 32] {
        let mut tips: Vec<_> = self.heads.values().map(|b| &b.tip).collect();
        tips.sort_unstable();
        let mut hash = Sha256::new()
            .chain_update(b"weft/frontier/1")
            .chain_update(self.vault.scope);
        for id in tips {
            hash.update(id.as_bytes());
        }
        hash.finalize().into()
    }

    fn incoming(
        &self,
        id: &str,
        sealed: &[u8],
        route: Option<(&str, &str)>,
    ) -> Result<Incoming, &'static str> {
        let packet = decode(&self.vault, id, sealed)?;
        if route.is_some_and(|(b, p)| packet.header.branch != b || packet.header.parent != p) {
            return Err(INVALID);
        }
        if self.contains(id) {
            return Ok(None);
        }
        let generation = self.vault.generation(sealed)?;
        if packet.header.action == Action::Rotate {
            if generation != self.rotations + 1
                || !self.parts.is_empty()
                || self.vault.keys[generation].cut != self.frontier_digest()
            {
                return Err(STALE);
            }
        } else if generation != self.rotations {
            return Err(STALE);
        }
        let files = self.validate(&packet)?;
        Ok(Some((packet.header, files)))
    }

    fn install(&mut self, id: &str, header: Header, files: Files) {
        if header.action == Action::Rotate {
            self.rotations += 1;
        }
        if self.entries.is_empty() {
            self.live.clone_from(&header.branch);
        }
        // The visible revision skips its storage parts and links back
        // to the previous edit. The closing header retains its physical source.
        let mut parent = self.entries.get_index_of(&header.parent);
        if header.action == Action::Part {
            self.parts.insert(header.branch.clone(), id.into());
        } else {
            if self.parts.remove(&header.branch).is_some() {
                parent = self
                    .tip(&header.branch)
                    .and_then(|id| self.entries.get_index_of(id));
            }
            self.heads
                .entry(header.branch.clone())
                .and_modify(|b| id.clone_into(&mut b.tip))
                .or_insert_with(|| Branch {
                    name: (header.action == Action::Fork && !header.source.is_empty())
                        .then(|| header.source.clone()),
                    kind: header.action,
                    tip: id.into(),
                });
        }
        let entry = Entry {
            parent,
            header,
            files,
        };
        self.entries.insert(id.into(), entry);
    }

    fn path(&self, id: &str) -> impl Iterator<Item = (&str, &Entry)> {
        let mut slot = self.entries.get_index_of(id);
        std::iter::from_fn(move || {
            let (id, entry) = self.entries.get_index(slot?)?;
            slot = entry.parent;
            Some((id.as_str(), entry))
        })
    }

    fn file_saves_since<'a>(
        &'a self,
        tip: &str,
        stop: &'a str,
        key: &'a str,
    ) -> impl Iterator<Item = &'a str> {
        self.path(tip)
            .take_while(move |(id, _)| *id != stop)
            .filter_map(move |(id, entry)| entry.files.contains_key(key).then_some(id))
    }

    fn latest_since(&self, tip: &str, stop: &str) -> BTreeMap<&str, &File> {
        let mut files = BTreeMap::new();
        for (_, entry) in self.path(tip).take_while(|(id, _)| *id != stop) {
            for (key, file) in &entry.files {
                files.entry(key.as_str()).or_insert(file);
            }
        }
        files
    }

    fn revision(&self, id: &str) -> Option<&Entry> {
        self.entries
            .get(id)
            .filter(|e| e.header.action != Action::Part)
    }

    fn tip(&self, branch: &str) -> Option<&String> {
        self.heads.get(branch).map(|b| &b.tip)
    }

    fn version(&self, id: &str, key: &str) -> Option<Fingerprint> {
        self.path(id)
            .find_map(|(_, e)| e.files.get(key))
            .and_then(|file| file.value)
    }

    fn base_at(&self, source: &str, head: &str) -> Result<String, &'static str> {
        let draft = &self.revision(source).ok_or(STALE)?.header.branch;
        if draft == &self.live {
            return Err(STALE);
        }
        let (start, live) = self.origin(source)?;
        let merged = self
            .path(head)
            .take_while(|(id, _)| *id != live)
            .map(|(_, e)| &e.header)
            .find(|h| h.action == Action::Merge && &self.entries[&h.source].header.branch == draft);
        if let Some(h) = merged {
            // A delayed receipt for the previous writer state can arrive
            // after the live version that this writer has since installed.
            if start != live && self.path(start).any(|(id, _)| id == h.source) {
                return Ok(start.to_owned());
            }
            // This draft has a single linear history. An older tip was already included.
            return Ok(if self.path(source).any(|(id, _)| id == h.source) {
                h.source.clone()
            } else {
                source.into()
            });
        }
        Ok(start.to_owned())
    }

    fn origin<'a>(&'a self, tip: &'a str) -> Result<(&'a str, &'a str), &'static str> {
        let writer = &self.revision(tip).ok_or(STALE)?.header.branch;
        let mut start = None;
        for (id, entry) in self.path(tip) {
            let h = &entry.header;
            if &h.branch != writer {
                start.get_or_insert(id);
            }
            if h.action == Action::Adopt {
                return Ok((start.unwrap_or(id), &h.source));
            }
            if h.branch == self.live {
                return Ok((start.unwrap_or(id), id));
            }
        }
        Err(STALE)
    }

    fn since_install(&self, tip: &str) -> impl Iterator<Item = (&str, &Entry)> {
        self.path(tip)
            .take_while(|(_, e)| e.header.branch != self.live && e.header.action != Action::Adopt)
    }

    fn adopt(&self, h: &Header) -> Result<Files, &'static str> {
        let (_, live) = self.origin(&h.parent)?;
        let previous = &self.entries[&h.parent];
        if h.source == live
            || !self.path(&h.source).any(|(id, _)| id == live)
            || (!previous.header.action.fork() || !previous.files.is_empty())
                && self.base_at(&h.parent, &h.source)? != h.parent
        {
            return Err(STALE);
        }
        let mut files = Files::new();
        let published = self.path(&h.source).take_while(|(id, _)| *id != live);
        for (_, entry) in self.since_install(&h.parent).chain(published) {
            for key in entry.files.keys() {
                files.entry(key.clone()).or_insert_with(|| File {
                    value: self.version(&h.source, key),
                    from_source: true,
                    appended: false,
                });
            }
        }
        files.retain(|key, file| file.value != self.version(&h.parent, key));
        Ok(files)
    }

    fn compatible_photo(&self, base: &str, parent: &str, source: &str, key: &str) -> bool {
        if !photo(key) {
            return false;
        }
        let live = self.version(parent, key);
        let draft = self.version(source, key);
        match self.version(base, key) {
            None => live.is_none() || draft.is_none() || live == draft,
            original => original == live && original == draft,
        }
    }

    fn observed_ink(&self, parent: &str, fork: &str, key: &str) -> bool {
        self.file_saves_since(parent, fork, key).any(|id| {
            let h = &self.entries[id].header;
            h.action == Action::Merge && self.observed(&h.source)
        })
    }

    fn integrate(&self, parent: &str, source: &str, files: &mut Files) -> Result<(), &'static str> {
        let base = self.merge_base(source)?;
        if base == source {
            return Err(STALE);
        }
        let (start, fork) = self.origin(source)?;
        // Only the changes after the fork belong to this writer. Publish
        // the inherited edits first, even when another peer finishes sync.
        if start != fork
            && !self.on_branch(&self.entries[source].header.branch, start)
            && self.needs_merge(start)?
        {
            return Err(OVERLAP);
        }
        let mut groups = BTreeMap::new();
        let mut replaced = BTreeSet::new();
        for (_, entry) in self.path(source).take_while(|(id, _)| *id != base) {
            for (key, file) in &entry.files {
                groups.entry(page(key)).or_insert_with(BTreeSet::new);
                if !file.appended {
                    replaced.insert(key);
                }
            }
        }
        // An unresolved overlap was reported after all groups were
        // checked. Keep the same precedence for invalid receipts.
        let mut unresolved = false;
        let mut excluded = BTreeSet::new();
        let mut restored = BTreeSet::new();
        for (tip, stop) in [(source, start), (parent, fork)] {
            for (_, entry) in self.path(tip).take_while(|(id, _)| *id != stop) {
                for (key, file) in &entry.files {
                    let Some(keys) = groups.get_mut(page(key)) else {
                        continue;
                    };
                    let first = keys.insert(key);
                    if file.value.is_none()
                        || (first
                            && key != "metadata"
                            && !matches!(key.strip_prefix(page(key)), Some("/ink" | "/overlay"))
                            && !self.compatible_photo(&base, parent, source, key))
                        || entry.header.action == Action::Restore
                    {
                        excluded.insert(page(key));
                    }
                    if entry.header.action == Action::Restore && entry.header.branch == self.live {
                        restored.insert(page(key));
                    }
                }
            }
        }
        // A recorded merge can explicitly resolve any member of a
        // changed page group, including an inherited overlay.
        if files.keys().any(|key| !groups.contains_key(page(key))) {
            return Err(INVALID);
        }
        let mirror = self.observed(source);
        for (group, keys) in groups {
            if group == "archive" {
                return Err("Archived history cannot replace a live page");
            }
            let mut resolved = files.keys().any(|k| page(k) == group);
            // A replica can draw a pen and Undo it offline while stock
            // publishes the intermediate page. Even a zero net change
            // needs to reconcile both ink and its browser objects.
            let undo = self.heads[&self.entries[source].header.branch].kind == Action::Replica
                && keys.iter().any(|key| {
                    if !native_ink(key) || !replaced.contains(key) || !files.contains_key(*key) {
                        return false;
                    }
                    let prior = self.version(&base, key);
                    prior.is_some()
                        && prior == self.version(source, key)
                        && prior != self.version(parent, key)
                        && self.observed_ink(parent, fork, key)
                });
            // A validated rename or move is independent of the page list.
            let layout = group.is_empty()
                && keys
                    .iter()
                    .all(|k| matches!(k.as_str(), "metadata" | "content"));
            let mut catalogue_only = group.is_empty();
            // Keys sort ink before overlay. An overlay resolution is valid
            // only alongside a three-way merge of that same page's ink.
            let mut can_resolve = false;
            let (mut edited, mut drafted, mut different) = (false, false, false);
            for key in keys {
                let prior = self.version(&base, key);
                let local = self.version(parent, key);
                let incoming = self.version(source, key);
                if prior != local || prior != incoming {
                    catalogue_only &= matches!(key.as_str(), "metadata" | "content")
                        && (prior == local || prior == incoming);
                }
                let observed = mirror
                    && native_ink(key)
                    && prior.is_some()
                    && prior != incoming
                    && incoming != local;
                edited |= prior != local || observed;
                let undo = undo && native_ink(key);
                drafted |= prior != incoming || undo;
                different |= local != incoming;
                let diverged = (prior != incoming || undo) && incoming != local;
                if group.is_empty() {
                    can_resolve = false;
                }
                if matches!(key.as_str(), "metadata" | "content") || key.ends_with("/ink") {
                    can_resolve = (key == "content"
                        || layout
                        || !group.is_empty() && !excluded.contains(group))
                        && (prior.is_some() || self.sparse(&base, key))
                        && local.is_some()
                        && incoming.is_some()
                        && (prior != local || observed)
                        && diverged;
                }
                if let Some(result) = files.get_mut(key) {
                    // A byte-identical resolution can reuse the source's
                    // verified checkpoint rather than replaying both paths.
                    if observed && incoming == result.value {
                        result.from_source = true;
                    }
                    continue;
                }
                if !diverged {
                    continue;
                }
                if restored.contains(group) {
                    return Err(RESTORED);
                }
                if prior != local || observed {
                    if !can_resolve {
                        return Err(OVERLAP);
                    }
                    // Receiving a whole prior page again after an adoption
                    // cannot reverse a restore. Record the receipt unchanged.
                    if observed
                        && self
                            .path(parent)
                            .any(|(_, e)| e.files.get(key).is_some_and(|f| f.value == incoming))
                    {
                        resolved = true;
                        continue;
                    }
                    unresolved = true;
                    resolved = true;
                    continue;
                }
                files.insert(
                    key.clone(),
                    File {
                        value: incoming,
                        from_source: true,
                        appended: !replaced.contains(key),
                    },
                );
            }
            if resolved && !drafted {
                return Err(INVALID);
            }
            if drafted
                && different
                && !resolved
                && ((edited && !catalogue_only) || restored.contains(group))
            {
                return Err(OVERLAP);
            }
        }
        if unresolved {
            return Err(OVERLAP);
        }
        Ok(())
    }

    fn published(&self, tip: &str) -> Vec<&str> {
        let mut rows = Vec::new();
        let mut included = BTreeSet::new();
        for (id, entry) in self.path(tip).collect::<Vec<_>>().into_iter().rev() {
            if entry.header.action == Action::Merge {
                let start = rows.len();
                for (save, draft) in self.path(&entry.header.source) {
                    if !self.is_replica(&draft.header.branch) || !included.insert(save) {
                        break;
                    }
                    rows.push(save);
                }
                rows[start..].reverse();
            }
            rows.push(id);
        }
        rows
    }

    fn can_restore(&self, parent: &str, source: &str, pages: &BTreeSet<&str>) -> bool {
        if self.path(parent).any(|(id, _)| id == source) {
            return true;
        }
        // A writer's unrelated files may predate the live state. Only
        // expose a page the writer actually saved as a restore point.
        self.on_branch(&self.live, parent)
            && self.revision(source).is_some_and(|entry| {
                entry.header.action != Action::Adopt
                    && pages.iter().all(|&group| {
                        !group.is_empty() && entry.files.keys().any(|k| page(k) == group)
                    })
            })
            && self.published(parent).contains(&source)
    }

    fn restore_files(&self, parent: &str, source: &str, pages: &BTreeSet<&str>) -> Changes {
        let mut changes = Changes::default();
        // A photo may have been added and removed within a single merge.
        let current = self.latest_since(parent, ROOT);
        let target = self.latest_since(source, ROOT);
        for key in current
            .keys()
            .chain(target.keys())
            .copied()
            .filter(|k| pages.contains(page(k)))
            .collect::<BTreeSet<_>>()
        {
            let before = current.get(key).and_then(|f| f.value);
            let after = target.get(key).and_then(|f| f.value);
            // A source page predates its first annotation file. Restore
            // the editor's blank page, never a deletion of the native file.
            let blank = match (before, after) {
                (Some(_), None) => self.blank_annotation(source, key),
                _ => None,
            };
            let after = after.or_else(|| hash(blank.as_deref()));
            if before != after {
                let patch = Patch {
                    before,
                    after,
                    insert: blank.unwrap_or_default(),
                    ..Patch::default()
                };
                changes.0.push((key.into(), patch));
            }
        }
        changes
    }

    fn validate(&self, packet: &Packet) -> Result<Files, &'static str> {
        let files = self.project(packet)?;
        self.check_sources(&packet.header, &files)?;
        Ok(files)
    }

    fn project(&self, Packet { header: h, changes }: &Packet) -> Result<Files, &'static str> {
        if !identifier(&h.branch, 32) {
            return Err(INVALID);
        }
        let live = h.branch == self.live;
        // A previously accepted merge and retirement can arrive in either order.
        if self.retirement(&h.branch).is_some()
            || matches!(h.action, Action::Restore | Action::Adopt)
                && self.heads.get(&h.branch).is_some_and(|b| b.name.is_some())
        {
            return Err(STALE);
        }
        let pending = self.parts.get(&h.branch);
        let follows = pending.or_else(|| self.tip(&h.branch)) == Some(&h.parent);
        if pending.is_some() && h.action != Action::Part {
            if !follows || h.action != Action::Edit || h.source != h.parent || !changes.is_empty() {
                return Err(STALE);
            }
            let base = self.tip(&h.branch).map_or(ROOT, String::as_str);
            return Ok(self
                .latest_since(&h.parent, base)
                .into_iter()
                .map(|(key, file)| {
                    (
                        key.to_owned(),
                        File {
                            value: file.value,
                            from_source: true,
                            appended: false,
                        },
                    )
                })
                .collect());
        }
        let valid = match h.action {
            Action::Edit | Action::Part => {
                h.source.is_empty()
                    && !changes.0.is_empty()
                    && (follows || (self.entries.is_empty() && h.parent == ROOT))
            }
            Action::Fork | Action::Replica | Action::Mirror | Action::Import => {
                (h.source.is_empty()
                    || h.action == Action::Fork
                        && changes.is_empty()
                        && h.source.trim() == h.source
                        && h.source.len() <= 256
                        && !h.source.chars().any(char::is_control))
                    && !self.heads.contains_key(&h.branch)
                    && (self.on_branch(&self.live, &h.parent)
                        || h.action == Action::Replica
                            && !changes.is_empty()
                            && self.revision(&h.parent).is_some_and(|e| {
                                self.heads[&e.header.branch].kind == Action::Replica
                            }))
            }
            Action::Rotate => {
                live && follows
                    && h.source.is_empty()
                    && (changes.is_empty()
                        || changes.0.len() == 1
                            && changes.0[0].0 == "directory"
                            && changes.0[0].1.before.is_some()
                            && changes.0[0].1.after.is_some())
            }
            Action::Retire => {
                follows
                    && h.source.is_empty()
                    && changes.is_empty()
                    && self.heads.get(&h.branch).is_some_and(|b| b.name.is_some())
            }
            Action::Merge => live && follows,
            Action::Adopt => {
                !live && follows && changes.is_empty() && self.on_branch(&self.live, &h.source)
            }
            Action::Restore => follows && !changes.0.is_empty(),
        };
        if !valid {
            return Err(STALE);
        }
        if h.action == Action::Adopt {
            return self.adopt(h);
        }
        if !changes.0.is_sorted_by(|a, b| a.0 < b.0) {
            return Err(INVALID);
        }
        if h.action == Action::Restore {
            let pages: BTreeSet<_> = changes.0.iter().map(|(k, _)| page(k)).collect();
            let expected = self.restore_files(&h.parent, &h.source, &pages);
            if !self.can_restore(&h.parent, &h.source, &pages)
                || expected.0.len() != changes.0.len()
                || expected
                    .0
                    .iter()
                    .zip(&changes.0)
                    .any(|((key, target), (name, patch))| {
                        key != name
                            || target.after != patch.after
                            || !target.insert.is_empty() && patch.reference(h.action)
                    })
            {
                return Err(STALE);
            }
        }
        let mut files = Files::new();
        for (key, patch) in &changes.0 {
            // The recovery key and the tablet profile name the same notebook
            // for the lifetime of this journal, including on private branches.
            if key.is_empty()
                || (page(key) == "archive"
                    && h.action != Action::Fork
                    && !(h.action == Action::Edit
                        && self
                            .entries
                            .get(&h.parent)
                            .is_some_and(|e| e.files.contains_key("archive/point"))))
                || (key == "document" && h.parent != ROOT)
                || !patch.valid(
                    h.action,
                    key.ends_with("/overlay")
                        && (h.action == Action::Part
                            || matches!(h.action, Action::Edit | Action::Replica)
                                && changes.index(&format!("{}/ink", page(key))).is_ok()),
                )
                || self.version(&h.parent, key) != patch.before
            {
                return Err(STALE);
            }
            files.insert(
                key.clone(),
                File {
                    value: patch.after,
                    from_source: patch.reference(h.action),
                    appended: patch.before.is_some_and(|v| v.len == patch.prefix),
                },
            );
        }
        if h.action == Action::Merge {
            self.integrate(&h.parent, &h.source, &mut files)?;
        }
        Ok(files)
    }

    fn new(vault: Vault) -> Self {
        Self {
            vault,
            rotations: 0,
            entries: IndexMap::new(),
            heads: BTreeMap::new(),
            parts: BTreeMap::new(),
            live: String::new(),
        }
    }

    fn contains(&self, id: &str) -> bool {
        self.entries.contains_key(id)
    }

    fn on_branch(&self, branch: &str, id: &str) -> bool {
        self.revision(id).is_some_and(|e| e.header.branch == branch)
    }

    fn merge_base(&self, source: &str) -> Result<String, &'static str> {
        self.base_at(source, self.tip(&self.live).ok_or(STALE)?)
    }

    fn needs_merge(&self, source: &str) -> Result<bool, &'static str> {
        let tip = self.entries.get(source).ok_or(STALE)?;
        Ok(self.retirement(&tip.header.branch).is_none()
            && !(tip.header.action.fork() && tip.files.is_empty())
            && self.merge_base(source)? != source)
    }

    fn observed(&self, source: &str) -> bool {
        self.entries
            .get(source)
            .and_then(|e| self.heads.get(&e.header.branch))
            .is_some_and(|b| match b.kind {
                Action::Mirror => true,
                Action::Import => self.origin(source).is_ok_and(|(start, live)| start == live),
                _ => false,
            })
    }

    fn is_replica(&self, branch: &str) -> bool {
        self.heads.get(branch).is_some_and(|b| b.kind.replica())
    }

    fn ever_saved(&self, tip: &str, key: &str) -> bool {
        self.file_saves_since(tip, ROOT, key).next().is_some()
    }

    fn apply(
        &self,
        id: &str,
        sealed: &[u8],
        key: &str,
        before: Option<Vec<u8>>,
    ) -> Result<Option<Vec<u8>>, &'static str> {
        if !self.current_key() || !self.entries.contains_key(id) {
            return Err(STALE);
        }
        decode(&self.vault, id, sealed)?.changes.apply(key, before)
    }

    fn sparse(&self, tip: &str, key: &str) -> bool {
        native_ink(key)
            && self.version(tip, "content").is_some()
            && (self.version(tip, "pdf").is_some_and(|v| v.len > 0)
                || self.version(tip, "pdf.parts").is_some_and(|v| v.len > 0)
                || self.version(tip, "epub").is_some()
                || self.version(tip, "epub.parts").is_some_and(|v| v.len > 0))
            && !self.ever_saved(tip, key)
    }

    fn blank_annotation(&self, tip: &str, key: &str) -> Option<Vec<u8>> {
        self.sparse(tip, key).then_some(())?;
        ink::empty_page(page(key))
    }
}

fn decode(vault: &Vault, id: &str, sealed: &[u8]) -> Result<Packet, &'static str> {
    if sealed.len() > LIMIT {
        return Err(INVALID);
    }
    let mut plain = vault.open(Kind::Revision, id, sealed)?;
    if let Some(packed) = plain.strip_prefix(&[0]) {
        let (size, data) = block::uncompressed_size(packed).map_err(|_| INVALID)?;
        if size > MAX_PLAIN {
            return Err(INVALID);
        }
        plain = block::decompress(data, size).map_err(|_| INVALID)?;
        if plain.len() != size {
            return Err(INVALID);
        }
    }
    let (packet, rest) = postcard::take_from_bytes(&plain).map_err(|_| INVALID)?;
    if !rest.is_empty() {
        return Err(INVALID);
    }
    Ok(packet)
}

// No v1/v2 writer is linked into the release. Conversion takes place with
// the unlocked key on the user's device. Neither the old bytes nor a
// recipient's delivery order determine the new encryption nonce.
use crate::log::{self, Batch, Have, Log, Objects, Package, Save};
use hmac::{Hmac, Mac};

type Result3<T> = Result<T, &'static str>;

fn derive(vault: &Vault, purpose: &str, id: &[u8]) -> [u8; 32] {
    let mut mac = Hmac::<Sha256>::new_from_slice(&vault.keys[0].check).expect("fixed length");
    mac.update(b"weft/import/3");
    mac.update(purpose.as_bytes());
    mac.update(id);
    mac.finalize().into_bytes().into()
}

pub fn writer_seed(vault: &Vault, save: &Save, objects: &Objects) -> Result3<[u8; 32]> {
    let branch = save.legacy_origin(vault, objects)?;
    migration_seed(vault, &branch, &save.writer)
}

pub(crate) fn migration_seed(vault: &Vault, branch: &[u8; 32], writer: &str) -> Result3<[u8; 32]> {
    let seed = derive(vault, "writer", branch);
    if log::writer(&seed) != writer {
        return Err(INVALID);
    }
    Ok(seed)
}

pub(crate) type Revivals = BTreeMap<ink::Portable, ink::Portable>;
pub(crate) type InstalledPages = BTreeMap<String, BTreeMap<String, (Vec<u8>, Revivals)>>;

// Re-reading the prior page after a restore must not walk its whole
// encrypted patch chain. Cache exact verified assignments, including a
// page and its parent, under the original 32 MiB combined byte budget.
struct VerifiedPiece {
    owner: String,
    key: String,
    fingerprint: Fingerprint,
    bytes: Vec<u8>,
}

#[derive(Default)]
struct Recent {
    pieces: Vec<VerifiedPiece>,
    bytes: usize,
}

impl Recent {
    fn get(&mut self, owner: &str, key: &str, fingerprint: Fingerprint) -> Option<Vec<u8>> {
        let at = self
            .pieces
            .iter()
            .rposition(|p| p.owner == owner && p.key == key && p.fingerprint == fingerprint)?;
        // A branch can switch repeatedly between the same two bases.
        if at + 1 != self.pieces.len() {
            let hit = self.pieces.remove(at);
            self.pieces.push(hit);
        }
        Some(self.pieces.last()?.bytes.clone())
    }

    fn insert(&mut self, owner: &str, key: &str, fingerprint: Fingerprint, bytes: &[u8]) {
        if bytes.len() > LIMIT {
            return;
        }
        while self.pieces.len() >= 32 || self.bytes + bytes.len() > LIMIT {
            self.bytes -= self.pieces.remove(0).bytes.len();
        }
        self.bytes += bytes.len();
        self.pieces.push(VerifiedPiece {
            owner: owner.to_owned(),
            key: key.to_owned(),
            fingerprint,
            bytes: bytes.to_vec(),
        });
    }
}

pub struct Importer {
    original: History,
    packets: IndexMap<String, Vec<u8>>,
    // A browser may have received additional v3 keys after the last v2
    // rotation. Read the originals at their own cut, write only to the
    // fully verified current vault.
    destination: Option<(Vault, u32)>,
    #[cfg(any(test, target_arch = "wasm32"))]
    queued_at: Option<usize>,
    recent: std::cell::RefCell<Recent>,
}

impl Importer {
    pub fn new(vault: Vault) -> Self {
        Self {
            original: History::new(vault),
            packets: IndexMap::new(),
            destination: None,
            #[cfg(any(test, target_arch = "wasm32"))]
            queued_at: None,
            recent: Default::default(),
        }
    }

    /// A v3 key change pins the signed inventory immediately before it.
    /// Local generation hints only select candidate ranges. Match every
    /// cut against the authenticated log before separating any v3 keys.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub(crate) fn resumed(
        log: &Log,
        generation: u32,
        mut rows: Vec<(u32, String, u64)>,
    ) -> Result3<Self> {
        let mut source = log.vault().clone();
        let first = source
            .keys
            .len()
            .checked_sub(generation as usize)
            .ok_or(STALE)?;
        if first == 0 || generation == 0 || rows.is_empty() {
            return Err(STALE);
        }
        rows.sort_unstable();
        let mut have = vec![];
        let mut entries = rows.into_iter().peekable();
        for (i, key) in source.keys[first..].iter().enumerate() {
            while entries.peek().is_some_and(|row| row.0 == i as u32) {
                let (_, writer, seq) = entries.next().ok_or(STALE)?;
                if !(1..=log::MAX_SEQ).contains(&seq) {
                    return Err(STALE);
                }
                log::observe(&mut have, &writer, seq);
            }
            if have.is_empty() || log.fingerprint(&have)? != hex::encode(key.cut) {
                return Err(STALE);
            }
        }
        if entries.next().is_some() {
            return Err(STALE);
        }
        source.keys.truncate(first);
        let mut reader = Self::new(source);
        reader.destination = Some((log.vault().clone(), generation));
        Ok(reader)
    }

    pub fn history(&self) -> &History {
        &self.original
    }

    // Existing callers supply the old publication flag. It cannot
    // authenticate a v3 receipt. Import queued and acknowledged packets
    // identically and confirm only against the new inventory.
    pub fn ingest(&mut self, id: &str, sealed: &[u8], _confirmed: bool) -> Result3<()> {
        self.receive(id, sealed, None)
    }

    pub fn ingest_routed(
        &mut self,
        id: &str,
        sealed: &[u8],
        branch: &str,
        parent: &str,
        _confirmed: bool,
    ) -> Result3<()> {
        self.receive(id, sealed, Some((branch, parent)))
    }

    /// A private draft can still be on an old key after the relay rotated.
    /// Keep the original IDs. As in the v2 draft replay, require its own
    /// era's parent and origins, and never treat it as a rotation record.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub(crate) fn queued(
        &mut self,
        id: &str,
        sealed: &[u8],
        branch: &str,
        parent: &str,
    ) -> Result3<()> {
        let old = &self.original;
        if !old.current_key() {
            return Err(STALE);
        }
        let generation = old.vault.generation(sealed)?;
        if generation == old.rotations && self.destination.is_none() {
            return self.ingest_routed(id, sealed, branch, parent, false);
        }
        let packet = decode(&old.vault, id, sealed)?;
        let h = &packet.header;
        if h.branch != branch
            || h.parent != parent
            || old.contains(id)
            || h.branch == old.live
            || matches!(h.action, Action::Rotate | Action::Restore | Action::Merge)
        {
            return Err(STALE);
        }
        let first = self.queued_at.unwrap_or(self.packets.len());
        for dependency in [parent, h.dependency()] {
            if dependency.is_empty() {
                continue;
            }
            let (index, _, prior) = self.packets.get_full(dependency).ok_or(STALE)?;
            let epoch = old.vault.generation(prior)?;
            if epoch > generation || index >= first && (generation != epoch || dependency != parent)
            {
                return Err(STALE);
            }
        }
        let files = old.validate(&packet)?;
        self.queued_at = Some(first);
        self.original.install(id, packet.header, files);
        self.packets.insert(id.to_owned(), sealed.to_vec());
        Ok(())
    }

    fn receive(&mut self, id: &str, sealed: &[u8], route: Option<(&str, &str)>) -> Result3<()> {
        if let Some((h, files)) = self.original.incoming(id, sealed, route)? {
            self.original.install(id, h, files);
            self.packets.insert(id.to_owned(), sealed.to_vec());
        }
        Ok(())
    }

    fn piece(&self, id: &str, key: &str) -> Result3<Option<Vec<u8>>> {
        if id == ROOT {
            return Ok(None);
        }
        let Some((owner, file)) = self
            .original
            .path(id)
            .find_map(|(at, entry)| entry.files.get(key).map(|file| (at, file)))
        else {
            return Ok(None);
        };
        let Some(expected) = file.value else {
            return Ok(None);
        };
        let mut stack = vec![];
        let mut path = self.original.path(owner);
        let mut value = None;
        while let Some((cursor, entry)) = path.next() {
            let Some(file) = entry.files.get(key) else {
                continue;
            };
            let Some(fingerprint) = file.value else { break };
            if let Some(bytes) = self.recent.borrow_mut().get(cursor, key, fingerprint) {
                value = Some(bytes);
                break;
            }
            if file.from_source {
                path = self.original.path(&entry.header.source);
            } else {
                stack.push(cursor)
            }
        }
        if stack.is_empty() && value.is_some() {
            return Ok(value);
        }
        for save in stack.into_iter().rev() {
            let sealed = self.packets.get(save).ok_or(STALE)?;
            value = self.original.apply(save, sealed, key, value)?;
        }
        if hash(value.as_deref()) != Some(expected) {
            return Err(INVALID);
        }
        if let Some(bytes) = &value {
            self.recent.borrow_mut().insert(owner, key, expected, bytes);
        }
        Ok(value)
    }

    fn read(&self, id: &str, key: &str) -> Result3<Option<Vec<u8>>> {
        let Some(mut file) = self.piece(id, key)? else {
            return Ok(None);
        };
        if matches!(key, "pdf" | "epub") {
            let index = self.piece(id, &format!("{key}.parts"))?.unwrap_or_default();
            if !index.is_empty() {
                if !index.len().is_multiple_of(36) || index.len() > 8 * 36 {
                    return Err(INVALID);
                }
                for (i, expected) in index.chunks_exact(36).enumerate() {
                    let part = if i == 0 {
                        None
                    } else {
                        Some(self.piece(id, &source::part(key, i))?.ok_or(STALE)?)
                    };
                    let data = part.as_deref().unwrap_or(&file);
                    if expected[..4] != (data.len() as u32).to_le_bytes()
                        || expected[4..] != Sha256::digest(data)[..]
                    {
                        return Err(INVALID);
                    }
                    if let Some(v) = part {
                        file.extend(v)
                    }
                }
            }
        }
        Ok(Some(file))
    }

    pub fn finish(self, generation: u32, emit: impl FnMut(Package) -> Result3<()>) -> Result3<()> {
        self.finish_installed(generation, emit, &mut BTreeMap::new())
    }

    pub(crate) fn finish_installed(
        self,
        generation: u32,
        mut emit: impl FnMut(Package) -> Result3<()>,
        installed: &mut InstalledPages,
    ) -> Result3<()> {
        let old = &self.original;
        if !old.current_key() || !old.parts.is_empty() {
            return Err(STALE);
        }
        let mut log = match &self.destination {
            None => Log::new(old.vault.clone()),
            Some((vault, expected)) if *expected == generation => Log::new(vault.clone()),
            _ => return Err(STALE),
        };
        let mut counters = BTreeMap::<&str, u64>::new();
        let mut positions = BTreeMap::<&str, (log::Clock, Vec<Have>)>::new();
        let mut parts = BTreeMap::<&str, Vec<&str>>::new();
        let mut pages = restore::Pages::default();
        for (id, entry) in &old.entries {
            let header = &entry.header;
            let name = header.branch.as_str();
            if header.action == Action::Part {
                parts.entry(name).or_default().push(id);
                continue;
            }
            let previous = entry
                .parent
                .and_then(|i| old.entries.get_index(i))
                .map_or(ROOT, |(k, _)| k.as_str());
            let (mut clock, mut seen) = positions.get(previous).cloned().unwrap_or_default();
            if let Some((source, _)) = positions.get(header.dependency()) {
                clock = clock.max(*source);
            }
            let seq = counters.entry(name).or_default();
            *seq += 1;
            let branch = derive(&old.vault, "branch", name.as_bytes());
            let seed = derive(&old.vault, "writer", &branch);
            let salt = derive(&old.vault, "save", id.as_bytes());
            let mut batch = Batch::default();
            for part in parts.remove(name).unwrap_or_default() {
                batch.import(part, branch, salt)?;
            }
            batch.import(id, branch, salt)?;
            pages.capture(&self, &log, id, previous, &mut batch)?;
            let mut ms = 0;
            for key in source::keys(&entry.files) {
                if key.ends_with("/ink") || key.ends_with("/overlay") {
                    continue;
                }
                let before = self.read(previous, &key)?;
                let after = self.read(id, &key)?;
                if key == "metadata" {
                    ms = after
                        .as_deref()
                        .and_then(|b| serde_json::from_slice::<serde_json::Value>(b).ok())
                        .and_then(|m| {
                            m["lastModified"]
                                .as_str()
                                .and_then(|s| s.parse::<u64>().ok())
                        })
                        .filter(|t| *t <= log::MAX_SEQ)
                        .unwrap_or(0)
                }
                batch.put(key, before, after)?;
            }
            if let Some(owner) = old.heads.get(name).filter(|b| b.name.is_some()) {
                batch.named_draft = owner.name.clone();
            }
            let result = log.prepare_at(
                crate::log::WriteContext::new(&seed, *seq, clock, ms, generation),
                "import",
                batch,
                &seen,
            )?;
            log.receive(&result.save, &result.objects)?;
            let save = &result.save;
            log::observe(&mut seen, &save.writer, save.seq);
            positions.insert(id, (result.clock, seen));
            emit(result)?;
        }
        // v2 physically installed the original IDs. v3 can have revived
        // the same marks under new IDs to avoid recycling tombstones.
        for (tip, files) in installed {
            let mut seen = BTreeSet::new();
            for (_, entry) in old.path(tip) {
                for key in entry.files.keys() {
                    if !key.ends_with("/ink") || !seen.insert(key) {
                        continue;
                    }
                    if let Some(ids) = pages.bindings(old, tip, key).filter(|m| !m.is_empty()) {
                        let raw = self.read(tip, key)?.ok_or(INVALID)?;
                        files.insert(key.clone(), (raw, (*ids).clone()));
                    }
                }
            }
        }
        Ok(())
    }

    pub fn route(&self, id: &str, sealed: &[u8]) -> Result3<Vec<String>> {
        let h = decode(&self.original.vault, id, sealed)?.header;
        Ok(vec![h.branch, h.parent])
    }
}
