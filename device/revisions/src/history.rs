use super::*;
#[cfg(unix)]
pub(crate) mod disk;
mod merge;
pub(crate) mod source;
use indexmap::IndexMap;
use lz4_flex::block;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub(crate) const OVERLAP: &str = "Overlapping edits";
pub(crate) const RETIRED: &str = "Concurrent page retirement";
pub(crate) const RESTORED: &str = "Draft predates a page restore";
pub(crate) const MISSING_IMAGE: &str = "Missing page image";
pub(crate) const PROJECTION: &str = "Conflicting shape projections";

/// Only local merge decisions can hold a writer. Relay failures and
/// unreadable revisions must propagate so the caller knows to retry.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub fn merge_conflict(reason: &str) -> bool {
    matches!(
        reason,
        OVERLAP | RETIRED | RESTORED | MISSING_IMAGE | PROJECTION
    )
}

const ROOT: &str = "new";
const STALE: &str = "Revision does not follow this history";
const LIMIT: usize = 32 * 1024 * 1024;
const MAX_PLAIN: usize = LIMIT - 1 - NONCE - TAG;
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
struct Fingerprint {
    digest: [u8; 32],
    len: u32,
}

#[derive(Default, Serialize, Deserialize)]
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

fn retained(a: &[u8], b: &[u8]) -> (usize, usize, Option<CopyRun>) {
    let prefix = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let suffix = a[prefix..]
        .iter()
        .rev()
        .zip(b[prefix..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let middle = unchanged_middle(&a[prefix..a.len() - suffix], &b[prefix..b.len() - suffix]);
    (prefix, suffix, middle)
}

// A new writer can change the author table and append a stroke at
// opposite ends of a page. Keep the unchanged ink between the edits.
// The high bit is invalid in a v1 suffix (files are at most 32 MiB).
const MIDDLE: u32 = 1 << 31;

#[derive(Default, Serialize, Deserialize)]
struct CopyRun {
    start: u32,
    len: u32,
    split: u32,
}

fn unchanged_middle(before: &[u8], insert: &[u8]) -> Option<CopyRun> {
    const SEED: usize = 256;
    if before.len().min(insert.len()) < 4096 {
        return None;
    }
    // A stroke edit may land on the center seed. Probe either side too,
    // without changing the one-copy wire format or indexing the whole page.
    let span = insert.len() - SEED;
    let mut best = None;
    let mut longest = 0;
    for at in [span / 2, span / 4, span - span / 4] {
        let Some(run) = matching_run(before, insert, at, SEED) else {
            continue;
        };
        if run.len > longest {
            longest = run.len;
            best = Some(run);
            if at == span / 2 && longest as usize * 2 >= insert.len() {
                break;
            }
        }
    }
    best
}

fn matching_run(before: &[u8], insert: &[u8], at: usize, seed: usize) -> Option<CopyRun> {
    let found = memchr::memmem::find(before, &insert[at..at + seed])?;
    let left = before[..found]
        .iter()
        .rev()
        .zip(insert[..at].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let right = before[found..]
        .iter()
        .zip(&insert[at..])
        .take_while(|(x, y)| x == y)
        .count();
    (left + right >= 4096).then_some(CopyRun {
        start: (found - left) as u32,
        len: (left + right) as u32,
        split: (at - left) as u32,
    })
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

#[test]
fn changed_center_still_reuses_shifted_ink() {
    let first: Vec<_> = (0..65536u32).flat_map(u32::to_le_bytes).collect();
    let mut second = first.clone();
    second[0] ^= 1;
    second[131072] ^= 1;
    second.extend_from_slice(b"stroke");
    second.splice(8..32, b"author".iter().copied());

    for (old, new) in [(&first, &second), (&second, &first)] {
        let mut changes = Changes::new();
        changes
            .put("ink".into(), Some(old.clone()), Some(new.clone()))
            .unwrap();
        let patch = &changes.0[0].1;
        assert_eq!(patch.apply(Some(old.clone())).unwrap().as_ref(), Some(new));
        assert!(patch.insert.len() < 132_000);
    }
}

#[test]
fn a_mostly_incompressible_revision_still_keeps_meaningful_savings() {
    let mut data: Vec<_> = (0u32..4096)
        .flat_map(|n| Sha256::digest(n.to_le_bytes()))
        .collect();
    data.extend_from_slice(&[0; 8192]);
    let mut changes = Changes::new();
    changes.put("ink".into(), None, Some(data.clone())).unwrap();
    let mut history = History::new(Vault::new(&[1; 16], &[2; 32]).unwrap());
    let branch = "01".repeat(16);
    let bytes = history
        .prepare(
            branch.clone(),
            ROOT.into(),
            Action::Edit,
            String::new(),
            changes,
        )
        .unwrap();
    assert!(bytes.len() < data.len() - 4096);
    history
        .receive(&branch, ROOT, &Vault::id(&bytes), &bytes)
        .unwrap();
}

#[test]
fn a_short_center_match_does_not_hide_the_longer_run() {
    let new: Vec<_> = (0..4096u32).flat_map(u32::to_le_bytes).collect();
    let old = [
        &[244u8][..],
        &new[7936..8448],
        &[233],
        &new[..9000],
        &[226],
        &new[4000..],
        &[144],
    ]
    .concat();
    let run = unchanged_middle(&old, &new).unwrap();
    assert_eq!((run.split, run.len), (4000, 12384));
}

#[test]
fn copy_runs_are_exact_for_repeated_or_unrelated_bytes() {
    for size in [4095, 4096, 16384] {
        let old = vec![1; size];
        let mut repeated = vec![1; size + 12];
        repeated[0] = 2;
        repeated[size / 2] = 3;
        repeated[size + 11] = 4;
        for new in [repeated, vec![2; size]] {
            let mut changes = Changes::new();
            changes
                .put("ink".into(), Some(old.clone()), Some(new.clone()))
                .unwrap();
            let patch = &changes.0[0].1;
            assert!(patch.valid(Action::Edit, false));
            assert_eq!(patch.apply(Some(old.clone())).unwrap(), Some(new));
        }
    }
}

#[test]
fn adding_an_author_and_a_stroke_reuses_the_ink_between_them() {
    let first: Vec<_> = (0..2048u32).flat_map(u32::to_le_bytes).collect();
    let mut second = first.clone();
    second[7999] ^= 1;
    second.splice(100..130, b"author".iter().copied());
    let mut changes = Changes::new();
    changes
        .put("ink".into(), Some(first.clone()), Some(second.clone()))
        .unwrap();
    let patch = &mut changes.0[0].1;
    assert!(patch.insert.len() < 32 && patch.suffix & MIDDLE != 0);
    assert!(patch.apply(Some(second.clone())).is_err());
    assert_eq!(patch.apply(Some(first.clone())).unwrap(), Some(second));
    let size = patch.after.unwrap().len - patch.prefix - (patch.suffix & !MIDDLE);
    for (start, split) in [(u32::MAX, 0), (0, u32::MAX)] {
        let invalid = CopyRun {
            start,
            len: size,
            split,
        };
        patch.insert = postcard::to_allocvec(&invalid).unwrap();
        assert!(!patch.valid(Action::Edit, false));
        assert!(patch.apply(Some(first.clone())).is_err());
    }
    patch.insert.clear();
    assert!(!patch.valid(Action::Edit, false));
}

// One change set covers all files in a save, including images and page order.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
#[derive(Default, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Changes(
    Vec<(String, Patch)>,
    #[serde(skip)] Option<(Fingerprint, Fingerprint)>,
    // In-process evidence for adjustments to an inherited projection.
    #[serde(skip)] BTreeMap<String, (String, String)>,
    // The selected reading clock and the metadata needed to remap its slot.
    #[serde(skip)] Option<crate::catalogue::Reading>,
    // The catalogue itself changed the slot of an inherited cursor.
    #[serde(skip)] bool,
);

impl Changes {
    fn apply(&self, key: &str, before: Option<Vec<u8>>) -> Result<Option<Vec<u8>>, &'static str> {
        let i = self.index(key).map_err(|_| INVALID)?;
        self.0[i].1.apply(before)
    }

    fn index(&self, key: &str) -> Result<usize, usize> {
        self.0.binary_search_by(|(k, _)| k.as_str().cmp(key))
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
impl Changes {
    #[cfg_attr(target_arch = "wasm32", wasm_bindgen(constructor))]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn restored_pages(&self) -> Vec<String> {
        self.0
            .iter()
            .map(|(key, _)| page(key))
            .filter(|id| crate::catalogue::uuid(id))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .map(str::to_owned)
            .collect()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    // A verified merge can agree with the live file even when the two input
    // files differ. Record that decision without replacing its bytes.
    pub fn resolve(
        &mut self,
        key: String,
        live: Vec<u8>,
        merged: Vec<u8>,
    ) -> Result<(), &'static str> {
        if key.ends_with("/overlay") {
            return Err(INVALID);
        }
        self.patch(key, Some(&live), Some(&merged), true)
    }

    /// Keep an inherited browser object only while the actual ink it owns
    /// is still there. Record the binding even when no overlay bytes change.
    pub fn project(
        &mut self,
        group: &str,
        ink: Vec<u8>,
        overlay: &[u8],
        edited: Option<Vec<u8>>,
    ) -> Result<Vec<u8>, &'static str> {
        let patch = &self.0[self.index(&format!("{group}/ink")).map_err(|_| INVALID)?].1;
        let next = patch.apply(Some(ink.clone()))?.ok_or(INVALID)?;
        let updated =
            overlay::reconcile_edit(&ink, &next, overlay, edited.as_deref()).ok_or(PROJECTION)?;
        self.patch(
            format!("{group}/overlay"),
            Some(overlay),
            Some(&updated),
            true,
        )?;
        Ok(updated)
    }

    // Keep the original registration table if the other copy knows
    // fewer authors. A one-sided change otherwise follows the normal path.
    pub fn resolve_catalogue(
        &mut self,
        base: &[u8],
        draft: &[u8],
        live: &[u8],
    ) -> Result<(), &'static str> {
        let combined;
        let chosen = match crate::catalogue::views(live, draft).ok().flatten() {
            Some(std::cmp::Ordering::Greater) => live,
            Some(_) if live == base => draft,
            Some(std::cmp::Ordering::Less) => draft,
            Some(_) => live,
            None if live == base && crate::catalogue::check_catalogue(live, draft).is_some() => {
                draft
            }
            None => {
                combined = crate::catalogue::with_view(base, live, draft)
                    .or_else(|| crate::catalogue::with_view(base, draft, live))
                    .or_else(|| crate::catalogue::join_appends(base, live, draft))
                    .ok_or(OVERLAP)?;
                &combined
            }
        };
        let mut aligned = None;
        if let Some(reading) = self.3.take() {
            if let Some((pages, remap)) = reading.align(chosen, draft, live) {
                aligned = Some(pages);
                if let Some(slot) = remap {
                    let mut bytes = reading.live.clone();
                    if let Ok(i) = self.index("metadata") {
                        bytes = self.0.remove(i).1.apply(Some(bytes))?.ok_or(INVALID)?;
                    } else {
                        self.4 = true;
                    }
                    let mut meta: serde_json::Value =
                        serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
                    meta["lastOpenedPage"] = slot.into();
                    self.resolve(
                        "metadata".into(),
                        reading.live,
                        serde_json::to_vec(&meta).map_err(|_| INVALID)?,
                    )?;
                }
            }
        }
        let chosen = aligned.as_deref().unwrap_or(chosen);
        self.patch("content".into(), Some(live), Some(chosen), true)?;
        self.1 = hash(Some(base)).zip(hash(Some(draft)));
        Ok(())
    }

    pub fn resolve_metadata(
        &mut self,
        base: &[u8],
        draft: &[u8],
        live: Vec<u8>,
        changed: u8,
    ) -> Result<(), &'static str> {
        if draft == base || draft == live {
            self.3 = crate::catalogue::Reading::inherited(live);
            return Ok(());
        }
        let merged =
            crate::catalogue::merge_metadata(base, draft, &live, changed).ok_or(OVERLAP)?;
        self.patch("metadata".into(), Some(&live), Some(&merged), true)?;
        self.3 = crate::catalogue::Reading::selected(draft, live, &merged);
        Ok(())
    }

    pub fn put(
        &mut self,
        key: String,
        before: Option<Vec<u8>>,
        after: Option<Vec<u8>>,
    ) -> Result<(), &'static str> {
        self.patch(key, before.as_deref(), after.as_deref(), false)
    }
}

