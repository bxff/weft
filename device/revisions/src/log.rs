//! The notebook is the union of verified saves. Network order is irrelevant.
//! A stream has one counter per writer. Weft's counters are independent of
//! page author clocks, which may be sparse or shared through Connect.
use super::{identifier, ink, random, Kind, Vault, INVALID};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

mod agreement;
mod backups;
mod branch;
#[cfg(test)]
mod cache_tests;
mod checkpoint;
mod delta;
mod fields;
mod guest;
mod inventory;
mod restore;
mod timeline;
pub use agreement::{Agreement, Comparison};
#[cfg(all(unix, feature = "relay"))]
pub(crate) use checkpoint::PublicationSummary;
pub use timeline::{PageHistory, PageSave};

/// An immutable view of the bytes already held by the selected log entry.
/// A writer can let go of the journal lock without copying or reselecting it.
#[cfg(unix)]
pub struct FileView(Arc<delta::CacheRow>);

// Facts about one immutable export. Names tell us which assets to check,
// never that they exist or are still readable.
#[cfg(unix)]
pub(crate) struct PageExport {
    pub digest: [u8; 32],
    pub images: Vec<String>,
}

#[cfg(unix)]
impl FileView {
    pub fn bytes(&self) -> &[u8] {
        self.0
            .value
            .resident()
            .expect("only resident files have a view")
    }
}

/// Digest of a physical export. While the exact row is still resident,
/// a reader can compare against it without hashing that export again.
/// Waiting for the editor must never keep the page alive or force a copy.
#[cfg(unix)]
pub struct FileTarget {
    digest: String,
    row: std::sync::Weak<delta::CacheRow>,
}

#[cfg(unix)]
impl FileTarget {
    pub fn from_digest(digest: String) -> Self {
        Self {
            digest,
            row: std::sync::Weak::new(),
        }
    }

    pub(crate) fn for_export(digest: String, file: &FileView) -> Self {
        Self {
            digest,
            row: Arc::downgrade(&file.0),
        }
    }

    pub fn digest(&self) -> &str {
        &self.digest
    }

    pub fn into_digest(self) -> String {
        self.digest
    }

    pub fn resident(&self) -> Option<FileView> {
        self.row.upgrade().map(FileView)
    }
}
#[cfg(test)]
mod drawing_fixture;
mod paper;
mod shapes;
mod wire;
use delta::Change;
pub use inventory::{includes, missing, Clock, Have, Inventory, MAX_SEQ};
#[cfg(unix)]
pub(crate) use wire::Incoming;
pub use wire::{writer, Checkpoint, Objects, Package, Save};
#[cfg(all(test, unix, feature = "relay"))]
thread_local! {
    pub(crate) static ROUTES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

type R<T> = Result<T, &'static str>;
const MISSING: &str = "Missing encrypted object";
const UNREADABLE: &str = "Page needs an earlier edit or an updated reader";
const RESTORED_PAGE: &str = "Branch predates a restored page";
const HISTORY: &str = "Read the original saves for this version";
const REUSE: &str = "Writer reused a save number";
const RULES: u8 = 1;
const MAX_KEYS: usize = 131072;

fn key_ok(key: &str) -> bool {
    key.len() <= 512
        && key.split('/').all(|part| {
            !matches!(
                part,
                "" | "." | ".." | "__proto__" | "constructor" | "prototype"
            ) && part.len() <= 255
                && !part.contains(['\\', ':'])
                && !part.chars().any(char::is_control)
        })
}

/// The writer reservation for one save. Commit the counter and its
/// signed result together before exposing the save to a peer.
#[derive(Clone, Copy)]
pub struct WriteContext<'a> {
    pub seed: &'a [u8; 32],
    pub seq: u64,
    pub previous: Clock,
    pub now: u64,
    pub generation: u32,
}

impl<'a> WriteContext<'a> {
    pub fn new(seed: &'a [u8; 32], seq: u64, previous: Clock, now: u64, generation: u32) -> Self {
        Self {
            seed,
            seq,
            previous,
            now,
            generation,
        }
    }
}

type FileChange = (Option<Vec<u8>>, Option<Vec<u8>>);

#[derive(Clone, Copy)]
enum HeldInk {
    Orphan,
    Retained,
    Replacement,
}

#[derive(Default, Clone)]
pub struct Batch {
    entries: BTreeMap<String, FileChange>,
    // Both archive import and overlay reconciliation inspect native edits
    // before signing. Keep the verified delta instead of both full pages.
    captured_ink: BTreeMap<String, Change>,
    // Newly recovered archive selections and edits to their exact held bytes
    // use digest-checked replacements. Prior signed imports never opt in.
    held_ink: BTreeMap<String, HeldInk>,
    // Resolutions have to be written even when choosing the value that the
    // publishing client already sees.
    force: BTreeSet<String>,
    staged: Objects,
    observed_clock: Clock,
    // Kept only while preparing a signed projection.
    owner: Option<([u8; 32], [u8; 32])>,
    legacy: Vec<String>,
    pub(crate) named_draft: Option<String>,
    // A physical view may keep an older catalogue while a new page waits
    // for its assets. Never interpret a turn against the uninstalled order.
    pub(crate) reading_basis: Option<Vec<u8>>,
    migration: Option<([u8; 32], [u8; 32])>,
    inherited: Vec<Contribution>,
    layout_authors: Option<fields::Updates>,
    intent: Option<Intent>,
    fork: Option<Fork>,
}

impl Batch {
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
            && self.captured_ink.is_empty()
            && self.inherited.is_empty()
            && self.legacy.is_empty()
            && self.fork.is_none()
    }

    fn accepts(&self, key: &str) -> bool {
        key_ok(key)
            && self.entries.len() + self.captured_ink.len() < MAX_KEYS
            && !self.entries.contains_key(key)
            && !self.captured_ink.contains_key(key)
    }

    pub(crate) fn import_ink(&mut self, key: String, edit: ink::NativeChange) -> R<()> {
        if self.migration.is_none() || !key.ends_with("/ink") || !self.accepts(&key) {
            return Err(INVALID);
        }
        if !edit.is_empty() {
            self.captured_ink.insert(key, Change::Native(edit));
        }
        Ok(())
    }

    pub(crate) fn import_append(
        &mut self,
        key: String,
        before: &ink::NativeCheckpoint,
        bytes: &[u8],
        prefix: usize,
    ) -> R<()> {
        if self.migration.is_none() || !key.ends_with("/ink") || !self.accepts(&key) {
            return Err(INVALID);
        }
        let full = ink::archive_append(before, bytes, prefix).ok_or(INVALID)?;
        self.captured_ink.insert(
            key,
            Change::ArchiveAppend(
                before.normalized_hash(),
                prefix.try_into().map_err(|_| INVALID)?,
                full,
            ),
        );
        Ok(())
    }

    pub(crate) fn hold_ink(&mut self, key: &str, replacement: bool) -> R<()> {
        if self.migration.is_none() || !key.ends_with("/ink") || !self.accepts(key) {
            return Err(INVALID);
        }
        let held = if replacement {
            HeldInk::Replacement
        } else {
            HeldInk::Orphan
        };
        self.held_ink.insert(key.to_owned(), held);
        Ok(())
    }

    pub fn put(&mut self, key: String, before: Option<Vec<u8>>, after: Option<Vec<u8>>) -> R<()> {
        if !self.accepts(&key) || before.iter().chain(&after).any(|buf| buf.len() > 128 << 20) {
            return Err(INVALID);
        }
        if before != after {
            self.entries.insert(key, (before, after));
        }
        Ok(())
    }

    pub fn resolve(
        &mut self,
        key: String,
        before: Option<Vec<u8>>,
        after: Option<Vec<u8>>,
    ) -> R<()> {
        if !key_ok(&key)
            || key.ends_with("/ink")
            || self.entries.len() + self.captured_ink.len() >= MAX_KEYS
        {
            return Err(INVALID);
        }
        self.force.insert(key.clone());
        self.entries.insert(key, (before, after));
        Ok(())
    }

    pub(crate) fn import(&mut self, legacy: &str, branch: [u8; 32], salt: [u8; 32]) -> R<()> {
        self.migration = Some((branch, salt));
        if !identifier(legacy, 64) {
            return Err(INVALID);
        }
        self.legacy.push(legacy.to_owned());
        Ok(())
    }
}