impl Changes {
    fn patch(
        &mut self,
        key: String,
        before: Option<&[u8]>,
        after: Option<&[u8]>,
        resolution: bool,
    ) -> Result<(), &'static str> {
        let index = self.index(&key).err().ok_or(INVALID)?;
        if key.is_empty() {
            return Err(INVALID);
        }
        if !resolution && before == after {
            return Ok(());
        }
        let a = before.unwrap_or_default();
        let b = after.unwrap_or_default();
        if a.len().max(b.len()) > LIMIT {
            return Err("File too large");
        }
        let (prefix, suffix, middle) = retained(a, b);
        let literal = &b[prefix..b.len() - suffix];
        let (suffix, insert) = if let Some(run) = middle {
            let mut bytes = postcard::to_allocvec(&run).map_err(|_| INVALID)?;
            bytes.extend_from_slice(&literal[..run.split as usize]);
            bytes.extend_from_slice(&literal[run.split as usize + run.len as usize..]);
            (suffix as u32 | MIDDLE, bytes)
        } else {
            (suffix as u32, literal.to_vec())
        };
        if self
            .0
            .iter()
            .map(|(_, patch)| patch.insert.len())
            .sum::<usize>()
            + insert.len()
            > LIMIT
        {
            return Err("Revision too large");
        }
        self.0.insert(
            index,
            (
                key,
                Patch {
                    before: hash(before),
                    after: hash(after),
                    prefix: prefix as u32,
                    suffix,
                    insert,
                },
            ),
        );
        Ok(())
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
pub enum Action {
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

#[derive(Serialize, Deserialize)]
struct Header {
    branch: String,
    parent: String,
    action: Action,
    source: String,
}

#[derive(Serialize, Deserialize)]
struct Packet {
    header: Header,
    changes: Changes,
}

impl Header {
    fn restore(&self) -> Option<(&str, &str)> {
        (self.action == Action::Restore).then_some((&self.parent, &self.source))
    }

    // Fork labels are encrypted with the header and never routed as revision IDs.
    fn dependency(&self) -> &str {
        if self.action == Action::Fork {
            ""
        } else {
            &self.source
        }
    }
}

/// Carry local drafts across a key change. Two browser writers can fork
/// at an unconfirmed save. Re-encrypt their shared prefix exactly once.
#[derive(Default)]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub struct DraftReplay {
    replacements: BTreeMap<String, (String, usize)>,
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
impl DraftReplay {
    #[cfg_attr(target_arch = "wasm32", wasm_bindgen(constructor))]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn replacement(&self, id: &str) -> Option<String> {
        self.replacements.get(id).map(|(next, _)| next.clone())
    }

    pub fn reseal(
        &mut self,
        history: &History,
        id: &str,
        sealed: &[u8],
    ) -> Result<Option<Vec<u8>>, &'static str> {
        let generation = history.vault.generation(sealed)?;
        if !history.current_key() || history.contains(id) {
            return Err(STALE);
        }
        if generation == history.rotations.len() {
            return Ok(None);
        }
        let cut = *history.rotations.get(generation).ok_or(STALE)?;
        let known = |id: &str| history.entries.get_index_of(id).is_some_and(|i| i < cut);
        let mut packet = decode(&history.vault, id, sealed)?;
        let h = &mut packet.header;
        if h.branch == history.live
            || matches!(h.action, Action::Restore | Action::Merge | Action::Rotate)
        {
            return Err(STALE);
        }
        if let Some((replacement, epoch)) = self.replacements.get(&h.parent) {
            // The ordinary history validation checks the writer and fork
            // relationship again before installing the new packet.
            if *epoch != generation || !history.contains(replacement) {
                return Err(STALE);
            }
            // The last piece of a large file is also its publication source.
            if h.action == Action::Edit && h.source == h.parent {
                h.source.clone_from(replacement);
            } else if !h.dependency().is_empty() && !known(h.dependency()) {
                return Err(STALE);
            }
            h.parent.clone_from(replacement);
        } else if !known(&h.parent) || !h.dependency().is_empty() && !known(h.dependency()) {
            return Err(STALE);
        }
        let next = history.seal(packet)?;
        self.replacements
            .insert(id.to_owned(), (Vault::id(&next), generation));
        Ok(Some(next))
    }
}

#[derive(Clone, PartialEq, Eq)]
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

#[derive(Clone)]
struct Branch {
    name: Option<String>,
    kind: Action,
    tip: String,
}

// Keep only the index in memory. Hosts persist the sealed packets by ID.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub struct History {
    vault: Vault,
    rotations: Vec<usize>,
    entries: IndexMap<String, Entry>,
    heads: BTreeMap<String, Branch>,
    parts: BTreeMap<String, String>,
    // Last confirmed physical packet per branch. Local edits can be ahead.
    confirmed: BTreeMap<String, usize>,
    receipt: Option<(String, Incoming)>,
    // Browser foreground opens can hand validated whole PDF pieces directly to
    // the first reader. Nothing here is serialized or shared between books.
    opening_pdf: bool,
    pdf_pieces: BTreeMap<String, (String, Vec<u8>)>,
    // Page groups restored by a save, including restores published via a merge.
    restored: BTreeMap<String, BTreeSet<String>>,
    live: String,
}

impl History {
    // A tablet can reopen locally authenticated packets without its
    // optional frontier cache. A first join still requires bootstrap.
    pub fn has_pin_packets(&self, pins: &crate::Pins) -> bool {
        self.matches_pins(pins, false)
    }

    fn matches_pins(&self, pins: &crate::Pins, confirmed: bool) -> bool {
        let Some(tips) = pins.tips(&hex::encode(self.vault.scope)) else {
            return true; // The notebook was added after this recovery file.
        };
        let mut branches = BTreeSet::new();
        tips.iter().all(|id| {
            (!confirmed || self.is_confirmed(id))
                && self
                    .entries
                    .get(id)
                    .is_some_and(|e| branches.insert(&e.header.branch))
        }) && branches.contains(&self.live)
    }

    #[cfg(all(unix, feature = "relay"))]
    pub(crate) fn accepts_writer(&self, writer: &str, mirror: bool) -> bool {
        self.heads.get(writer).is_none_or(|b| {
            b.name.is_none() && b.kind.fork() && (b.kind == Action::Mirror) == mirror
        })
    }

    fn retirement(&self, branch: &str) -> Option<&String> {
        self.tip(branch)
            .filter(|id| self.entries[*id].header.action == Action::Retire)
    }

    fn retired_source(&self, h: &Header) -> Option<&String> {
        (h.action == Action::Merge).then_some(())?;
        self.retirement(&self.entries.get(&h.source)?.header.branch)
    }

    fn seal(&self, packet: Packet) -> Result<Vec<u8>, &'static str> {
        self.encode(packet).map(|(sealed, _, _)| sealed)
    }

    fn encode(&self, packet: Packet) -> Result<(Vec<u8>, Header, Files), &'static str> {
        if !self.current_key() || packet.header.action == Action::Rotate {
            return Err(STALE);
        }
        self.encode_with(&self.vault, packet)
    }

    fn current_key(&self) -> bool {
        self.rotations.len() + 1 == self.vault.keys.len()
    }

    // A tip commits to the complete parent chain of its writer. Sort IDs
    // so independent writers can arrive in either order.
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

    pub(crate) fn can_rotate(&self) -> bool {
        self.current_key()
            && self.fully_confirmed()
            && self.parts.is_empty()
            && self.live == hex::encode(self.vault.scope)
    }

    fn encode_with(
        &self,
        vault: &Vault,
        packet: Packet,
    ) -> Result<(Vec<u8>, Header, Files), &'static str> {
        let files = self.validate(&packet, true)?;
        let mut plain = postcard::to_allocvec(&packet).map_err(|_| INVALID)?;
        drop(packet.changes);
        if plain.len() + vault.overhead() > LIMIT {
            return Err("Revision too large");
        }
        // Postcard starts with the nonempty branch length. Reserve zero
        // for an LZ4 block. Keep small edits and already compressed files raw.
        // Bound the extra scratch allocation on the tablet.
        if (512..=4 * 1024 * 1024).contains(&plain.len()) {
            let packed = block::compress_prepend_size(&plain);
            // A relative cutoff could make a smaller patch cost more on
            // the wire when the remaining literals are less compressible.
            if packed.len() + 64 < plain.len() {
                plain.clear();
                plain.push(0);
                plain.extend(packed);
            }
        }
        Ok((vault.seal(Kind::Revision, &plain)?, packet.header, files))
    }

    fn incoming(
        &mut self,
        id: &str,
        sealed: &[u8],
        route: Option<(&str, &str)>,
        receipt: bool,
    ) -> Result<Incoming, &'static str> {
        if self.receipt.is_some() {
            return Err(STALE);
        }
        let packet = decode(&self.vault, id, sealed)?;
        if route.is_some_and(|(b, p)| packet.header.branch != b || packet.header.parent != p) {
            return Err(INVALID);
        }
        if receipt {
            self.check_receipt(id, &packet.header)?;
        }
        if self.contains(id) {
            return Ok(None);
        }
        let generation = self.vault.generation(sealed)?;
        if packet.header.action == Action::Rotate {
            if generation != self.rotations.len() + 1
                || !self.parts.is_empty()
                || self.vault.keys[generation].cut != self.frontier_digest()
            {
                return Err(STALE);
            }
        } else if generation != self.rotations.len() {
            return Err(STALE);
        }
        let files = self.validate(&packet, false)?;
        if self.opening_pdf && packet.header.action != Action::Restore {
            for (key, patch) in packet.changes.0 {
                // Patch::valid has checked the entire literal against its
                // fingerprint. Deltas always go through the regular reader.
                if source::logical(&key) == "pdf"
                    && key != "pdf.parts"
                    && patch.before.is_none()
                    && patch.after.is_some()
                    && patch.prefix == 0
                    && patch.suffix == 0
                    && patch.insert.len() <= source::CHUNK
                {
                    self.pdf_pieces.insert(key, (id.to_owned(), patch.insert));
                }
            }
        }
        Ok(Some((packet.header, files)))
    }

    pub(crate) fn fully_confirmed(&self) -> bool {
        self.parts
            .values()
            .chain(self.heads.values().map(|b| &b.tip))
            .all(|id| self.is_confirmed(id))
    }

    fn check_receipt(&self, id: &str, header: &Header) -> Result<(), &'static str> {
        // A reopened journal may have all the bytes and no cached receipts.
        // Confirm the complete older generation before the key change, then
        // confirm the key change before any branch can move past it.
        let slot = self.entries.get_index_of(id).unwrap_or(self.entries.len());
        if self
            .rotations
            .iter()
            .rev()
            .find(|&&i| i < slot)
            .is_some_and(|&i| !self.is_confirmed(self.entries.get_index(i).unwrap().0))
            || header.action == Action::Rotate
                && !self.entries.keys().take(slot).all(|k| self.is_confirmed(k))
            || self.is_confirmed(id)
            || (header.parent != ROOT && !self.is_confirmed(&header.parent))
            || (!header.dependency().is_empty() && !self.is_confirmed(header.dependency()))
        {
            return Err(STALE);
        }
        Ok(())
    }

    fn apply_receipt(&mut self, id: &str, incoming: Incoming) {
        if let Some((header, files)) = incoming {
            self.install(id, header, files);
        }
        self.confirm(id);
    }

    fn confirm(&mut self, id: &str) {
        let (slot, _, entry) = self.entries.get_full(id).unwrap();
        self.confirmed.insert(entry.header.branch.clone(), slot);
    }

    fn install(&mut self, id: &str, header: Header, files: Files) {
        // An unpublished import can install a part without going through incoming.
        self.receipt = None;
        if header.action == Action::Rotate {
            self.rotations.push(self.entries.len());
        }
        if self.entries.is_empty() {
            self.live.clone_from(&header.branch);
        }
        // Keep the physical parent for HTTP retries. The visible revision
        // skips its storage parts and links back to the previous edit.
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
        let restored = match header.action {
            Action::Restore => files.keys().map(|k| page(k).to_owned()).collect(),
            Action::Merge if !self.restored.is_empty() => {
                // Only the new suffix counts. A later edit from the same
                // writer must not turn a historical restore into a new one.
                let start = self
                    .base_at(&header.source, &header.parent)
                    .expect("validated merge");
                self.path(&header.source)
                    .take_while(|(save, _)| *save != start)
                    .filter_map(|(save, _)| self.restored.get(save))
                    .flatten()
                    .cloned()
                    .collect()
            }
            _ => BTreeSet::new(),
        };
        if !restored.is_empty() {
            self.restored.insert(id.into(), restored);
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

    pub fn file_saves_since<'a>(
        &'a self,
        tip: &str,
        stop: &'a str,
        key: &'a str,
    ) -> impl Iterator<Item = &'a str> {
        self.path(tip)
            .take_while(move |(id, _)| *id != stop)
            .filter_map(move |(id, entry)| entry.files.contains_key(key).then_some(id))
    }

    // First-parent order is newest first. A deletion must shadow older bytes.
    fn latest_since(&self, tip: &str, stop: &str) -> BTreeMap<&str, &File> {
        let mut files = BTreeMap::new();
        for (_, entry) in self.path(tip).take_while(|(id, _)| *id != stop) {
            for (key, file) in &entry.files {
                files.entry(key.as_str()).or_insert(file);
            }
        }
        files
    }

    fn keys(&self, tip: &str) -> BTreeSet<&str> {
        if self.revision(tip).is_none() {
            return BTreeSet::new();
        }
        self.latest_since(tip, ROOT)
            .into_iter()
            .filter(|(key, _)| source::logical(key) == *key)
            .filter_map(|(key, file)| file.value.map(|_| key))
            .collect()
    }

    fn revision(&self, id: &str) -> Option<&Entry> {
        self.entries
            .get(id)
            .filter(|e| e.header.action != Action::Part)
    }

    fn tip(&self, branch: &str) -> Option<&String> {
        self.heads.get(branch).map(|b| &b.tip)
    }

    /// A private fork can have the expected name if the first packet
    /// was on another branch. Never open that fork as the published copy.
    pub fn live_head(&self, branch: &str) -> Option<String> {
        self.head(branch).filter(|_| self.live == branch)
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

    // The save this writer started from, and the live version it saw.
    // A second tab may have opened an unconfirmed first-tab revision.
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

    fn adoption(&self, writer: &str) -> Option<(Header, Files)> {
        let header = Header {
            branch: writer.into(),
            parent: self.head(writer)?,
            source: self.head(&self.live)?,
            action: Action::Adopt,
        };
        let (files, restored) = self.adopt(&header).ok()?;
        // A restore can return to the exact bytes already on this device.
        // Acknowledge it once so the next edit starts after the restore.
        let imported = self.heads[writer].kind == Action::Import && self.observed(&header.parent);
        (restored || imported || !files.is_empty()).then_some((header, files))
    }

    // A tab can inherit unpublished files from another tab. Only a live
    // revision or its installation on a writer replaces the entire view.
    fn since_install(&self, tip: &str) -> impl Iterator<Item = (&str, &Entry)> {
        self.path(tip)
            .take_while(|(_, e)| e.header.branch != self.live && e.header.action != Action::Adopt)
    }

    fn adopt(&self, h: &Header) -> Result<(Files, bool), &'static str> {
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
        let mut restored = false;
        let published = self.path(&h.source).take_while(|(id, _)| *id != live);
        for (id, entry) in self.since_install(&h.parent).chain(published) {
            restored |= self.restored.contains_key(id);
            for key in entry.files.keys() {
                files.entry(key.clone()).or_insert_with(|| File {
                    value: self.version(&h.source, key),
                    from_source: true,
                    appended: false,
                });
            }
        }
        files.retain(|key, file| file.value != self.version(&h.parent, key));
        Ok((files, restored))
    }

    // A new placement may bring its own file. An existing one can be
    // reused only if every version still refers to the same image bytes.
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

    // A merge refers to the frozen draft. Peers derive the same file links
    // from its ancestry, so an unchanged photo never needs a second upload.
    fn integrate(
        &self,
        parent: &str,
        source: &str,
        files: &mut Files,
        proposal: bool,
        verified: Option<&Changes>,
    ) -> Result<Vec<String>, &'static str> {
        let base = self.merge_base(source)?;
        if base == source {
            return Err(STALE);
        }
        // Keep an annotation with its original PDF or EPUB. The
        // source and the annotated page have different file keys.
        if proposal && !self.same_sources(parent, source) {
            for (replacement, other) in [(parent, source), (source, parent)] {
                if !self.same_sources(replacement, &base)
                    && self.latest_since(other, &base).iter().any(|(key, file)| {
                        crate::catalogue::uuid(page(key))
                            && file.value != self.version(&base, key)
                            && file.value != self.version(replacement, key)
                    })
                {
                    return Err(OVERLAP);
                }
            }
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
        let mut overlaps = Vec::new();
        let mut excluded = BTreeSet::new();
        let mut restored = BTreeSet::new();
        for (tip, stop) in [(source, start), (parent, fork)] {
            for (id, entry) in self.path(tip).take_while(|(id, _)| *id != stop) {
                // A writer may continue editing its own restore before
                // adopting the merge that published it.
                if proposal
                    && entry.header.action == Action::Merge
                    && self.entries[&entry.header.source].header.branch
                        != self.entries[source].header.branch
                {
                    if let Some(pages) = self.restored.get(id) {
                        excluded.extend(pages.iter().map(String::as_str));
                        restored.extend(pages.iter().map(String::as_str));
                    }
                }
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
                            && (entry.header.branch == self.live
                                || !proposal
                                || self.entries.get_index_of(id) > self.entries.get_index_of(&base))
                    {
                        excluded.insert(page(key));
                    }
                    if entry.header.action == Action::Restore && entry.header.branch == self.live {
                        restored.insert(page(key));
                    }
                }
            }
        }
        // Old receipts replay exactly. New resolutions can only name
        // files the draft changed, even within a single page.
        let check = proposal && !files.is_empty();
        // prepare checks the base and source used by resolve_catalogue.
        // Its result may carry a verified cursor from the other editor.
        if check && files.get("content").is_some_and(|f| f.value.is_none()) {
            return Err("A merge cannot replace the catalogue");
        }
        // The only extra metadata allowed is the verified page-slot change.
        let remapped = files.contains_key("content") && verified.is_some_and(|c| c.4);
        let verified = |group: &str| {
            verified
                .and_then(|c| c.2.get(group))
                .is_some_and(|(p, s)| p == parent && s == source)
        };
        for key in files.keys() {
            let group = groups.get(page(key)).ok_or(INVALID)?;
            if check
                && !group.contains(key)
                && !(key == "metadata" && remapped)
                && !(matches!(key.strip_prefix(page(key)), Some("/ink" | "/overlay"))
                    && verified(page(key)))
            {
                return Err(INVALID);
            }
        }
        let replica = check && self.is_replica(&self.entries[source].header.branch);
        let mirror = self.observed(source);
        let mut published = None;
        for (group, keys) in groups {
            if group == "archive" {
                return Err("Archived history cannot replace a live page");
            }
            let explicit = files.keys().any(|k| page(k) == group);
            // A replica can draw a pen and Undo it offline while stock
            // publishes the intermediate page. Even a zero net change
            // needs to reconcile both ink and its browser objects.
            let undo = self.heads[&self.entries[source].header.branch].kind == Action::Replica
                && keys.iter().any(|key| {
                    if !native_ink(key)
                        || !replaced.contains(key)
                        || !(proposal || files.contains_key(*key))
                    {
                        return false;
                    }
                    let prior = self.version(&base, key);
                    prior.is_some()
                        && prior == self.version(source, key)
                        && prior != self.version(parent, key)
                        && self.observed_ink(parent, fork, key)
                });
            // An overlay owns native strokes. If one changes independently,
            // resolve the pair once, including an ink-only edit on a tablet.
            let projected = proposal
                && crate::catalogue::uuid(group)
                && self.projected_change(&base, parent, source, group, undo);
            if projected {
                if restored.contains(group) {
                    return Err(RESTORED);
                }
                if excluded.contains(group)
                    && (mirror
                        || keys
                            .iter()
                            .any(|key| self.version(&base, key) != self.version(parent, key)))
                {
                    return Err(OVERLAP);
                }
                if !verified(group) {
                    overlaps.push(format!("{group}/ink"));
                }
            }
            let mut resolved = explicit || projected;
            // A validated rename or move is independent of the page list.
            let layout = group.is_empty()
                && keys
                    .iter()
                    .all(|k| matches!(k.as_str(), "metadata" | "content"));
            let mut catalogue_only = group.is_empty();
            // Keys sort ink before overlay. An overlay resolution is valid
            // only alongside a three-way merge of that same page's ink.
            let mut can_resolve = false;
            let (mut edited, mut drafted, mut different) = (projected, projected, false);
            for key in keys {
                if projected && matches!(key.strip_prefix(group), Some("/ink" | "/overlay")) {
                    continue;
                }
                let prior = self.version(&base, key);
                let local = self.version(parent, key);
                let incoming = self.version(source, key);
                if prior != local || prior != incoming {
                    catalogue_only &= matches!(key.as_str(), "metadata" | "content")
                        && (prior == local || prior == incoming);
                }
                // Check native moves and catalogues even on a quiet live
                // branch. A previous destination may already have come and gone.
                let observed = (mirror && native_ink(key)
                    || proposal && matches!(key.as_str(), "metadata" | "content"))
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
                        || !group.is_empty() && !excluded.contains(group)
                        || observed && key == "metadata" && prior == local)
                        && (prior.is_some() || self.sparse(&base, key))
                        && local.is_some()
                        && incoming.is_some()
                        && (prior != local || observed)
                        && diverged;
                }
                // A mirror may send an old photo even after adopting the
                // replacement. Record an explicit decision to keep the live
                // bytes. Older receipts still replay their original decision.
                let candidate = proposal
                    && mirror
                    && diverged
                    && prior == local
                    && !observed
                    && !restored.contains(group);
                let image = candidate && photo(key) && local.is_some() && incoming.is_some();
                let mut duplicate = false;
                if image || candidate && self.restored.values().any(|p| p.contains(group)) {
                    let mut restored_after = false;
                    for &id in published
                        .get_or_insert_with(|| self.published(parent))
                        .iter()
                        .rev()
                    {
                        if self.entries[id]
                            .files
                            .get(key)
                            .is_some_and(|f| f.value == incoming)
                        {
                            if restored_after {
                                return Err(RESTORED);
                            }
                            duplicate = image;
                        }
                        restored_after |= self.restored.get(id).is_some_and(|p| p.contains(group));
                    }
                }
                if duplicate {
                    resolved = true;
                    edited = true;
                    if let Some(result) = files.get(key) {
                        if result.value != local {
                            return Err(INVALID);
                        }
                    } else {
                        overlaps.push(key.clone());
                    }
                    continue;
                }
                if let Some(result) = files.get_mut(key) {
                    if remapped && key == "metadata" && !diverged && result.value.is_some() {
                        continue;
                    }
                    if check && !diverged {
                        return Err(INVALID);
                    }
                    if (replica || check && matches!(key.as_str(), "metadata" | "content"))
                        && (!can_resolve || prior == local && !observed || result.value.is_none())
                    {
                        return Err(INVALID);
                    }
                    if observed
                        && key == "metadata"
                        && result.value != local
                        && self.replayed_metadata(parent, source)
                    {
                        return Err(OVERLAP);
                    }
                    // A byte-identical resolution can reuse the source's
                    // verified checkpoint rather than replaying both paths.
                    if observed && native_ink(key) && incoming == result.value {
                        result.from_source = true;
                    }
                    continue;
                }
                if !diverged {
                    continue;
                }
                if proposal && incoming.is_none() && (native_ink(key) || key == "content") {
                    return Err(OVERLAP);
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
                        && native_ink(key)
                        && self
                            .path(parent)
                            .any(|(_, e)| e.files.get(key).is_some_and(|f| f.value == incoming))
                    {
                        resolved = true;
                        continue;
                    }
                    overlaps.push(key.clone());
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
            if resolved && !drafted || check && explicit && !edited && !restored.contains(group) {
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
        Ok(overlaps)
    }

    // A merge may publish several offline saves. Walk each replica only up
    // to the exact tip accepted by that merge, in live publication order.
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

    // An older writer could change ink without checking inherited
    // browser objects. Keep those raw inputs in trace, including across
    // later photo-only saves. Restore the repaired version in the merge.
    fn raw_projection(&self, id: &str, group: &str) -> bool {
        let overlay = format!("{group}/overlay");
        let ink = format!("{group}/ink");
        for (_, entry) in self.path(id) {
            if entry.header.branch == self.live
                || matches!(entry.header.action, Action::Adopt | Action::Restore)
                || entry.files.contains_key(&overlay)
            {
                return false;
            }
            if entry.files.contains_key(&ink) {
                return self.version(&entry.header.parent, &overlay).is_some();
            }
        }
        false
    }

    fn can_restore(
        &self,
        parent: &str,
        source: &str,
        pages: &BTreeSet<&str>,
        proposal: bool,
    ) -> bool {
        if proposal && pages.iter().any(|g| self.raw_projection(source, g)) {
            return false;
        }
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
        let mut changes = Changes::new();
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

    fn check_writes(
        &self,
        changes: &Changes,
        restore: Option<(&str, &str)>,
    ) -> Result<(), &'static str> {
        if let Some((parent, source)) = restore {
            // A page restore can't rewind a catalogue or an API receipt.
            // Older, page-only journals have no catalogue or UUID prefix.
            let notebook = self.version(parent, "content").is_some()
                || self.version(source, "content").is_some();
            if changes.0.iter().any(|(key, _)| {
                if notebook {
                    !crate::catalogue::uuid(page(key))
                } else {
                    key.starts_with("api/")
                        || matches!(
                            source::logical(key),
                            "directory" | "metadata" | "pdf" | "epub" | "pagedata"
                        )
                }
            }) {
                return Err(STALE);
            }
        }
        if changes
            .0
            .iter()
            .any(|(key, patch)| patch.after.is_none() && native_ink(key))
        {
            return Err("No saved page at this revision");
        }
        Ok(())
    }

    fn check_background<'a>(
        &self,
        prior: &str,
        current: &str,
        before: Option<Vec<u8>>,
        after: Option<Vec<u8>>,
        pages: impl Iterator<Item = &'a str>,
    ) -> Result<(), &'static str> {
        if hash(before.as_deref()) != self.version(prior, "content")
            || hash(after.as_deref()) != self.version(current, "content")
        {
            return Err(INVALID);
        }
        crate::catalogue::same_background(&before.ok_or(INVALID)?, &after.ok_or(INVALID)?, pages)
    }

    fn validate(&self, packet: &Packet, proposal: bool) -> Result<Files, &'static str> {
        let files = self.project(packet, proposal)?;
        self.check_sources(&packet.header, &files, proposal)?;
        Ok(files)
    }

    fn project(
        &self,
        Packet { header: h, changes }: &Packet,
        proposal: bool,
    ) -> Result<Files, &'static str> {
        if !identifier(&h.branch, 32) {
            return Err(INVALID);
        }
        let live = h.branch == self.live;
        // A previously accepted merge and retirement can arrive in either order.
        if self.retirement(&h.branch).is_some()
            || matches!(h.action, Action::Restore | Action::Adopt)
                && self.heads.get(&h.branch).is_some_and(|b| b.name.is_some())
            || proposal && self.retired_source(h).is_some()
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
                    && self.draft_name(&h.branch).is_some()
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
            return Ok(self.adopt(h)?.0);
        }
        if !changes.0.is_sorted_by(|a, b| a.0 < b.0) {
            return Err(INVALID);
        }
        if proposal {
            self.check_writes(changes, h.restore())?;
        }
        if h.action == Action::Restore {
            let pages: BTreeSet<_> = changes.0.iter().map(|(k, _)| page(k)).collect();
            let expected = self.restore_files(&h.parent, &h.source, &pages);
            if !self.can_restore(&h.parent, &h.source, &pages, proposal)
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
        if h.action == Action::Merge
            && !self
                .integrate(&h.parent, &h.source, &mut files, proposal, Some(changes))?
                .is_empty()
        {
            return Err(OVERLAP);
        }
        Ok(files)
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
impl History {
    #[cfg_attr(target_arch = "wasm32", wasm_bindgen(constructor))]
    pub fn new(vault: Vault) -> Self {
        Self {
            vault,
            rotations: vec![],
            entries: IndexMap::new(),
            heads: BTreeMap::new(),
            parts: BTreeMap::new(),
            confirmed: BTreeMap::new(),
            receipt: None,
            opening_pdf: false,
            pdf_pieces: BTreeMap::new(),
            restored: BTreeMap::new(),
            live: String::new(),
        }
    }

    pub fn contains(&self, id: &str) -> bool {
        self.entries.contains_key(id)
    }

    // A notebook key and a directory key can never open the same journal.
    pub fn directory_head(&self, pin: &str) -> Option<String> {
        let head = self.live_head(&hex::encode(self.vault.scope))?;
        (self.is_confirmed(&head)
            && self.on_branch(&self.live, pin)
            && self.entries.values().all(|e| {
                if e.header.branch != self.live {
                    return false;
                }
                let directory = e.files.get("directory").is_some_and(|f| f.value.is_some());
                let templates = e
                    .files
                    .get("templates")
                    .and_then(|f| f.value)
                    .is_some_and(|v| v.len as usize <= crate::directory::TEMPLATE_LIMIT);
                match e.header.action {
                    Action::Rotate => e.files.is_empty() || directory && e.files.len() == 1,
                    // An imported library can carry its paper from the first revision.
                    Action::Edit if e.parent.is_none() => {
                        directory && (e.files.len() == 1 || e.files.len() == 2 && templates)
                    }
                    Action::Edit => e.files.len() == 1 && (directory || templates),
                    _ => false,
                }
            }))
        .then_some(head)
    }

    // Every branch advances linearly, so all of its accepted revisions are
    // ancestors of the current tip. A draft receipt cannot pin a live page.
    pub fn live_contains(&self, branch: &str, id: &str) -> bool {
        self.current_key() && branch == self.live && self.on_branch(branch, id)
    }

    /// Live saves form one chain. Insertion order is valid only within it.
    pub fn live_range(&self, branch: &str, first: &str, last: &str) -> bool {
        self.live_contains(branch, first)
            && self.live_contains(branch, last)
            && self.entries.get_index_of(first) <= self.entries.get_index_of(last)
    }

    /// Only inspect saves that touched this file, even after a field
    /// changed back to the value the caller originally read.
    pub fn file_versions(
        &self,
        tip: &str,
        stop: &str,
        key: &str,
    ) -> Result<Vec<String>, &'static str> {
        if !self.live_range(&self.live, stop, tip)
            || !self.is_confirmed(tip)
            || !self.is_confirmed(stop)
        {
            return Err(STALE);
        }
        Ok(self
            .file_saves_since(tip, stop, key)
            .map(str::to_owned)
            .collect())
    }

    pub fn on_branch(&self, branch: &str, id: &str) -> bool {
        self.revision(id).is_some_and(|e| e.header.branch == branch)
    }

    pub fn head(&self, branch: &str) -> Option<String> {
        self.tip(branch).filter(|_| self.current_key()).cloned()
    }

    // Merging and adopting are both durable, even after a live restore.
    pub fn merge_base(&self, source: &str) -> Result<String, &'static str> {
        self.base_at(source, self.tip(&self.live).ok_or(STALE)?)
    }

    // Without a version, an older stock file can replay a name or parent
    // the tablet has already replaced. Accept the receipt, keep live bytes.
    fn replayed_metadata(&self, parent: &str, source: &str) -> bool {
        let Some(value) = self
            .version(source, "metadata")
            .filter(|_| self.observed(source))
        else {
            return false;
        };
        self.published(parent).into_iter().rev().any(|id| {
            self.entries[id]
                .files
                .get("metadata")
                .is_some_and(|f| f.value == Some(value))
        })
    }

    /// Find moves and renames that changed back before an offline writer
    /// reconnected. Stop at its last adoption or accepted merge.
    pub fn intervening_listings(
        &self,
        parent: &str,
        source: &str,
    ) -> Result<Vec<String>, &'static str> {
        let (start, fork) = self.origin(source)?;
        let base = self.base_at(source, parent)?;
        let mut ids = Vec::new();
        for (id, entry) in self.path(parent).take_while(|(id, _)| *id != fork) {
            if id != parent && entry.files.contains_key("metadata") {
                ids.push(id.to_owned());
            }
            let h = &entry.header;
            if start != base && h.action == Action::Merge && h.source == base {
                break;
            }
        }
        Ok(ids)
    }

    // A prior merge can include edits the writer has never seen. Only
    // infer an Undo on the live side if it actually had the writer's page.
    pub fn shared_page(&self, base: &str, key: &str) -> bool {
        let Some(entry) = self.revision(base) else {
            return false;
        };
        if entry.header.branch == self.live || entry.header.action == Action::Adopt {
            return true;
        }
        let Some(tip) = self.tip(&self.live) else {
            return false;
        };
        self.path(tip)
            .find(|(_, e)| e.header.action == Action::Merge && e.header.source == base)
            .is_some_and(|(id, _)| self.version(id, key) == self.version(base, key))
    }

    pub fn needs_merge(&self, source: &str) -> Result<bool, &'static str> {
        let tip = self.entries.get(source).ok_or(STALE)?;
        Ok(self.retirement(&tip.header.branch).is_none()
            && !(tip.header.action.fork() && tip.files.is_empty())
            && self.merge_base(source)? != source)
    }

    pub fn adoption_target(&self, writer: &str) -> Option<String> {
        self.adoption(writer).map(|(h, _)| h.source)
    }

    pub fn draft_name(&self, branch: &str) -> Option<String> {
        self.heads.get(branch)?.name.clone()
    }

    pub fn forks(&self) -> Vec<String> {
        self.heads
            .iter()
            // Keep a queued retirement discoverable until its receipt arrives.
            .filter(|(id, b)| {
                b.kind == Action::Fork
                    && self
                        .retirement(id)
                        .is_none_or(|tip| !self.is_confirmed(tip))
            })
            .map(|(id, _)| id.clone())
            .collect()
    }

    pub fn observed(&self, source: &str) -> bool {
        self.entries
            .get(source)
            .and_then(|e| self.heads.get(&e.header.branch))
            .is_some_and(|b| match b.kind {
                Action::Mirror => true,
                Action::Import => self.origin(source).is_ok_and(|(start, live)| start == live),
                _ => false,
            })
    }

    /// An adopted page stops being the writer's base, but an older copy
    /// can still arrive from another tablet. Check only live versions that
    /// were replaced, skipping intervening strokes appended to the file.
    pub fn undo_bases(&self, parent: &str, source: &str, key: &str) -> Vec<String> {
        if !self.observed(source) {
            return Vec::new();
        }
        let mut seen = BTreeSet::new();
        let mut replaced = BTreeSet::new();
        let mut check = |id: &str, entry: &Entry| {
            let f = entry.files.get(key)?;
            let branch = &entry.header.branch;
            let check = replaced.remove(branch);
            if !f.appended {
                replaced.insert(branch.clone());
            }
            let value = f.value?;
            (check && seen.insert(value.digest)).then(|| id.to_owned())
        };
        // A replica can draw and Undo entirely inside one offline suffix.
        // Omission on an observed copy alone does not prove Undo. A restore
        // also fences the intermediate observations an earlier merge published.
        let restored = self.restored.values().any(|p| p.contains(page(key)));
        self.published(parent)
            .into_iter()
            .rev()
            .filter(|id| restored || !self.observed(id))
            .filter_map(|id| check(id, &self.entries[id]))
            .collect()
    }

    pub fn is_replica(&self, branch: &str) -> bool {
        self.heads.get(branch).is_some_and(|b| b.kind.replica())
    }

    pub fn replica_tips(&self) -> Result<Vec<String>, &'static str> {
        let mut tips = Vec::new();
        for b in self.heads.values() {
            if b.kind.replica() && self.needs_merge(&b.tip)? {
                let depth = self
                    .since_install(&b.tip)
                    .filter(|(_, e)| e.header.action == Action::Replica)
                    .count();
                tips.push((depth, b.tip.clone()));
            }
        }
        tips.sort_unstable();
        Ok(tips.into_iter().map(|(_, id)| id).collect())
    }

    /// A catalogue can retire a page without deleting its native file.
    /// Request the catalogue and, for a concurrent move, the base and
    /// metadata revision. Unrelated edits need no file reads.
    pub fn check_pages(
        &self,
        parent: &str,
        source: &str,
        content: Option<Vec<u8>>,
        original: Option<Vec<u8>>,
    ) -> Result<Vec<String>, &'static str> {
        if !self.on_branch(&self.live, parent) {
            return Err(STALE);
        }
        let base = self.base_at(source, parent)?;
        let local = self.version(parent, "content");
        let incoming = self.version(source, "content");
        let prior = self.version(&base, "content");
        // A retired page can still have bytes in history. Check all edits
        // against the active list, including changes to existing files.
        let changed = |tip: &str, other: &str| {
            self.latest_since(tip, &base)
                .into_iter()
                .filter_map(|(key, file)| {
                    let id = crate::catalogue::named_page(key).unwrap_or_else(|| page(key));
                    (crate::catalogue::uuid(id)
                        && file.value != self.version(&base, key)
                        && file.value != self.version(other, key))
                    .then_some(id)
                })
                .collect::<BTreeSet<_>>()
        };
        let listed = |bytes: &[u8], mut required: BTreeSet<&str>| {
            if !required.is_empty() {
                for id in crate::catalogue::document_pages(bytes).map_err(|_| OVERLAP)? {
                    required.remove(id.as_str());
                }
            }
            required.is_empty().then_some(()).ok_or(OVERLAP)
        };
        // Page-only histories may receive their first catalogue from either
        // side. All changes must fit the sole list we can publish.
        if local == incoming || prior.is_none() && (local.is_none() || incoming.is_none()) {
            let Some(expected) = local.or(incoming) else {
                return Ok(vec![]);
            };
            let mut required = changed(source, parent);
            if prior.is_none() {
                required.extend(changed(parent, source));
            }
            if required.is_empty() {
                return Ok(vec![]);
            }
            let Some(bytes) = content else {
                let id = if local.is_some() { parent } else { source };
                return Ok(vec![id.to_owned()]);
            };
            if hash(Some(&bytes)) != Some(expected) {
                return Err(STALE);
            }
            listed(&bytes, required)?;
            return Ok(vec![]);
        }
        let (catalogue, edits, compared) = if local == prior {
            (source, parent, base.as_str())
        } else if incoming == prior {
            (parent, source, base.as_str())
        } else {
            // resolve_catalogue verifies against the common base which
            // writer changed structure. Check page membership on both
            // sides here, including retirement and newly required ink.
            let Some(bytes) = content.as_ref() else {
                return Ok(vec![source.to_owned(), parent.to_owned()]);
            };
            let live = original.as_deref().ok_or(STALE)?;
            if hash(Some(bytes)) != incoming || hash(Some(live)) != local {
                return Err(OVERLAP);
            }
            if crate::catalogue::same_catalogue(live, bytes) {
                listed(bytes, changed(source, parent))?;
                return Ok(vec![]);
            }
            if crate::catalogue::check_catalogue(live, bytes).is_none() {
                if let Some([left, right]) = crate::catalogue::appends(live, bytes) {
                    // The writer can turn a page before it installs a join.
                    // Its previous tip must already have been published.
                    // resolve_catalogue then checks the exact view-only delta.
                    if !left.is_empty()
                        && right.is_empty()
                        && self.path(parent).any(|(_, e)| {
                            e.header.action == Action::Merge && e.header.source == base
                        })
                    {
                        crate::catalogue::same_background(
                            bytes,
                            live,
                            changed(source, parent).into_iter(),
                        )?;
                        return Ok(vec![]);
                    }
                    if !left.is_empty() && !right.is_empty() {
                        for (tip, peer, additions, content) in [
                            (source, parent, right, bytes.as_slice()),
                            (parent, source, left, live),
                        ] {
                            listed(content, changed(tip, peer))?;
                            for page in additions {
                                let ink = format!("{}/ink", page["id"].as_str().ok_or(OVERLAP)?);
                                if self.version(tip, &ink).is_none() || self.ever_saved(peer, &ink)
                                {
                                    return Err(OVERLAP);
                                }
                            }
                        }
                        return Ok(vec![]);
                    }
                }
                crate::catalogue::check_catalogue(bytes, live).ok_or(OVERLAP)?;
                crate::catalogue::same_background(
                    bytes,
                    live,
                    changed(source, parent).into_iter(),
                )?;
                return Ok(vec![]);
            }
            (source, parent, parent)
        };
        let required = changed(edits, catalogue);
        // The companion can install an added notebook page only if this
        // merge also introduces its native file. Never reuse an orphan.
        let incoming_catalogue = catalogue == source && incoming.is_some();
        let Some(bytes) = content else {
            if self.version(edits, "metadata") != self.version(&base, "metadata")
                && self.version(catalogue, "metadata") == self.version(&base, "metadata")
            {
                // An old stock listing will be acknowledged unchanged. Check
                // the catalogue against the listing that will actually survive.
                let retained = if edits == source && self.replayed_metadata(parent, source) {
                    &base
                } else {
                    edits
                };
                return Ok(vec![
                    catalogue.to_owned(),
                    base.clone(),
                    retained.to_owned(),
                ]);
            }
            return Ok(if required.is_empty() && !incoming_catalogue {
                vec![]
            } else {
                vec![catalogue.to_owned(), base]
            });
        };
        if incoming_catalogue {
            let old = original.as_deref().ok_or(STALE)?;
            if hash(Some(old)) != self.version(compared, "content")
                || hash(Some(&bytes)) != incoming
            {
                return Err(STALE);
            }
            // A view with fewer author slots keeps the live catalogue.
            let changes = crate::catalogue::check_catalogue(old, &bytes)
                .or_else(|| crate::catalogue::same_catalogue(old, &bytes).then(Default::default))
                .ok_or(OVERLAP)?;
            for page in changes.added {
                let key = format!("{page}/ink");
                if self.version(parent, &key).is_some()
                    || self.version(&base, &key).is_some()
                    || self.version(source, &key).is_none()
                {
                    return Err(OVERLAP);
                }
            }
            let mut incoming_pages = changed(source, parent);
            incoming_pages.retain(|page| !changes.retired.contains(*page));
            listed(&bytes, incoming_pages)?;
        }
        if !required.is_empty() {
            self.check_background(
                compared,
                catalogue,
                original,
                Some(bytes),
                required.into_iter(),
            )?;
        }
        Ok(vec![])
    }

    /// A lost reply can be retried long after another edit or restore.
    /// Receipts share one encrypted key. Earlier values live in history.
    pub fn text_request(
        &self,
        tip: &str,
        base: &str,
        group: &str,
        receipt: &[u8],
    ) -> Result<Option<Vec<String>>, &'static str> {
        if !self.live_range(&self.live, base, tip)
            || !crate::catalogue::uuid(group)
            || receipt.len() != 32
        {
            return Err(STALE);
        }
        let expected = hash(Some(receipt));
        let mut restored = false;
        let mut check = vec![];
        for (id, entry) in self.path(tip).take_while(|(id, _)| *id != base) {
            if entry.header.action == Action::Edit
                && entry
                    .files
                    .get("api/text")
                    .is_some_and(|file| file.value == expected)
            {
                return Ok(None);
            }
            // A page can be retired and reintroduced under the same ID.
            // Inspect just the intervening changes to paper and page order.
            if id != tip
                && ["content", "pdf", "pdf.parts", "epub", "epub.parts"]
                    .iter()
                    .any(|k| entry.files.contains_key(*k))
            {
                check.push(id.to_owned());
            }
            restored |= self
                .restored
                .get(id)
                .is_some_and(|pages| pages.contains(group));
        }
        if restored {
            return Err(STALE);
        }
        Ok(Some(check))
    }

    pub fn ever_saved(&self, tip: &str, key: &str) -> bool {
        self.file_saves_since(tip, ROOT, key).next().is_some()
    }

    /// Acknowledge exact replays by hash. Return the files that need bytes.
    pub fn merge_inputs(
        &self,
        parent: &str,
        source: &str,
        changes: &mut Changes,
    ) -> Result<Vec<String>, &'static str> {
        if self.tip(&self.live).map(String::as_str) != Some(parent) || !changes.is_empty() {
            return Err(STALE);
        }
        let mut inputs = Vec::new();
        for key in self.integrate(parent, source, &mut Files::new(), true, None)? {
            if photo(&key) || key == "metadata" && self.replayed_metadata(parent, source) {
                let live = self.version(parent, &key).ok_or(INVALID)?;
                changes.0.push((
                    key,
                    Patch {
                        before: Some(live),
                        after: Some(live),
                        prefix: live.len,
                        ..Patch::default()
                    },
                ));
            } else {
                inputs.push(key);
            }
        }
        // Resolve the reading clock before its page register. Catalogue
        // keys still precede ink, regardless of byte order.
        if inputs.first().is_some_and(|k| k == "content") {
            if inputs.get(1).is_some_and(|k| k == "metadata") {
                inputs.swap(0, 1);
            } else if !changes.0.iter().any(|(key, _)| key == "metadata")
                && [parent, source, &self.merge_base(source)?]
                    .iter()
                    .all(|id| self.version(id, "metadata").is_some())
            {
                // A joined page can move the live cursor even when the
                // incoming writer never changed metadata.
                inputs.insert(0, "metadata".into());
            }
        }
        changes.0.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        Ok(inputs)
    }

    /// Save this key privately before committing the change on the relay.
    pub fn next_key(&self, previous: &str) -> Result<String, &'static str> {
        let vault = Vault::from_hex(&self.live, previous)?;
        if !self.can_rotate()
            || vault.keys.len() > MAX_ROTATIONS
            || vault.keys.last().unwrap().id != self.vault.keys.last().unwrap().id
        {
            return Err(STALE);
        }
        Ok(format!(
            "{previous}.{}{}",
            hex::encode(self.frontier_digest()),
            hex::encode(random::<32>()?)
        ))
    }

    pub fn prepare_rotation(&self, key: &str, changes: Changes) -> Result<Vec<u8>, &'static str> {
        let vault = Vault::from_hex(&self.live, key)?;
        if !self.can_rotate()
            || vault.keys.len() != self.rotations.len() + 2
            || vault.keys[self.rotations.len()].id != self.vault.keys[self.rotations.len()].id
            || vault.keys[self.rotations.len() + 1].cut != self.frontier_digest()
        {
            return Err(STALE);
        }
        let header = Header {
            branch: self.live.clone(),
            parent: self.head(&self.live).ok_or(STALE)?,
            action: Action::Rotate,
            source: String::new(),
        };
        self.encode_with(&vault, Packet { header, changes })
            .map(|p| p.0)
    }

    // For an older page save, matching source files are insufficient. A
    // catalogue edit can redirect the same page ID to a different sheet.
    pub fn check_restore(
        &self,
        parent: &str,
        source: &str,
        pages: Vec<String>,
        current: Option<Vec<u8>>,
        earlier: Option<Vec<u8>>,
    ) -> Result<(), &'static str> {
        if !pages.is_empty()
            && (!self.same_sources(parent, source)
                || (self.version(parent, "content").is_some()
                    || self.version(source, "content").is_some())
                    && self
                        .check_background(
                            source,
                            parent,
                            earlier,
                            current,
                            pages.iter().map(String::as_str),
                        )
                        .is_err())
        {
            return Err("Page background changed");
        }
        Ok(())
    }

    pub fn prepare_restore(
        &self,
        branch: String,
        parent: String,
        source: String,
        changes: Changes,
        current: Option<Vec<u8>>,
        earlier: Option<Vec<u8>>,
    ) -> Result<Vec<u8>, &'static str> {
        self.check_restore(&parent, &source, changes.restored_pages(), current, earlier)?;
        self.seal(Packet {
            header: Header {
                branch,
                parent,
                source,
                action: Action::Restore,
            },
            changes,
        })
    }

    pub fn prepare(
        &self,
        branch: String,
        parent: String,
        action: Action,
        source: String,
        changes: Changes,
    ) -> Result<Vec<u8>, &'static str> {
        if action == Action::Restore {
            return self.prepare_restore(branch, parent, source, changes, None, None);
        }
        // Only a decision computed on these exact inputs may override a
        // catalogue. The check is local. It adds nothing to stored packets.
        if action == Action::Merge && changes.index("content").is_ok() {
            let expected = self
                .version(&self.merge_base(&source)?, "content")
                .zip(self.version(&source, "content"));
            if expected.is_none() || changes.1 != expected {
                return Err("A merge cannot replace the catalogue");
            }
        }
        // The first stroke can finish after a pull. Keep the exact editor
        // parent and let validate() check the branch relationship.
        let live = self.tip(&self.live);
        if action == Action::Part
            || action == Action::Edit && !source.is_empty()
            || action == Action::Fork && live != Some(&parent)
            || action == Action::Adopt && live != Some(&source)
        {
            return Err(STALE);
        }
        self.seal(Packet {
            header: Header {
                branch,
                parent,
                action,
                source,
            },
            changes,
        })
    }

    /// Only a confirmed change can make a staged proposal impossible to
    /// publish. A missing response or an offline draft is insufficient.
    #[cfg(target_arch = "wasm32")]
    pub fn superseded(&self, id: &str, sealed: &[u8]) -> Result<bool, &'static str> {
        let h = decode(&self.vault, id, sealed)?.header;
        Ok(self.current_key()
            && !self.contains(id)
            && (self.vault.generation(sealed)? < self.rotations.len()
                || self
                    .retired_source(&h)
                    .is_some_and(|tip| self.is_confirmed(tip))
                || self
                    .tip(&h.branch)
                    .is_some_and(|tip| *tip != h.parent && self.is_confirmed(tip))))
    }

    /// Derive routing from the authenticated packet even for an offline retry.
    pub fn routing(
        &self,
        id: &str,
        sealed: &[u8],
        proposal: bool,
    ) -> Result<Vec<String>, &'static str> {
        let mut packet = decode(&self.vault, id, sealed)?;
        if proposal {
            if !self.current_key()
                || packet.header.action == Action::Rotate
                || self.vault.generation(sealed)? != self.rotations.len()
            {
                return Err(STALE);
            }
            // Indexed drafts have already advanced their branch past the parent.
            if self.contains(id) && packet.header.action != Action::Merge {
                let h = &packet.header;
                self.check_writes(&packet.changes, h.restore())?;
            } else {
                // The seal covers both outputs and their parents. Rebuilding
                // a staged proposal must not run a second merge.
                let h = &packet.header;
                if h.action == Action::Merge {
                    packet.changes.4 = packet.changes.index("content").is_ok();
                    for (key, _) in &packet.changes.0 {
                        if let Some(group) = key.strip_suffix("/overlay") {
                            if packet.changes.index(&format!("{group}/ink")).is_ok() {
                                packet
                                    .changes
                                    .2
                                    .insert(group.into(), (h.parent.clone(), h.source.clone()));
                            }
                        }
                    }
                }
                self.validate(&packet, true)?;
            }
        }
        let h = packet.header;
        let mut route = vec![h.branch, h.parent];
        if proposal && h.action == Action::Merge {
            route.push(h.source);
        } else if proposal && h.action == Action::Restore {
            // Pending packets may have been staged by an older editor. Recheck
            // the paper locally at submission. Only branch and parent go out.
            let pages = packet.changes.restored_pages();
            if !pages.is_empty() {
                route.push(h.source);
                route.extend(pages);
            }
        }
        Ok(route)
    }

    pub fn ingest(
        &mut self,
        branch: &str,
        parent: &str,
        id: &str,
        sealed: &[u8],
    ) -> Result<(), &'static str> {
        if let Some((header, files)) = self.incoming(id, sealed, Some((branch, parent)), false)? {
            if header.action == Action::Rotate {
                return Err(STALE);
            }
            self.install(id, header, files);
        }
        Ok(())
    }

    /// A branch advances one packet at a time. Slot order is meaningful
    /// only within that branch, even when the local journal interleaves peers.
    pub fn is_confirmed(&self, id: &str) -> bool {
        self.entries.get_full(id).is_some_and(|(slot, _, e)| {
            self.confirmed
                .get(&e.header.branch)
                .is_some_and(|&tip| slot <= tip)
        })
    }

    /// One diagnostic row at a time. Only revision IDs are stable across clients.
    pub fn trace(&self, slot: usize) -> Option<String> {
        let (id, entry) = self.entries.get_index(slot)?;
        let h = &entry.header;
        let linked = matches!(h.action, Action::Merge | Action::Adopt | Action::Restore);
        Some(
            serde_json::json!({
                "revision": id, "branch": h.branch, "action": h.action,
                "parent": (h.parent != ROOT).then_some(&h.parent),
                "source": linked.then_some(&h.source),
                "confirmed": self.is_confirmed(id),
            })
            .to_string(),
        )
    }

    // A receipt authenticates all earlier revisions in that branch, including
    // drafts that have since been retired. Local pending packets don't count.
    pub fn covers_key(&self, key: &crate::RecoveryKey) -> bool {
        key.pins
            .as_ref()
            .is_none_or(|pins| self.matches_pins(pins, true))
    }

    pub fn frontier(&self) -> Vec<String> {
        self.confirmed
            .values()
            .map(|&slot| self.entries.get_index(slot).unwrap().0.clone())
            .collect()
    }

    pub fn receive(
        &mut self,
        branch: &str,
        parent: &str,
        id: &str,
        sealed: &[u8],
    ) -> Result<(), &'static str> {
        let incoming = self.incoming(id, sealed, Some((branch, parent)), true)?;
        self.apply_receipt(id, incoming);
        Ok(())
    }

    // An IndexedDB transaction may abort after validation. Don't advance
    // the in-memory frontier or expose a new head until it commits.
    pub fn stage_receipt(
        &mut self,
        branch: &str,
        parent: &str,
        id: &str,
        sealed: &[u8],
    ) -> Result<(), &'static str> {
        let incoming = self.incoming(id, sealed, Some((branch, parent)), true)?;
        self.receipt = Some((id.to_owned(), incoming));
        Ok(())
    }

    pub fn finish_receipt(&mut self, commit: bool) -> Result<(), &'static str> {
        let (id, incoming) = self.receipt.take().ok_or(STALE)?;
        if commit {
            self.apply_receipt(&id, incoming);
        } else {
            self.pdf_pieces.retain(|_, (packet, _)| *packet != id);
        }
        Ok(())
    }

    /// Can a canvas gesture follow this page onto another tab's revision?
    /// Crossing a writer is fine. Crossing a restore or replacing the paper
    /// requires preserving the gesture on its original branch.
    pub fn follows_page(&self, from: &str, to: &str, group: &str) -> bool {
        for (id, entry) in self.path(to) {
            if id == from {
                return true;
            }
            if self
                .restored
                .get(id)
                .is_some_and(|pages| pages.contains(group))
                || entry.files.keys().any(|key| {
                    matches!(
                        key.as_str(),
                        "content" | "pdf" | "pdf.parts" | "epub" | "epub.parts"
                    )
                })
            {
                break;
            }
        }
        false
    }

    /// Chronological first-parent revisions, excluding the supplied cursor.
    /// A cursor from an unrelated branch must never silently skip a change.
    pub fn revisions_since(
        &self,
        tip: &str,
        cursor: Option<String>,
    ) -> Result<Vec<String>, &'static str> {
        if self.revision(tip).is_none() {
            return Err(STALE);
        }
        let mut revisions = Vec::new();
        for (id, _) in self.path(tip) {
            if cursor.as_deref() == Some(id) {
                revisions.reverse();
                return Ok(revisions);
            }
            revisions.push(id.to_owned());
        }
        if cursor.is_some() {
            return Err(STALE);
        }
        revisions.reverse();
        Ok(revisions)
    }

    pub fn named_pages(&self, tip: &str) -> Vec<String> {
        self.keys(tip)
            .into_iter()
            .filter_map(crate::catalogue::named_page)
            .map(str::to_owned)
            .collect()
    }

    pub fn assets(&self, tip: &str, group: &str) -> Vec<String> {
        self.keys(tip)
            .into_iter()
            .filter_map(|key| {
                let (id, name) = key.split_once('/')?;
                (id == group && crate::catalogue::valid_asset_filename(name))
                    .then(|| name.to_owned())
            })
            .collect()
    }

    pub fn changed_keys(&self, revision: &str) -> Result<Vec<String>, &'static str> {
        Ok(source::keys(&self.revision(revision).ok_or(STALE)?.files))
    }

    pub fn page_versions(&self, tip: &str, group: &str) -> Result<Vec<String>, &'static str> {
        if self.revision(tip).is_none() || group.is_empty() || group.contains('/') {
            return Err(INVALID);
        }
        Ok(self
            .path(tip)
            .filter(|(_, e)| e.files.keys().any(|k| page(k) == group))
            .map(|(id, _)| id.to_owned())
            .collect())
    }

    /// Editor history includes the intermediate saves a merge incorporated.
    /// Keep the live ID when a merge just references the last writer state.
    pub fn page_saves(&self, tip: &str, group: &str) -> Result<Vec<String>, &'static str> {
        if !self.live_contains(&self.live, tip) || group.is_empty() || group.contains('/') {
            return Err(INVALID);
        }
        let mut branches = BTreeMap::new();
        let mut saves = Vec::new();
        let mut last = None;
        let mut writer_save = false;
        for id in self.published(tip) {
            let entry = &self.entries[id];
            let state = branches.entry(&entry.header.branch).or_insert_with(|| {
                self.latest_since(&entry.header.parent, ROOT)
                    .into_iter()
                    .filter(|(key, _)| page(key) == group)
                    .filter_map(|(key, file)| Some((key, file.value?)))
                    .collect::<BTreeMap<_, _>>()
            });
            let mut changed = false;
            for (key, file) in &entry.files {
                if page(key) != group {
                    continue;
                }
                changed = true;
                if let Some(value) = file.value {
                    state.insert(key, value);
                } else {
                    state.remove(key.as_str());
                }
            }
            let live = entry.header.branch == self.live;
            // An offline edit followed by an undo can leave the live merge
            // with no file changes. It still marks the current page.
            if entry.header.action == Action::Adopt
                || !(changed || live && writer_save)
                || self.raw_projection(id, group)
            {
                continue;
            }
            if last.as_ref() == Some(state) {
                // Preserve a live restore if another writer sends the same bytes.
                if !live || !writer_save {
                    continue;
                }
                saves.pop();
            }
            writer_save = !live;
            last = Some(state.clone());
            saves.push(id.to_owned());
        }
        saves.reverse();
        // The first annotation can share a save with a page turn. The
        // reader checks sheet membership and mapping in the two catalogues
        // before offering this live predecessor as an original sheet.
        if let Some(first) = saves.last() {
            let prior = self
                .path(first)
                .skip(1)
                .find(|(_, e)| e.header.branch == self.live);
            if let Some((prior, _)) = prior.filter(|(id, _)| {
                self.sparse(id, &format!("{group}/ink"))
                    && self.same_sources(id, first)
                    && !self.same_page(first, id, group)
            }) {
                saves.push(prior.into());
            }
        }
        Ok(saves)
    }

    /// A confirmed live restore is its own receipt, even after later edits.
    pub fn restore_receipt(
        &self,
        branch: &str,
        parent: &str,
        source: &str,
        group: &str,
    ) -> Option<String> {
        if !self.live_contains(branch, parent) || group.is_empty() {
            return None;
        }
        let (id, entry) = self
            .path(self.tip(branch)?)
            .find(|(_, e)| e.header.parent == parent)?;
        (entry.header.action == Action::Restore
            && entry.header.source == source
            && self.is_confirmed(id)
            && !entry.files.is_empty()
            && entry.files.keys().all(|key| page(key) == group))
        .then(|| id.to_owned())
    }

    pub fn restored_from(&self, id: &str) -> Option<String> {
        let entry = self.revision(id)?;
        (entry.header.action == Action::Restore).then(|| entry.header.source.clone())
    }

    pub fn same_page(&self, parent: &str, source: &str, group: &str) -> bool {
        if parent == source {
            return true;
        }
        // Restore materializes the implicit blank only on its target side.
        // Compare a sparse original and its materialized copy consistently
        // regardless of which version is open.
        let (from, to) = if self.sparse(parent, &format!("{group}/ink")) {
            (source, parent)
        } else {
            (parent, source)
        };
        self.restore_files(from, to, &BTreeSet::from([group]))
            .is_empty()
    }

    pub fn page_restore(
        &self,
        parent: &str,
        source: &str,
        group: &str,
    ) -> Result<Changes, &'static str> {
        let pages = BTreeSet::from([group]);
        if self.revision(parent).is_none()
            || group.is_empty()
            || group.contains('/')
            || !self.can_restore(parent, source, &pages, true)
        {
            return Err(STALE);
        }
        let changes = self.restore_files(parent, source, &pages);
        if changes.is_empty() {
            return Err(STALE);
        }
        self.check_writes(&changes, Some((parent, source)))?;
        Ok(changes)
    }

    pub fn source(&self, id: &str) -> Option<String> {
        self.entries
            .get(id)
            .map(|e| e.header.dependency().to_owned())
    }

    pub fn replay(&self, id: &str, key: &str) -> Result<Vec<String>, &'static str> {
        if !self.current_key() || self.revision(id).is_none() {
            return Err(STALE);
        }
        let mut path = Vec::new();
        let mut ancestors = self.path(id);
        while let Some((cursor, entry)) = ancestors.next() {
            if let Some(file) = entry.files.get(key) {
                if file.value.is_none() {
                    break;
                }
                if file.from_source {
                    ancestors = self.path(&entry.header.source);
                    continue;
                }
                path.push(cursor.to_owned());
            }
        }
        path.reverse();
        Ok(path)
    }

    pub fn opening_pdf(&mut self, enabled: bool) {
        self.opening_pdf = enabled;
    }

    pub fn take_pdf_piece(
        &mut self,
        tip: &str,
        key: &str,
    ) -> Result<Option<Vec<u8>>, &'static str> {
        let Some((id, bytes)) = self.pdf_pieces.remove(key) else {
            return Ok(None);
        };
        // Require the usual visible revision and key generation. A staged
        // packet, a different branch or a later delta cannot satisfy this.
        Ok((self.replay(tip, key)? == [id]).then_some(bytes))
    }

    pub fn reader(&self, tip: &str, key: &str) -> Result<Reader, &'static str> {
        let path = self.replay(tip, key)?;
        let boundary = path.len() / 16 * 16;
        let cache = if boundary > 0 {
            Some(self.cache_id(&path[0], key)?)
        } else {
            None
        };
        Ok(Reader {
            path,
            key: key.into(),
            cache,
            boundary,
            offset: 0,
            value: None,
        })
    }

    // A browser bookmark is local to this notebook and only valid while
    // the tablet still reports the same last-opened page and clock.
    pub fn seal_position(&self, hint: &str, page: &str) -> Result<Vec<u8>, &'static str> {
        self.vault
            .encrypt(Kind::Data, page.as_bytes(), &format!("position/{hint}"))
    }

    pub fn open_position(&self, hint: &str, sealed: &[u8]) -> Option<String> {
        let page = self
            .vault
            .decrypt(Kind::Data, sealed, &format!("position/{hint}"))
            .ok()?;
        String::from_utf8(page).ok()
    }

    // A cache is disposable. Only an exact version on the replay path can
    // substitute for the original packets, which remain available for history.
    pub fn cache_id(&self, id: &str, key: &str) -> Result<String, &'static str> {
        let entry = self.entries.get(id).ok_or(STALE)?;
        let slot = entry.files.keys().position(|k| k == key).ok_or(INVALID)?;
        Ok(format!("{id}-{slot}"))
    }

    pub fn checkpoint(&self, id: &str, key: &str, bytes: &[u8]) -> Result<Vec<u8>, &'static str> {
        self.verify_checkpoint(id, key, bytes)?;
        self.vault
            .encrypt(Kind::Data, bytes, &self.cache_id(id, key)?)
    }

    pub fn resume(&self, id: &str, key: &str, sealed: &[u8]) -> Result<Vec<u8>, &'static str> {
        if sealed.len() > LIMIT + self.vault.overhead() {
            return Err(INVALID);
        }
        let bytes = self
            .vault
            .decrypt(Kind::Data, sealed, &self.cache_id(id, key)?)?;
        self.verify_checkpoint(id, key, &bytes)?;
        Ok(bytes)
    }

    fn verify_checkpoint(&self, id: &str, key: &str, bytes: &[u8]) -> Result<(), &'static str> {
        let saved = self
            .entries
            .get(id)
            .and_then(|e| e.files.get(key))
            .and_then(|file| file.value);
        if !self.current_key() || bytes.len() > LIMIT || saved != hash(Some(bytes)) {
            return Err(INVALID);
        }
        Ok(())
    }

    pub fn apply(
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
}