/// Original rank is retained when forwarding work. Publication time controls
/// visibility in History. It cannot turn an older assignment into a newer one.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
struct Rank {
    clock: Clock,
    stream: String,
    writer: String,
    seq: u64,
}

impl Rank {
    fn in_set(&self, have: &[Have]) -> bool {
        includes(have, &self.writer, self.seq)
    }
    fn valid(&self) -> bool {
        identifier(&self.writer, 64)
            && identifier(&self.stream, 32)
            && (1..=MAX_SEQ).contains(&self.seq)
            && self.clock.0 <= MAX_SEQ
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Fork {
    pub stream: String,
    pub tag: String,
    pub have: Vec<Have>,
}

type Edits = BTreeMap<String, Change>;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
struct Contribution {
    at: Rank,
    commitment: String,
    edits: Edits,
}

// Include application receipts in the encrypted save, outside page files.
// Retries survive a reload or a reseal and never alter the rendered notebook.
#[derive(Clone, Serialize, Deserialize)]
enum Intent {
    Request([u8; 32]),
    Restore(Fork),
}

#[derive(Serialize, Deserialize)]
struct Body {
    rules: u8,
    observed: Vec<Have>,
    legacy: Vec<String>,
    named_draft: Option<String>,
    intent: Option<Intent>,
    fork: Option<Fork>,
    inherited: Vec<Contribution>,
    edits: Edits,
}

#[derive(Clone, Serialize, Deserialize)]
struct Receipt {
    id: String,
    kind: String,
    time: u64,
    seen: Vec<Have>,
    changed: Vec<String>,
    removed: Vec<String>,
    legacy: Vec<String>,
    named_draft: Option<String>,
    intent: Option<Intent>,
    signature: String,
    owner: Option<([u8; 32], [u8; 32])>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Located {
    // Empty for a pinned Main input, supplied separately from the draft.
    publications: BTreeSet<Rank>,
    data: Change,
    archive: bool,
    // A fork copies the selected edits without the Main receipts. Derive
    // their provenance again on checkpoint load, never trust a stored flag.
    #[serde(skip)]
    imported: Option<std::sync::Arc<[Have]>>,
    // A received assignment never changes. Only the parse result for
    // this exact signed target can be reused, never the digest checks.
    #[serde(skip)]
    checked_pen: std::cell::Cell<bool>,
}

type Path = BTreeMap<Rank, Located>;

#[derive(Clone, Default)]
struct PhotoMarkers {
    local: BTreeSet<String>,
    retained: BTreeMap<String, String>,
    evidence: BTreeSet<String>,
}

#[derive(Clone)]
pub struct Log {
    vault: Vault,
    index: inventory::Index,
    timeline: BTreeMap<Rank, Receipt>,
    ids: BTreeMap<String, Rank>,
    origins: BTreeMap<(String, String, u64), (Clock, String)>,
    paths: BTreeMap<String, Path>,
    remembered: BTreeMap<String, Vec<Have>>,
    point_groups: Option<timeline::PointGroups>,
    clock: Clock,
    fork: Option<(Rank, Fork)>,
    linked: Option<Vault>,
    archived: Vec<Have>,
    waiting: BTreeSet<Rank>,
    blocked: BTreeMap<(String, u64), Vec<Rank>>,
    removals: BTreeSet<Rank>,
    // Direct archive receipts only. Linked forks already start at
    // their frozen input, and summaries cannot contain a restart.
    restarts: BTreeMap<String, BTreeSet<Rank>>,
    assets: BTreeMap<[u8; 32], wire::Chunks>,
    // Older writers put large ink observations in external objects. Keep
    // verified retained scenes by content so each branch can prove its own
    // predecessor even when a later file arrived first.
    retained: BTreeMap<[u8; 32], std::sync::Arc<[u8]>>,
    // Private cache of exact frozen Main selections. This is never an
    // assignment and never enters a published draft or guest edit.
    linked_retained: BTreeMap<String, std::sync::Arc<[u8]>>,
    inherited_assets: BTreeSet<String>,
    prefix: Option<checkpoint::Prefix>,
    drawing: shapes::Cache,
    // Optional acceleration for packing and reading. Never serialized
    // into checkpoints or used as proof of receipt.
    anchor: wire::DrawingCache,
    cache: std::cell::RefCell<BTreeMap<String, Arc<delta::CacheRow>>>,
    previous: delta::PreviousPage,
    archive_cut: std::cell::RefCell<Option<delta::ArchiveCut>>,
    page_order: std::cell::OnceCell<std::sync::Arc<[String]>>,
    paper: std::cell::OnceCell<std::sync::Arc<paper::Scope>>,
    photos: std::cell::OnceCell<PhotoMarkers>,
    backup_proofs: backups::Proofs,
    backups: std::cell::OnceCell<BTreeMap<String, String>>,
}

impl Log {
    pub fn new(vault: Vault) -> Self {
        Self {
            vault,
            index: Default::default(),
            timeline: BTreeMap::new(),
            ids: BTreeMap::new(),
            origins: BTreeMap::new(),
            paths: BTreeMap::new(),
            remembered: BTreeMap::new(),
            point_groups: None,
            clock: (0, 0),
            fork: None,
            linked: None,
            archived: vec![],
            waiting: BTreeSet::new(),
            blocked: BTreeMap::new(),
            removals: BTreeSet::new(),
            restarts: BTreeMap::new(),
            prefix: None,
            assets: BTreeMap::new(),
            retained: BTreeMap::new(),
            linked_retained: BTreeMap::new(),
            backup_proofs: Default::default(),
            backups: Default::default(),
            inherited_assets: BTreeSet::new(),
            page_order: Default::default(),
            paper: Default::default(),
            photos: Default::default(),
            drawing: Default::default(),
            anchor: Default::default(),
            cache: Default::default(),
            previous: Default::default(),
            archive_cut: Default::default(),
        }
    }

    pub fn vault(&self) -> &Vault {
        &self.vault
    }

    /// The disk importer has verified the archive through its last rotation.
    /// Existing saves are still readable under the identical key prefix.
    #[cfg(all(unix, feature = "relay"))]
    pub(crate) fn adopt_verified_vault(&mut self, next: Vault) -> R<()> {
        if self.vault.scope != next.scope
            || self.vault.keys.len() > next.keys.len()
            || self
                .vault
                .keys
                .iter()
                .zip(&next.keys)
                .any(|(a, b)| a.id != b.id || a.cut != b.cut)
        {
            return Err(INVALID);
        }
        self.vault = next;
        Ok(())
    }
    pub fn scope(&self) -> String {
        hex::encode(self.vault.scope)
    }
    pub fn clock(&self) -> Clock {
        self.clock
    }
    pub fn generation(&self) -> u32 {
        (self.vault.keys.len() - 1) as u32
    }
    pub fn have(&self) -> Vec<Have> {
        self.index.have.clone()
    }
    pub fn tag(&self) -> String {
        self.index.tag(&self.scope(), None)
    }
    pub fn fingerprint(&self, have: &[Have]) -> R<String> {
        if have == self.index.have {
            return Ok(self.tag());
        }
        if !missing(have, &self.index.have)?.is_empty() {
            return Err(MISSING);
        }
        Ok(self.index.tag(&self.scope(), Some(have)))
    }
    pub fn contains(&self, id: &str) -> bool {
        self.ids.contains_key(id) || self.remembered.contains_key(id) || id == self.tag()
    }
    /// The final legacy alias names the whole source version. Earlier
    /// aliases can name incomplete parts of the same imported save.
    pub fn legacy_pin(&self, commitment: &str) -> Option<&str> {
        let received = self.receipt(commitment).ok()?;
        (received.id == commitment)
            .then(|| received.legacy.last().map(String::as_str))
            .flatten()
    }
    pub fn versions(&self) -> Vec<String> {
        self.timeline.values().map(|r| r.id.clone()).collect()
    }
    pub fn changed(&self, id: &str) -> R<Vec<String>> {
        Ok(self.receipt(id)?.changed.clone())
    }
    pub fn removed(&self, id: &str) -> R<Vec<String>> {
        Ok(self.receipt(id)?.removed.clone())
    }
    fn direct(&self, id: &str) -> bool {
        self.receipt(id).is_ok_and(|entry| entry.id == id)
    }
    fn receipt(&self, id: &str) -> R<&Receipt> {
        let key = self.ids.get(id).ok_or(MISSING)?;
        self.timeline.get(key).ok_or(MISSING)
    }

    pub fn pin(&mut self) -> String {
        let tag = self.tag();
        self.remembered.insert(tag.clone(), self.have());
        tag
    }
    pub fn selection(&self, version: &str) -> R<Vec<Have>> {
        if version.is_empty() {
            return Ok(self.have());
        }
        if let Some(held) = self.remembered.get(version) {
            return Ok(held.clone());
        }
        if let Some(rank) = self.ids.get(version) {
            let mut have = self.receipt(version)?.seen.clone();
            inventory::add(&mut have, &rank.writer, rank.seq);
            return Ok(have);
        }
        if version == self.tag() {
            return Ok(self.have());
        }
        Err(MISSING)
    }
    pub fn until(&mut self, id: &str) -> R<String> {
        let end = self.ids.get(id).ok_or(MISSING)?;
        let (have, tag) = self.index.through(&self.scope(), end);
        self.remembered.insert(tag.clone(), have);
        Ok(tag)
    }
    pub(crate) fn names_draft(&self, tag: &str) -> bool {
        self.receipt(tag).is_ok_and(|r| r.named_draft.is_some())
    }

    pub fn remember(&mut self, tag: &str, have: &[Have]) -> R<()> {
        if self.names_draft(tag) {
            if self.selection(tag)? != have || !missing(have, &self.index.have)?.is_empty() {
                return Err(INVALID);
            }
            return Ok(());
        }
        self.remember_fingerprint(tag, have)
    }

    // A draft and Main can cover identical saves but select different bytes.
    #[cfg(unix)]
    pub(crate) fn remember_inventory(&mut self, inventory: &Inventory) -> R<()> {
        if self.names_draft(&inventory.tag) {
            return Err(INVALID);
        }
        self.remember_fingerprint(&inventory.tag, &inventory.have)
    }

    fn remember_fingerprint(&mut self, tag: &str, have: &[Have]) -> R<()> {
        if self.fingerprint(have)? != tag {
            return Err(INVALID);
        }
        self.remembered.insert(tag.to_owned(), have.to_vec());
        Ok(())
    }

    pub fn prepare(&self, ctx: WriteContext<'_>, kind: &str, changes: Batch) -> R<Package> {
        self.prepare_at(ctx, kind, changes, &self.index.have)
    }

    pub fn prepare_at(
        &self,
        ctx: WriteContext<'_>,
        kind: &str,
        changes: Batch,
        observed: &[Have],
    ) -> R<Package> {
        self.capture(ctx, kind, changes, observed, false)?
            .ok_or(INVALID)
    }

    pub fn prepare_if_changed_at(
        &self,
        ctx: WriteContext<'_>,
        kind: &str,
        changes: Batch,
        observed: &[Have],
    ) -> R<Option<Package>> {
        self.capture(ctx, kind, changes, observed, true)
    }

    fn capture(
        &self,
        ctx: WriteContext<'_>,
        kind: &str,
        mut changes: Batch,
        observed: &[Have],
        skip_empty: bool,
    ) -> R<Option<Package>> {
        let WriteContext {
            seed,
            seq,
            previous,
            now,
            ..
        } = ctx;
        if kind.is_empty()
            || kind.len() > 40
            || !kind.bytes().all(|b| b.is_ascii_lowercase() || b == b'-')
            || !missing(observed, &self.index.have)?.is_empty()
        {
            return Err(INVALID);
        }
        let who = writer(seed);
        if !(1..=MAX_SEQ).contains(&seq)
            || self
                .index
                .have
                .iter()
                .any(|h| h.writer == who && h.ranges.last().is_some_and(|r| r.1 >= seq))
        {
            return Err(REUSE);
        }
        let source_clock = changes
            .inherited
            .iter()
            .map(|c| c.at.clock)
            .max()
            .unwrap_or_default();
        let (clock, origin, salt) = match changes.migration {
            Some((branch, salt)) if kind == "import" => {
                (inventory::tick(now, previous, (0, 0))?, Some(branch), salt)
            }
            None => (
                inventory::tick(
                    now,
                    previous,
                    self.clock.max(source_clock).max(changes.observed_clock),
                )?,
                None,
                random()?,
            ),
            _ => return Err(INVALID),
        };
        if changes.migration.is_none() {
            self.follow_lines(&mut changes, observed)?;
        }
        let reading = self.reading_page(&changes, observed);
        let mut objects = changes.staged;
        let mut edits = changes.captured_ink;
        for (key, (before, after)) in changes.entries {
            if let Some(mut change) = Change::capture(
                self,
                &key,
                before.as_deref(),
                after,
                changes.force.contains(&key),
                changes.held_ink.get(&key).copied(),
                &mut objects,
            )? {
                if let Change::Shapes(update) = &mut change {
                    if changes.migration.is_none() {
                        let prior = before.as_deref().filter(|_| changes.named_draft.is_none());
                        update.bind_recreations(self, &key, observed, prior)?;
                    }
                }
                if let Change::Fields(update) = &mut change {
                    if key == "metadata" {
                        update.reading = reading.clone();
                        update.bind_listing(self, observed, changes.named_draft.is_some());
                    }
                    update.validate(&self.scope(), &key)?;
                }
                edits.insert(key, change);
            }
        }
        if let Some(authors) = changes.layout_authors {
            if !authors.empty()
                && changes
                    .inherited
                    .iter()
                    .any(|c| c.edits.contains_key("content"))
            {
                // Slot declarations belong to this new publication. Do not
                // mutate a signed assignment under its original identity.
                match edits.get_mut("content") {
                    Some(Change::Fields(f)) => f.use_authors(&authors),
                    None => {
                        edits.insert("content".into(), Change::Fields(authors));
                    }
                    _ => return Err(UNREADABLE),
                }
            }
        }
        if skip_empty
            && edits.is_empty()
            && changes.legacy.is_empty()
            && changes.inherited.is_empty()
            && changes.fork.is_none()
        {
            return Ok(None);
        }
        if let Some((key, removals)) = changes.owner {
            changes.intent = Some(Intent::Request(guest::observation(
                &key,
                &removals,
                &self.scope(),
                &who,
                seq,
            )));
        }
        let mut body = Body {
            rules: RULES,
            intent: changes.intent,
            observed: observed.to_vec(),
            legacy: changes.legacy,
            named_draft: changes.named_draft,
            fork: changes.fork,
            inherited: changes.inherited,
            edits,
        };
        let data = wire::encode(&body)?;
        let digest = body.digest(&data)?;
        let origin = match changes.owner {
            Some((key, _)) if kind == "project" => {
                Some(branch::attest(&key, &self.scope(), &who, seq, &digest))
            }
            Some(_) => return Err(INVALID),
            None => origin,
        };
        let head = wire::Header {
            version: 3,
            clock,
            device_ms: now,
            kind: kind.into(),
            digest,
            salt,
            origin,
        };
        let refs = body.references();
        check_size(&objects, objects.keys())?;
        Save::wrap(self, ctx, &head, &data, objects, refs).map(Some)
    }

    pub fn reseal(
        &self,
        seed: &[u8; 32],
        generation: u32,
        save: &Save,
        objects: &Objects,
    ) -> R<Package> {
        let mut opening = wire::DrawingOpening::default();
        let (h, mut body, mut refs) = save.open_with(
            &self.vault,
            |id| objects.get(id).cloned().ok_or(MISSING),
            &mut opening,
        )?;
        refs.extend(body.references());
        refs.sort_unstable();
        refs.dedup();
        if refs != save.objects {
            return Err(INVALID);
        }
        let mut replacement = save.clone();
        let mut retained = Objects::new();
        for edit in body
            .edits
            .values_mut()
            .chain(body.inherited.iter_mut().flat_map(|c| c.edits.values_mut()))
        {
            if let Change::File(delta::File::External(c))
            | Change::Opaque(_, delta::File::External(c)) = edit
            {
                let bytes = c.read(&self.vault, delta::ASSET, |id| {
                    objects.get(id).cloned().ok_or(MISSING)
                })?;
                *c = wire::Chunks::store(&self.vault, delta::ASSET, &bytes, &mut retained)?;
            }
        }
        replacement.objects = body.references();
        replacement.generation = generation;
        replacement.package(
            self,
            seed,
            &h,
            &wire::encode(&body)?,
            retained,
            Some(opening),
        )
    }
}

impl Body {
    // Ciphertext locations and the encryption generation may change. Bind
    // the signature to the length and digest of each logical asset instead.
    fn digest(&mut self, bytes: &[u8]) -> R<[u8; 32]> {
        let refs = |b: &mut Body, f: &mut dyn FnMut(&mut Vec<String>)| {
            for v in b
                .edits
                .values_mut()
                .chain(b.inherited.iter_mut().flat_map(|c| c.edits.values_mut()))
            {
                if let Change::File(delta::File::External(c))
                | Change::Opaque(_, delta::File::External(c)) = v
                {
                    f(&mut c.ids);
                }
            }
        };
        let mut saved = Vec::new();
        refs(self, &mut |slot| saved.push(std::mem::take(slot)));
        if saved.is_empty() {
            return Ok(Sha256::digest(bytes).into());
        }
        let encoded = wire::encode(self);
        let mut iter = saved.into_iter();
        refs(self, &mut |slot| *slot = iter.next().unwrap());
        Ok(Sha256::digest(encoded?).into())
    }

    fn references(&self) -> Vec<String> {
        let mut refs = BTreeSet::new();
        for change in self
            .edits
            .values()
            .chain(self.inherited.iter().flat_map(|i| i.edits.values()))
        {
            refs.extend(change.refs().iter().cloned());
        }
        refs.into_iter().collect()
    }
}

impl Log {
    pub fn receive(&mut self, save: &Save, objects: &Objects) -> R<bool> {
        check_size(objects, save.objects.iter())?;
        self.receive_with(save, |id| objects.get(id).cloned().ok_or(MISSING))
    }

    /// Verify each referenced object as it is needed, without holding an
    /// entire sealed attachment in memory. Fetch must return stable bytes.
    pub fn receive_with(&mut self, save: &Save, fetch: impl FnMut(&str) -> R<Vec<u8>>) -> R<bool> {
        self.receive_opening(save, fetch, None)
    }

    #[cfg(unix)]
    pub(crate) fn receive_input(
        &mut self,
        input: Incoming<'_>,
        fetch: impl FnMut(&str) -> R<Vec<u8>>,
    ) -> R<bool> {
        self.receive_opening(input, fetch, None)
    }

    // An editor which is about to display a PDF may consume the bytes
    // verified during replay once. A failed receive must discard the output.
    fn receive_opening<'a>(
        &mut self,
        input: impl Into<wire::Incoming<'a>>,
        mut fetch: impl FnMut(&str) -> R<Vec<u8>>,
        mut pdf: Option<&mut Option<(wire::Chunks, Vec<u8>)>>,
    ) -> R<bool> {
        let input = input.into();
        let save = input.save();
        let mut seen = BTreeSet::new();
        let mut left = MAX_OBJECT_BYTES;
        let mut load = |id: &str| {
            let index = save
                .objects
                .binary_search_by(|s| s.as_str().cmp(id))
                .map_err(|_| INVALID)?;
            let bytes = fetch(id)?;
            if bytes.len() > 4 << 20 {
                return Err(INVALID);
            }
            if seen.insert(index) {
                left = left
                    .checked_sub(bytes.len())
                    .ok_or("Encrypted source is too large")?;
            }
            Ok(bytes)
        };
        let mut opening = self.anchor.opening(save.generation);
        let (head, body, mut refs) = input.open_with(&self.vault, &mut load, &mut opening)?;
        if let Some(prior) = self.index.get(&save.writer, save.seq) {
            if prior.commitment != save.commitment || prior.signature != save.signature {
                return Err(REUSE);
            }
            // A retry can carry fresh ciphertext after a key change or an
            // independent conversion. Verify its actual object placement
            // before anyone uses the replacement to repair a local cache.
            refs.extend(body.references());
            refs.sort_unstable();
            refs.dedup();
            if refs != save.objects {
                return Err(INVALID);
            }
            for file in body
                .edits
                .values()
                .chain(body.inherited.iter().flat_map(|c| c.edits.values()))
            {
                if let Some(c) = file.chunks() {
                    // A canceled cache write may retry this exact save. The
                    // cooperative reader already checked every ID, length and
                    // the file digest against this incoming representation.
                    if !c.checked_as_paper(pdf.as_deref()) {
                        c.verify(&self.vault, delta::ASSET, &mut load)?;
                    }
                }
            }
            return Ok(false);
        }
        if self.direct(&save.commitment) {
            return Err(REUSE);
        }
        let rank = Rank {
            stream: self.scope(),
            writer: save.writer.clone(),
            seq: save.seq,
            clock: head.clock,
        };
        self.index.check_clock(&rank)?;
        let mut have = self.index.have.clone();
        inventory::add(&mut have, &save.writer, save.seq);
        inventory::check(&have)?;
        inventory::check(&body.observed)?;
        if body.rules != RULES
            || body
                .legacy
                .iter()
                .any(|id| !identifier(id, 64) || id == &save.commitment)
            || !body.legacy.is_empty() && head.kind != "import"
            || body.observed.iter().any(|h| {
                h.writer == rank.writer && h.ranges.last().is_some_and(|r| r.1 >= rank.seq)
            })
        {
            return Err(INVALID);
        }
        if let Some(Intent::Restore(at)) = &body.intent {
            if at.stream != rank.stream
                || !identifier(&at.tag, 64)
                || !missing(&at.have, &body.observed)?.is_empty()
            {
                return Err(INVALID);
            }
            inventory::check(&at.have)?;
        }
        if let Some(fork) = &body.fork {
            if head.kind != "branch"
                || self.fork.is_some()
                || fork.stream == rank.stream
                || !identifier(&fork.stream, 32)
                || !identifier(&fork.tag, 64)
            {
                return Err(INVALID);
            }
            inventory::check(&fork.have)?;
        }
        if !body.inherited.is_empty()
            && !matches!(head.kind.as_str(), "update" | "merge" | "guest" | "import")
        {
            return Err(INVALID);
        }
        refs.extend(body.references());
        refs.sort_unstable();
        refs.dedup();
        if refs != save.objects {
            return Err(INVALID);
        }
        let mut changed = BTreeSet::new();
        let mut removed = BTreeSet::new();
        let mut retained = BTreeMap::new();
        let mut backups = BTreeMap::new();
        let mut drawing = self.drawing.next(self, &body, &rank);
        let mut seen = BTreeSet::new();
        for (r, id, edits) in body
            .inherited
            .iter()
            .map(|c| (&c.at, &c.commitment, &c.edits))
            .chain(std::iter::once((&rank, &save.commitment, &body.edits)))
        {
            let k = (r.stream.clone(), r.writer.clone(), r.seq);
            if r != &rank && (r.stream == rank.stream || r.clock >= rank.clock)
                || !r.valid()
                || !identifier(id, 64)
                || !seen.insert(k.clone())
                || self
                    .origins
                    .get(&k)
                    .is_some_and(|(t, h)| *t != r.clock || h != id)
            {
                return Err(REUSE);
            }
            for (name, change) in edits {
                if !key_ok(name) {
                    return Err(INVALID);
                }
                // An inherited contribution carries its source ID but not the
                // signed migration body. Only accept a direct import here.
                if matches!(change, Change::ArchiveAppend(..))
                    && (!body.inherited.is_empty()
                        || body.legacy.is_empty()
                        || !head.origin.is_some_and(|owner| {
                            crate::legacy::migration_seed(&self.vault, &owner, &rank.writer).is_ok()
                        }))
                {
                    return Err(INVALID);
                }
                if let Some(bytes) = change.verify(
                    self,
                    name,
                    &mut load,
                    pdf.as_deref_mut(),
                    &mut backups,
                    &mut drawing,
                )? {
                    retained.insert(change.chunks().ok_or(INVALID)?.digest, bytes.into());
                }
                if let Some(known) = self.paths.get(name).and_then(|m| m.get(r)) {
                    if !known.data.same(change) {
                        return Err(REUSE);
                    }
                }
                if matches!(change, Change::Remove) {
                    removed.insert(name.clone());
                }
                changed.insert(name.clone());
            }
            if changed.len() > MAX_KEYS {
                return Err(INVALID);
            }
        }
        // Do not modify coverage or the live document until the entire
        // authenticated transaction (including its assets) passes.
        self.anchor.accept(save.generation, opening);
        if let Some(fork) = body.fork {
            self.fork = Some((rank.clone(), fork))
        }
        // Only a direct append to the immutable path can use the prior
        // projection. Move it out before invalidation, never expose it as a hit.
        self.previous = Default::default();
        if body.inherited.is_empty()
            && body.named_draft.is_none()
            && self.fork.is_none()
            && !changed.contains("content")
            && !changed.contains("pdf")
            && !changed.contains("epub")
        {
            for (name, change) in &body.edits {
                if matches!(change, Change::Native(_))
                    // A checkpoint can reduce other files while retaining
                    // this page's entire native and overlay paths.
                    && self.base(name).is_none()
                    && self
                        .paths
                        .get(name)
                        .and_then(|p| p.last_key_value())
                        .is_some_and(|(last, _)| last < &rank)
                    && self.previous.keep(name, self.cache.get_mut())
                {
                    break;
                }
            }
        }
        for c in body
            .inherited
            .into_iter()
            .chain(std::iter::once(Contribution {
                at: rank.clone(),
                commitment: save.commitment.clone(),
                edits: body.edits,
            }))
        {
            self.origins.insert(
                (c.at.stream.clone(), c.at.writer.clone(), c.at.seq),
                (c.at.clock, c.commitment),
            );
            for (name, data) in c.edits {
                if matches!(data, Change::ArchiveAppend(..)) {
                    self.restarts
                        .entry(name.clone())
                        .or_default()
                        .insert(rank.clone());
                }
                if let Some(c) = data.chunks() {
                    self.assets.insert(c.digest, c.clone());
                }
                let slot = self
                    .paths
                    .entry(name)
                    .or_default()
                    .entry(c.at.clone())
                    .or_insert_with(|| Located {
                        publications: BTreeSet::new(),
                        data,
                        archive: body.named_draft.is_some(),
                        imported: None,
                        checked_pen: Default::default(),
                    });
                slot.publications.insert(rank.clone());
            }
        }
        self.retained.extend(retained);
        self.backup_proofs.extend(backups);
        self.invalidate(&changed, &removed);
        let receipt = Receipt {
            intent: body.intent,
            owner: head.origin.map(|proof| (proof, head.digest)),
            id: save.commitment.clone(),
            time: head.device_ms,
            kind: head.kind,
            seen: body.observed,
            changed: changed.into_iter().collect(),
            removed: removed.into_iter().collect(),
            signature: save.signature.clone(),
            legacy: body.legacy,
            named_draft: body.named_draft,
        };
        self.register(rank, receipt);
        // No rejected packet can leave its proposed rows under this rank.
        if let Some(replay) = drawing {
            self.drawing.finish(self, replay);
        }
        Ok(true)
    }

    fn invalidate(&mut self, keys: &BTreeSet<String>, removed: &BTreeSet<String>) {
        self.photos.take();
        self.backups.take();
        let cache = self.cache.get_mut();
        if keys.contains("content")
            || keys.contains("pdf")
            || keys.contains("epub")
            || keys.iter().any(|k| paper::page_key(k))
        {
            self.paper.take();
            self.point_groups = None;
        }
        if keys.contains("content") {
            self.page_order.take();
            cache.remove("metadata");
        }
        if keys.contains("content") || keys.contains("pdf") || keys.contains("epub") {
            cache.retain(|name, _| !paper::page_key(name));
        } else if !self.removals.is_empty()
            || removed.iter().any(|k| k.ends_with("/ink"))
            || keys.iter().any(|k| self.restarts.contains_key(k))
        {
            // Learning a page's creation or retirement also changes which
            // offline photos belong to it, even if their files didn't change.
            let pages: BTreeSet<_> = keys.iter().filter_map(|k| k.strip_suffix("/ink")).collect();
            if !pages.is_empty() {
                self.page_order.take();
                cache.remove("content");
                cache.remove("metadata");
                cache.retain(|name, _| {
                    name.split_once('/')
                        .is_none_or(|(p, _)| !pages.contains(p.strip_prefix("page-").unwrap_or(p)))
                });
            }
        }
        for key in keys {
            cache.remove(key);
            if let Some(page) = key.strip_suffix("/ink") {
                cache.remove(&format!("{page}/overlay"));
            }
            if let Some(page) = key.strip_suffix("/overlay") {
                cache.remove(&format!("{page}/ink"));
            }
        }
    }

    // Index each incomplete save under one missing input. Other arrivals
    // never have to scan the entire queue.
    fn watch(&mut self, rank: Rank) {
        let seen = &self.timeline[&rank].seen;
        let gaps = missing(seen, &self.index.have).expect("validated ranges");
        if let Some(h) = gaps.first() {
            self.blocked
                .entry((h.writer.clone(), h.ranges[0].0))
                .or_default()
                .push(rank.clone());
            self.waiting.insert(rank);
        } else {
            self.waiting.remove(&rank);
        }
    }

    fn register(&mut self, rank: Rank, receipt: Receipt) {
        self.clock = self.clock.max(rank.clock);
        self.index.insert(&rank, &receipt);
        if receipt.kind == "import"
            && !receipt.legacy.is_empty()
            && receipt
                .changed
                .iter()
                .any(|key| key.ends_with("/ink") || key.ends_with("/overlay"))
            && receipt.owner.is_some_and(|(origin, _)| {
                crate::legacy::migration_seed(&self.vault, &origin, &rank.writer).is_ok()
            })
        {
            let seen = std::sync::Arc::<[Have]>::from(receipt.seen.as_slice());
            for key in &receipt.changed {
                if let Some(entry) = self.paths.get_mut(key).and_then(|p| p.get_mut(&rank)) {
                    entry.imported = Some(seen.clone());
                }
            }
        }
        if receipt.named_draft.is_some() {
            inventory::add(&mut self.archived, &rank.writer, rank.seq)
        }
        self.ids.insert(receipt.id.clone(), rank.clone());
        // A legacy identifier can map to multiple parts of a migrated
        // revision. Never let an alias shadow a signed save in either order.
        for id in &receipt.legacy {
            if self.direct(id) {
                continue;
            }
            let known = self.ids.entry(id.clone()).or_insert_with(|| rank.clone());
            if rank < *known {
                known.clone_from(&rank)
            }
        }
        if let Some(blocked) = self.blocked.remove(&(rank.writer.clone(), rank.seq)) {
            for other in blocked {
                self.watch(other)
            }
        }
        if receipt.named_draft.is_none() && receipt.removed.iter().any(|key| key.ends_with("/ink"))
        {
            self.removals.insert(rank.clone());
        }
        self.timeline.insert(rank.clone(), receipt);
        self.watch(rank);
    }

    fn cuts_prefix(&self, prefix: &checkpoint::Prefix, visible: &[Have]) -> R<bool> {
        // A pin includes archived receipts even though its Main projection
        // excludes them. Only a missing live save can split that projection.
        Ok(!missing(&missing(&prefix.have, visible)?, &self.archived)?.is_empty())
    }

    fn selected(&self, version: &str) -> R<Option<Vec<Have>>> {
        if version.is_empty() {
            return Ok(None);
        }
        let have = self.selection(version)?;
        let draft = self.receipt(version).is_ok_and(|r| r.named_draft.is_some());
        if !draft && have == self.index.have {
            return Ok(None);
        }
        if !missing(&have, &self.index.have)?.is_empty() {
            return Err(MISSING);
        }
        let have = if draft {
            have
        } else if !self.archived.is_empty() {
            missing(&have, &self.archived)?
        } else {
            have
        };
        Ok(Some(have))
    }

    pub fn keys(&self, version: &str) -> R<Vec<String>> {
        self.keys_with_prefix(version, "")
    }

    pub fn keys_with_prefix(&self, version: &str, prefix: &str) -> R<Vec<String>> {
        let selected = self.selected(version)?;
        let paper = self.paper_scope(selected.as_deref())?;
        if paper.expand.iter().any(|key| key.starts_with(prefix)) {
            return Err(HISTORY);
        }
        if let (Some(cp), Some(have)) = (&self.prefix, selected.as_ref()) {
            if cp.values.keys().any(|key| key.starts_with(prefix)) && self.cuts_prefix(cp, have)? {
                return Err(HISTORY);
            }
        }
        Ok(self
            .paths
            .range(prefix.to_owned()..)
            .take_while(|(name, _)| name.starts_with(prefix))
            .filter_map(|(name, path)| {
                let selection = paper.for_key(name).or(selected.as_deref());
                let last = path.iter().rev().find(|(_, v)| v.visible(selection));
                let prior = self.prefix.as_ref().and_then(|p| p.last.get(name));
                let exists = match last {
                    Some((at, v)) if prior.is_none_or(|r| r <= at) => v.data.present(),
                    _ => self.base(name).is_some_and(delta::Cached::present),
                };
                exists.then(|| name.clone())
            })
            .collect())
    }
    pub fn read(
        &self,
        version: &str,
        key: &str,
        mut fetch: impl FnMut(&str) -> R<Vec<u8>>,
    ) -> R<Option<Vec<u8>>> {
        let selected = self.selected(version)?;
        // Even an unused caller's fetcher can reenter the log on drop.
        self.inspect(key, selected.as_deref(), |v| v.bytes(self, &mut fetch))
    }

    // Only immutable data from the current selection. No physical reads,
    // object fetches or durable receipts before the journal worker returns.
    #[cfg(unix)]
    pub(crate) fn warm_page_projection(&self, page: &str) {
        let ink = format!("{page}/ink");
        let overlay = format!("{page}/overlay");
        if self.inspect(&ink, None, |_| Ok(())).is_err()
            || self.inspect(&overlay, None, |_| Ok(())).is_err()
        {
            return;
        }
        let mut cache = self.cache.borrow_mut();
        let Some(row) = cache.get_mut(&ink).and_then(Arc::get_mut) else {
            return;
        };
        let delta::Cached::Page(selected) = &row.value else {
            return;
        };
        // A translated text order can require another full observation.
        let std::borrow::Cow::Borrowed(bytes) = selected.delivery_bytes() else {
            return;
        };
        if let Some(images) = ink::images(bytes) {
            if !images
                .iter()
                .all(|name| crate::catalogue::valid_asset_filename(name))
            {
                return;
            }
            row.export = Some(Arc::new(PageExport {
                digest: Sha256::digest(bytes).into(),
                images,
            }));
        }
    }

    #[cfg(unix)]
    pub(crate) fn page_export(&self, key: &str) -> Option<Arc<PageExport>> {
        self.require_link().ok()?;
        self.cache.borrow().get(key)?.export.clone()
    }

    // inspect owns the selected row for the duration of the callback.
    // Neither external fetches nor nested file checks hold a cache borrow.
    #[cfg(unix)]
    pub(crate) fn inspect_file<T>(
        &self,
        version: &str,
        key: &str,
        mut fetch: impl FnMut(&str) -> R<Vec<u8>>,
        check: impl FnOnce(Option<&[u8]>) -> T,
    ) -> R<T> {
        let selected = self.selected(version)?;
        self.inspect(key, selected.as_deref(), |v| {
            Ok(check(v.display(self, &mut fetch)?.as_deref()))
        })
    }

    #[cfg(unix)]
    pub(crate) fn checked_current_overlay(&self, key: &str) -> bool {
        self.cache
            .borrow()
            .get(key)
            .is_some_and(|row| row.overlay_checked)
    }

    fn page_boundary(&self, key: &str, have: Option<&[Have]>) -> Option<(&Rank, &Located)> {
        self.paths.get(key)?.iter().rev().find(|(_, p)| {
            matches!(p.data, Change::Remove | Change::ArchiveAppend(..)) && p.visible(have)
        })
    }

    // A linked fork inherits the original rank without Main's publication
    // inventory. Check the visible assignment, including its stream. A
    // later removal is legitimate when its author shared this restart.
    fn unshared_restart(
        &self,
        key: &str,
        have: Option<&[Have]>,
        peer: &Self,
        other: Option<&[Have]>,
    ) -> bool {
        self.page_boundary(key, have).is_some_and(|(at, row)| {
            matches!(row.data, Change::ArchiveAppend(..))
                && !peer
                    .paths
                    .get(key)
                    .and_then(|p| p.get(at))
                    .is_some_and(|v| {
                        v.visible(other) && matches!(v.data, Change::ArchiveAppend(..))
                    })
        })
    }

    /// Older edits cannot cross the latest removal or imported page restart.
    pub fn same_lifetime(&self, key: &str, observed: &[Have]) -> bool {
        if !missing(observed, &self.index.have).is_ok_and(|r| r.is_empty()) {
            return false;
        }
        self.page_boundary(key, None)
            .is_none_or(|(_, p)| p.visible(Some(observed)))
    }

    fn photo_page(&self, doc: &[u8], page: &str, name: &str, have: Option<&[Have]>) -> bool {
        use delta::{Cached, File};
        if !matches!(self.view("document", have), Ok(Cached::File(File::Inline(id))) if id == doc) {
            return false;
        }
        let Ok(Cached::File(File::Inline(content))) = self.view("content", have) else {
            return false;
        };
        let scene = self.view(&format!("{page}/ink"), have);
        let bytes = match &scene {
            Ok(Cached::Page(page)) => page.page(),
            Ok(Cached::Original(bytes, _)) => bytes,
            _ => return false,
        };
        crate::catalogue::unreferenced_photo(page, name, &content, bytes)
    }

    // An unreferenced PNG can remain in the journal. Accept
    // only a single earlier assignment observed by the marker's author. A
    // concurrent upload, replacement or removal is a separate decision.
    fn retained_photo(
        &self,
        asset: &str,
        ink: &str,
        marker: &Receipt,
        selected: Option<&[Have]>,
    ) -> bool {
        use delta::{Cached, File};
        let Some(path) = self.paths.get(asset) else {
            return true;
        };
        let Some((at, row)) = path.first_key_value() else {
            return false;
        };
        let Change::File(file) = &row.data else {
            return false;
        };
        if path.len() != 1
            || self.base(asset).is_some()
            || row.publications.len() != 1
            || !row.publications.contains(at)
            || self.waiting.contains(at)
            || !at.in_set(&marker.seen)
            || !row.visible(None)
        {
            return false;
        }
        let valid = match file {
            File::Inline(bytes) => asset
                .split_once('/')
                .is_some_and(|(_, name)| crate::catalogue::valid_image(name, bytes)),
            File::External(chunks) => {
                (46..=crate::catalogue::MAX_ASSET_BYTES).contains(&chunks.len)
            }
        };
        let matches = |have| matches!(self.view(asset, have), Ok(Cached::File(ref current)) if current == file);
        valid
            && matches(None)
            && matches(selected)
            && self.timeline.get(at).is_some_and(|source| {
                self.selection(&source.id)
                    .is_ok_and(|observed| self.same_lifetime(ink, &observed))
            })
    }

    #[cfg(unix)]
    pub(crate) fn retained_photos(&self) -> &BTreeMap<String, String> {
        &self.photo_markers().retained
    }

    // Keep the proof per log selection. Replaying historical ink on every
    // tablet poll can cost more than installing the document.
    fn photo_markers(&self) -> &PhotoMarkers {
        self.photos.get_or_init(|| {
            use delta::{Cached, File};
            let mut result = PhotoMarkers::default();
            let Ok(Cached::File(File::Inline(document))) = self.view("document", None) else {
                return result;
            };
            let Ok(doc) = std::str::from_utf8(&document) else {
                return result;
            };
            for (key, path) in self
                .paths
                .range("native/".to_owned()..)
                .take_while(|(key, _)| key.starts_with("native/"))
            {
                let active = || path.iter().filter(|(_, row)| row.visible(None));
                let Some((_, first)) = active().next() else {
                    continue;
                };
                let Change::File(File::Inline(raw)) = &first.data else {
                    continue;
                };
                let Some((page, name)) = crate::catalogue::photo_marker(key, raw, doc) else {
                    continue;
                };

                // A newer marker cannot clear an older unknown value. An
                // inherited row without its own receipt lacks an exact basis.
                let asset = format!("{page}/{name}");
                let opaque = format!("native/{}", Vault::id(format!("{doc}/{asset}").as_bytes()));
                if self.base(key).is_some()
                    || self.paths.contains_key(&opaque)
                    || self
                        .paths
                        .keys()
                        .any(|k| k != &asset && k.eq_ignore_ascii_case(&asset))
                    || active().any(|(at, row)| {
                        !matches!(&row.data, Change::File(File::Inline(value)) if value == raw)
                            || !row.publications.contains(at)
                            || self.waiting.contains(at)
                    })
                    || !self.photo_page(&document, page, name, None)
                {
                    continue;
                }

                let ink = format!("{page}/ink");
                result.evidence.insert("document".into());
                result.evidence.insert(ink.clone());
                if self.paths.contains_key(&asset) {
                    result.evidence.insert(asset.clone());
                }
                if active().all(|(at, _)| {
                    let Some(receipt) = self.timeline.get(at) else {
                        return false;
                    };
                    self.selected(&receipt.id).is_ok_and(|selected| {
                        self.retained_photo(&asset, &ink, receipt, selected.as_deref())
                            && selected.is_none_or(|have| {
                                self.same_lifetime(&ink, &have)
                                    && self.photo_page(&document, page, name, Some(&have))
                            })
                    })
                }) {
                    if self.paths.contains_key(&asset) {
                        result.retained.insert(key.clone(), asset);
                    }
                    result.local.insert(key.clone());
                }
            }
            result
        })
    }

    // A newly observed format marker from an older peer must not mask
    // an unknown file at the same path. Inspect the original assignments,
    // leaving the signed file winner and its state hash unchanged.
    pub(crate) fn local_markers(&self) -> BTreeMap<&str, bool> {
        use delta::{Cached, File};
        let mut markers = BTreeMap::new();
        if !self
            .paths
            .range("native/".to_owned()..)
            .next()
            .is_some_and(|(k, _)| k.starts_with("native/"))
        {
            return markers;
        }
        let Ok(Cached::File(File::Inline(raw))) = self.view("document", None) else {
            return markers;
        };
        let Ok(doc) = std::str::from_utf8(&raw) else {
            return markers;
        };
        if !crate::catalogue::uuid(doc) {
            return markers;
        }
        let has_epub = matches!(self.view("epub", None), Ok(Cached::File(_)));
        for candidate in crate::catalogue::local_keys(doc) {
            let Some((key, path)) = self.paths.get_key_value(&candidate) else {
                continue;
            };
            let prefix = self.base(key).map(|value| match value {
                Cached::File(File::Inline(bytes)) => Some(bytes.as_slice()),
                _ => None,
            });
            let entries = path
                .values()
                .filter(|v| v.visible(None))
                .map(|v| match &v.data {
                    Change::File(File::Inline(bytes)) => Some(bytes.as_slice()),
                    _ => None,
                });
            markers.insert(
                key.as_str(),
                crate::catalogue::local_markers(
                    key,
                    doc,
                    has_epub,
                    prefix.into_iter().chain(entries),
                ),
            );
        }
        markers.extend(
            self.photo_markers()
                .local
                .iter()
                .map(|k| (k.as_str(), true)),
        );
        markers.extend(self.local_backups().keys().map(|key| (key.as_str(), true)));
        markers
    }

    // A photo marker can arrive in the checkpoint or in a later save.
    // In both cases the page, document and asset must still have their
    // signed origins before we can decide the marker is harmless.
    fn folded_photo_evidence(&self) -> bool {
        self.prefix.is_some()
            && self
                .photo_markers()
                .evidence
                .iter()
                .any(|key| self.base(key).is_some())
    }

    #[cfg(any(test, target_arch = "wasm32"))]
    pub(crate) fn needs_originals(&self) -> R<bool> {
        Ok(self.folded_photo_evidence()
            || self.prefix.is_some() && !self.paper_scope(None)?.expand.is_empty()
            // Older summaries had no inline proof for large retained
            // originals. A subsequent inline edit cannot supply that proof.
            || self.prefix.as_ref().is_some_and(|prefix| self.paths.values().any(|path|
                path.values().any(|v| matches!(v.data, Change::Opaque(_, delta::File::External(_)))
                    && v.visible(Some(&prefix.have))))))
    }

    // A retained tablet original is readable as one exact file. It is
    // still unsafe to combine or install, but it is not a second version.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub(crate) fn retained_original(&self, id: &str, key: &str) -> bool {
        if !key.ends_with("/ink") || !self.ids.contains_key(id) {
            return false;
        }
        let Ok(selection) = self.selected(id) else {
            return false;
        };
        let Ok(delta::Cached::Opaque(current)) = self.view(key, None) else {
            return false;
        };
        matches!(self.view(key, selection.as_deref()), Ok(delta::Cached::Opaque(saved)) if saved == current)
    }

    pub fn pending(&self) -> Vec<String> {
        // A missing or conflicting sheet map can prevent resolving the
        // keys themselves. Keep that condition visible to the caller.
        let Ok(keys) = self.keys("") else {
            return vec!["content".into()];
        };
        let local = self.local_markers();
        keys.into_iter()
            .filter(|k| {
                if k.starts_with("native/") {
                    local.get(k.as_str()) != Some(&true)
                } else {
                    self.inspect(k, None, |v| Ok(matches!(v, delta::Cached::Opaque(_))))
                        .unwrap_or(true)
                }
            })
            .collect()
    }

    pub fn state_hash(&self) -> R<String> {
        use hmac::{Hmac, Mac};
        let mut h = Hmac::<Sha256>::new_from_slice(&self.vault.keys.last().unwrap().check)
            .map_err(|_| INVALID)?;
        h.update(b"weft/state/3");
        h.update(&[RULES]);
        h.update(&self.vault.scope);
        for key in self.keys("")? {
            h.update(&(key.len() as u64).to_be_bytes());
            h.update(key.as_bytes());
            h.update(&self.inspect(&key, None, delta::Cached::hash)?);
        }
        Ok(hex::encode(h.finalize().into_bytes()))
    }

    fn base(&self, name: &str) -> Option<&delta::Cached> {
        self.prefix.as_ref().and_then(|p| p.values.get(name))
    }

    fn view(&self, name: &str, have: Option<&[Have]>) -> R<delta::Cached> {
        self.view_with_archive(name, have, None)
    }

    fn require_link(&self) -> R<()> {
        if self.fork.is_some() && self.linked.is_none() {
            return Err("Open the frozen Main selection first");
        }
        Ok(())
    }

    // The cache owns one immutable version. Replacing an entry cannot
    // alter a page already in use, or keep its replacement from proceeding.
    fn current_row(&self, name: &str) -> R<Option<Arc<delta::CacheRow>>> {
        self.require_link()?;
        if let Some(row) = self.cache.borrow().get(name) {
            return Ok(Some(row.clone()));
        }
        let Some(path) = self.paths.get(name) else {
            return Ok(None);
        };
        let row = Arc::new(self.fold_visible(name, path, None, None)?);
        self.cache.borrow_mut().insert(name.into(), row.clone());
        Ok(Some(row))
    }

    #[cfg(unix)]
    pub(crate) fn file_view(&self, tip: &str, key: &str) -> R<Option<FileView>> {
        if self.selected(tip)?.is_some() {
            return Ok(None);
        }
        Ok(self.current_row(key)?
            .filter(|row| row.value.resident().is_some())
            .map(FileView))
    }

    // Filling the cache and reading external objects can both open other
    // keys. Never hold a cache borrow across either operation.
    fn inspect<T>(
        &self,
        name: &str,
        have: Option<&[Have]>,
        inspect: impl FnOnce(&delta::Cached) -> R<T>,
    ) -> R<T> {
        if have.is_none() {
            return match self.current_row(name)? {
                Some(row) => inspect(&row.value),
                None => inspect(&delta::Cached::Absent),
            };
        }
        inspect(&self.view(name, have)?)
    }

    pub(crate) fn archived_ink(&self, version: &str, key: &str) -> R<ink::NativeCheckpoint> {
        let have = self.selected(version)?;
        match self.view(key, have.as_deref())? {
            delta::Cached::Page(page) => Ok(page),
            _ => Err(INVALID),
        }
    }

    // After reading this signed selection, check the same paper domain
    // without any tombstones introduced by browser projection.
    pub(crate) fn archived_binding_ink(
        &self,
        version: &str,
        key: &str,
    ) -> R<ink::NativeCheckpoint> {
        let selected = self.selected(version)?;
        let paper = self.paper_scope(selected.as_deref())?;
        if paper.expand.contains(key) {
            return Err(INVALID);
        }
        let have = paper.for_key(key).or(selected.as_deref());
        let path = self.paths.get(key).ok_or(INVALID)?;
        delta::binding_page(self, key, path, have, &|_| true).ok_or(INVALID)
    }

    pub(crate) fn read_archived(
        &self,
        version: &str,
        key: &str,
        raw: &[u8],
        recovered: &mut bool,
    ) -> R<(Option<Vec<u8>>, Option<ink::NativeCheckpoint>)> {
        let have = self.selected(version)?;
        let view = self.view_with_archive(key, have.as_deref(), Some((raw, recovered)))?;
        // An opaque file can already have left the importer as encrypted
        // chunks. Match its authenticated assignment here. Falling back to
        // file_hash would fold this same history again without the archive cut.
        if let delta::Cached::Opaque(delta::File::External(file)) = &view {
            if file.len == raw.len() as u64 && file.digest == <[u8; 32]>::from(Sha256::digest(raw))
            {
                return Ok((Some(raw.to_vec()), None));
            }
        }
        let bytes = view.bytes(self, |_| Err(INVALID))?;
        // A successful native fold retains the full movement and retirement
        // evidence. The archive-specific fallbacks return opaque bytes only.
        let checkpoint = match view {
            delta::Cached::Page(page) => Some(page),
            _ => None,
        };
        Ok((bytes, checkpoint))
    }

    fn view_with_archive(
        &self,
        name: &str,
        have: Option<&[Have]>,
        archive: Option<(&[u8], &mut bool)>,
    ) -> R<delta::Cached> {
        self.require_link()?;
        let cache = have.is_none() && archive.is_none();
        if cache {
            if let Some(value) = self.cache.borrow().get(name) {
                #[cfg(test)]
                cache_tests::copied(&value.value);
                return Ok(value.value.clone());
            }
        }
        // Catalogue, background and metadata assignments are retained in
        // full. A reduction on another key must not block navigation, or
        // finding a removed page's original number while offline.
        if let (Some(cp), Some(selected)) = (&self.prefix, have) {
            if cp.values.contains_key(name) && self.cuts_prefix(cp, selected)? {
                return Err(HISTORY);
            }
        }
        let Some(path) = self.paths.get(name) else {
            return Ok(delta::Cached::Absent);
        };
        let value = self.fold_visible(name, path, have, archive)?;
        if cache {
            self.cache.borrow_mut().insert(name.into(), value.clone().into());
        }
        Ok(value.value)
    }

    fn fold_visible(
        &self,
        name: &str,
        path: &Path,
        have: Option<&[Have]>,
        archive: Option<(&[u8], &mut bool)>,
    ) -> R<delta::CacheRow> {
        // A sparse assignment can look well-formed without its base. Never
        // fabricate the metadata, overlay, or native row of a missing save.
        if have.is_some() || !self.waiting.is_empty() {
            let complete = |r: &Rank| match have {
                None => !self.waiting.contains(r),
                Some(h) => {
                    r.in_set(h)
                        && self.timeline.get(r).is_some_and(|receipt| {
                            missing(&receipt.seen, h)
                                .and_then(|gaps| missing(&gaps, &self.archived))
                                .is_ok_and(|g| g.is_empty())
                        })
                }
            };
            if path.values().any(|v| {
                v.visible(have)
                    && !matches!(v.data, Change::File(_) | Change::Remove)
                    && !v.publications.is_empty()
                    && !v.publications.iter().any(complete)
            }) {
                return Err(UNREADABLE);
            }
        }
        delta::fold(self, name, path, have, archive)
    }
}

impl Located {
    fn visible(&self, have: Option<&[Have]>) -> bool {
        if self.archive && have.is_none() {
            return false;
        }
        self.publications.is_empty()
            || have.is_none_or(|set| self.publications.iter().any(|p| p.in_set(set)))
    }
}

pub const MAX_OBJECT_BYTES: usize = 256 << 20;
impl Log {
    pub fn kind(&self, id: &str) -> Option<&str> {
        self.receipt(id).ok().map(|r| r.kind.as_str())
    }
    pub fn device_time(&self, id: &str) -> Option<u64> {
        self.receipt(id).ok().map(|r| r.time)
    }
    pub fn signed_position(&self, id: &str) -> Option<(&str, u64)> {
        self.ids.get(id).map(|r| (r.writer.as_str(), r.seq))
    }
}

fn check_size<'a>(objects: &Objects, keys: impl Iterator<Item = &'a String>) -> R<()> {
    let mut left = MAX_OBJECT_BYTES;
    for k in keys {
        if let Some(v) = objects.get(k) {
            if v.len() > 4 << 20 {
                return Err(INVALID);
            }
            left = left
                .checked_sub(v.len())
                .ok_or("Encrypted source is too large")?;
        }
    }
    Ok(())
}

pub(crate) use inventory::add as observe;
#[cfg(target_arch = "wasm32")]
mod web;