/// A single replaceable checkpoint per file lineage. The offset is a hint.
/// The exact revision on this path must authenticate the checkpoint.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub struct Reader {
    path: Vec<String>,
    key: String,
    cache: Option<String>,
    boundary: usize,
    offset: usize,
    value: Option<Vec<u8>>,
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
impl Reader {
    pub fn cache_key(&self) -> Option<String> {
        self.cache.clone()
    }

    pub fn resume(&mut self, history: &History, cached: &[u8]) {
        if self.offset != 0 || cached.len() < 5 {
            return;
        }
        let offset = u32::from_le_bytes(cached[..4].try_into().unwrap()) as usize;
        if offset == 0 || offset > self.boundary || !offset.is_multiple_of(16) {
            return;
        }
        if let Ok(bytes) = history.resume(&self.path[offset - 1], &self.key, &cached[4..]) {
            self.value = Some(bytes);
            self.offset = offset;
        }
    }

    pub fn next_id(&self) -> Option<String> {
        self.path.get(self.offset).cloned()
    }

    pub fn step(
        &mut self,
        history: &History,
        packet: &[u8],
    ) -> Result<Option<Vec<u8>>, &'static str> {
        let id = self.path.get(self.offset).ok_or(STALE)?;
        self.value = history.apply(id, packet, &self.key, self.value.take())?;
        self.offset += 1;
        if self.offset == self.boundary {
            if let Some(value) = self
                .value
                .as_ref()
                .filter(|v| v.len() + 4 + history.vault.overhead() <= LIMIT)
            {
                if let Ok(mut bytes) = history.checkpoint(id, &self.key, value) {
                    bytes.splice(..0, (self.offset as u32).to_le_bytes());
                    return Ok(Some(bytes));
                }
            }
        }
        Ok(None)
    }

    pub fn finish(self) -> Result<Option<Vec<u8>>, &'static str> {
        if self.offset != self.path.len() {
            return Err(STALE);
        }
        Ok(self.value)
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

#[test]
fn retiring_a_draft_keeps_its_merge_and_encrypted_history() {
    let live = "01".repeat(16);
    let draft = "02".repeat(16);
    let vault = || Vault::new(&[1; 16], &[2; 32]).unwrap();
    let mut h = History::new(vault());
    let mut packets = Vec::new();
    let edit = |before: Option<u8>, after: u8| {
        let mut c = Changes::new();
        c.put("x/text".into(), before.map(|i| vec![i]), Some(vec![after]))
            .unwrap();
        c
    };
    let mut save = |h: &mut History, b: &str, p: &str, a: Action, s: &str, c: Changes| {
        let sealed = h.prepare(b.into(), p.into(), a, s.into(), c).unwrap();
        let id = Vault::id(&sealed);
        assert_eq!(h.routing(&id, &sealed, true).unwrap()[..2], [b, p]);
        h.receive(b, p, &id, &sealed).unwrap();
        packets.push((b.to_string(), p.to_string(), id.clone(), sealed));
        id
    };
    let base = save(&mut h, &live, "new", Action::Edit, "", edit(None, 1));
    let label = "Projet α";
    let name = save(&mut h, &draft, &base, Action::Fork, label, Changes::new());
    assert_eq!(h.source(&name).as_deref(), Some(""));
    assert!(!h.needs_merge(&name).unwrap());
    assert_eq!(h.draft_name(&draft).as_deref(), Some(label));
    let ink = save(&mut h, &draft, &name, Action::Edit, "", edit(Some(1), 2));
    let merged = save(&mut h, &live, &base, Action::Merge, &ink, Changes::new());
    let retired = save(&mut h, &draft, &ink, Action::Retire, "", Changes::new());
    assert_eq!(
        h.routing(&name, &packets[1].3, false).unwrap(),
        [draft.clone(), base.clone()]
    );
    assert_eq!(
        h.routing(&name, &packets[1].3, true).unwrap(),
        [draft.clone(), base.clone()]
    );
    assert!(h.forks().is_empty());
    assert!(h.frontier().contains(&retired));
    assert_eq!(h.merge_base(&ink).unwrap(), ink);
    assert_eq!(h.head(&live).unwrap(), merged);
    assert!(h
        .prepare(
            draft.clone(),
            retired.clone(),
            Action::Edit,
            String::new(),
            edit(Some(2), 3)
        )
        .is_err());
    assert!(h.next_key(&"02".repeat(32)).is_ok());
    let mut peer = History::new(vault());
    packets.swap(3, 4);
    for (b, p, id, s) in packets {
        peer.receive(&b, &p, &id, &s).unwrap();
    }
    assert!(peer.forks().is_empty());
    assert_eq!(peer.merge_base(&ink).unwrap(), ink);
    assert_eq!(peer.head(&live).unwrap(), merged);
}

#[test]
fn foreground_pdf_reads_consume_only_committed_whole_pieces_once() {
    let live = "01".repeat(16);
    let mut log = History::new(Vault::new(&[1; 16], &[2; 32]).unwrap());
    let mut changes = Changes::new();
    changes.put("pdf".into(), None, Some(vec![7; 128])).unwrap();
    let sealed = log
        .prepare(live.clone(), "new".into(), Action::Edit, "".into(), changes)
        .unwrap();
    let id = Vault::id(&sealed);
    log.opening_pdf(true);
    log.stage_receipt(&live, "new", &id, &sealed).unwrap();
    log.finish_receipt(false).unwrap();
    assert_eq!(log.take_pdf_piece(&id, "pdf").unwrap(), None);
    log.receive(&live, "new", &id, &sealed).unwrap();
    log.opening_pdf(false);
    assert_eq!(log.take_pdf_piece(&id, "pdf").unwrap(), Some(vec![7; 128]));
    assert_eq!(log.take_pdf_piece(&id, "pdf").unwrap(), None);
    let mut background = History::new(Vault::new(&[1; 16], &[2; 32]).unwrap());
    background.receive(&live, "new", &id, &sealed).unwrap();
    assert_eq!(background.take_pdf_piece(&id, "pdf").unwrap(), None);

    let mut updated = History::new(Vault::new(&[1; 16], &[2; 32]).unwrap());
    updated.opening_pdf(true);
    updated.receive(&live, "new", &id, &sealed).unwrap();
    let mut bytes = vec![7; 128];
    bytes[15] = 3;
    let mut edit = Changes::new();
    edit.put("pdf".into(), Some(vec![7; 128]), Some(bytes.clone()))
        .unwrap();
    let patch = updated
        .prepare(live.clone(), id.clone(), Action::Edit, "".into(), edit)
        .unwrap();
    let later = Vault::id(&patch);
    updated.receive(&live, &id, &later, &patch).unwrap();
    assert_eq!(updated.take_pdf_piece(&later, "pdf").unwrap(), None);
    let mut reader = updated.reader(&later, "pdf").unwrap();
    reader.step(&updated, &sealed).unwrap();
    reader.step(&updated, &patch).unwrap();
    assert_eq!(reader.finish().unwrap(), Some(bytes));
}
