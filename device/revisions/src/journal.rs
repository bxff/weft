//! Unix storage for a single encrypted stream. Logical saves, verified relay
//! coverage and the bytes installed on each tablet copy advance independently.
use crate::{
    identifier,
    log::{self, Batch, Have, Inventory, Log, Objects, Package, Save},
    random, Kind, Vault,
};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, Read, Write},
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

mod capture;
mod delivery;
mod recovery;
pub(crate) mod storage;
#[cfg(feature = "relay")]
pub use capture::SiblingCapture;
pub use capture::{source_files, Provenance, MAX_SOURCE_BYTES};
pub use delivery::{Delivery, DeliveryFile, OriginalInk};
use storage::{Boundary, Disk, Slot};

#[cfg(test)]
thread_local! {
    // 0 normal, 1 no thread, 2 panic during warming, 3 warm entered.
    pub(crate) static OVERLAP_TEST: std::cell::Cell<u8> = const { std::cell::Cell::new(0) };
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid encrypted journal")
}
fn stale() -> io::Error {
    io::Error::new(
        io::ErrorKind::WouldBlock,
        "Notebook changed or missing input",
    )
}
fn now() -> io::Result<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_millis()
        .try_into()
        .map_err(io::Error::other)
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
struct Selection {
    tag: String,
    have: Vec<Have>,
}

// A save may include ink the returning tablet has not yet installed. Keep
// exact physical bytes only where the materialized page would differ.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
enum Value {
    At(String),
    Pinned(Selection),
    Exact(Vec<String>),
    Missing,
    // Only an authenticated v2 import can create this physical spelling.
    // Drop the mapping when delivery actually installs the v3 page.
    Legacy(Vec<String>, Vec<String>),
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
struct View {
    id: String,
    basis: Selection,
    files: BTreeMap<String, Value>,
}

#[derive(Serialize, Deserialize)]
struct CopyState {
    provenance: Provenance,
    origin: String,
    view: View,
    pending: Option<Delivery>,
    transferred: Option<(String, String)>,
    latest: Option<String>,
    stale: BTreeSet<String>,
}

#[derive(Serialize, Deserialize)]
struct State {
    home: (u64, u64),
    seed: [u8; 32],
    issued: u64,
    previous_seeds: Vec<[u8; 32]>,
    generation: u32,
    key: u32,
    records: Boundary,
    receipt: Option<Selection>,
    rewound: bool,
    fresh_import: bool,
    copies: BTreeMap<String, CopyState>,
    originator: Option<String>,
    unbound: Option<View>,
    migrated: bool,
    imported: bool,
    progress: u64,
    // Stored at the end of the encrypted state, outside the original v3
    // record. An inventory tag alone cannot recover the coverage it named.
    #[serde(skip)]
    origins: BTreeMap<String, Vec<Have>>,
}

impl State {
    fn renew_writer(&mut self) -> io::Result<()> {
        let next = random().map_err(io::Error::other)?;
        if self.issued > 0 {
            self.previous_seeds.push(self.seed);
        }
        self.seed = next;
        self.issued = 0;
        Ok(())
    }
}

struct Row {
    slot: Slot,
    writer: String,
    seq: u64,
    #[cfg(feature = "relay")]
    edit_bytes: u64,
}

impl Row {
    fn new(slot: Slot, save: &Save) -> Self {
        #[cfg(feature = "relay")]
        let sealed = |s: &str| s.trim_end_matches('=').len() as u64 * 3 / 4;
        Self {
            slot,
            writer: save.writer.clone(),
            seq: save.seq,
            #[cfg(feature = "relay")]
            edit_bytes: sealed(&save.header) + sealed(&save.body),
        }
    }
}

pub struct Journal {
    disk: Disk,
    log: Log,
    // The profile may already include a rotation absent from local v2
    // history. Never seal durable local data under an unverified key.
    proposed: Option<Vault>,
    state: State,
    rows: IndexMap<String, Row>,
    keys: BTreeSet<String>,
    removed: BTreeSet<String>,
    checked_pages: std::cell::RefCell<BTreeMap<String, (Vec<Have>, bool)>>,
    checked_ink: std::cell::RefCell<std::collections::VecDeque<delivery::CheckedInk>>,
    uncertain: bool,
    disagreement: bool,
    // Until re-open, old physical observations without their authenticated
    // translation may be retained but must not replace a signed page.
    unverified_v2: BTreeMap<String, BTreeSet<String>>,
    pending_keys: std::sync::OnceLock<BTreeSet<String>>,
}

impl Journal {
    pub fn open(dir: &Path, vault: Vault) -> io::Result<Self> {
        let mut disk = Disk::open(dir)?;
        let (prior, opened_prefix, mut unresolved) = disk.load(&vault)?;
        let mut log = Log::new(vault);
        let home = disk.identity()?;
        let mut state = match prior {
            Some(state) => state,
            None => State {
                home,
                seed: random().map_err(io::Error::other)?,
                issued: 0,
                previous_seeds: vec![],
                generation: 0,
                key: log.generation(),
                records: Boundary::default(),
                receipt: None,
                rewound: false,
                fresh_import: false,
                copies: BTreeMap::new(),
                originator: None,
                unbound: None,
                migrated: false,
                imported: false,
                progress: 0,
                origins: BTreeMap::new(),
            },
        };
        let proposed = if state.fresh_import && !state.migrated && state.key < log.generation() {
            let full = log.vault().clone();
            let mut prefix = full.clone();
            prefix.keys.truncate(state.key as usize + 1);
            log = Log::new(prefix);
            Some(full)
        } else {
            None
        };
        let mut rows = IndexMap::new();
        let mut keys = BTreeSet::new();
        let mut removed = BTreeSet::new();
        // Older companions kept just the tag. Their fresh install selected
        // the full inventory at a point in append order, possibly empty.
        // Single saves and import aliases already identify their own coverage.
        let mut recover = |log: &mut Log| {
            unresolved.retain(|id| log.signed_position(id).is_none());
            if !unresolved.is_empty() && unresolved.remove(&log.tag()) {
                log.pin();
            }
        };
        recover(&mut log);
        disk.replay(&state.records, |slot, save| {
            log.receive_with(&save, |id| disk.fetch(id))
                .map_err(io::Error::other)?;
            recover(&mut log);
            keys.extend(log.changed(&save.commitment).map_err(io::Error::other)?);
            removed.extend(log.removed(&save.commitment).map_err(io::Error::other)?);
            let row = Row::new(slot, &save);
            rows.insert(save.commitment, row);
            Ok(())
        })?;
        Self::remember_views(&mut log, &state)?;
        // Older versions accepted exact draft selections as receipts. Retain
        // their authenticated ranges for rollback checks, never as an ack.
        state.rewound |= state
            .receipt
            .as_ref()
            .is_some_and(|r| log.names_draft(&r.tag));
        let mut recovered_origin = false;
        for copy in state.copies.values() {
            // A pending delivery or receipt may also retain the original
            // selection. Keep it after both have advanced to the next edit.
            if !state.origins.contains_key(&copy.origin)
                && log.signed_position(&copy.origin).is_none()
                && log.contains(&copy.origin)
            {
                let have = log.selection(&copy.origin).map_err(io::Error::other)?;
                state.origins.insert(copy.origin.clone(), have);
                recovered_origin = true;
            }
            keys.extend(copy.view.files.keys().cloned())
        }
        let disagreement = disk
            .secret(log.vault(), ".pending-agreement", "agreement/3")?
            .is_some_and(|v| v != b"clear");
        let writer = log::writer(&state.seed);
        let next = rows
            .values()
            .filter(|r| r.writer == writer)
            .map(|r| r.seq)
            .max()
            .unwrap_or(0);
        // Moving or restoring an installation cannot recycle an issued ID.
        let renew = home != state.home || state.issued != next;
        if renew {
            state.renew_writer()?;
            state.home = home;
        }
        // Persist recovered coverage even on an idle tablet. Otherwise
        // every restart would have to search the same historical prefixes.
        if renew || recovered_origin {
            // Setup can still roll back the profile. Renew the writer
            // under exactly the key that authenticated the prior state.
            let mut sealing = proposed.as_ref().unwrap_or(log.vault()).clone();
            sealing.keys.truncate(opened_prefix);
            disk.commit(&sealing, &state)?;
        }
        let mut journal = Self {
            disk,
            log,
            proposed,
            state,
            rows,
            keys,
            removed,
            checked_pages: Default::default(),
            checked_ink: Default::default(),
            uncertain: false,
            disagreement,
            unverified_v2: BTreeMap::new(),
            pending_keys: Default::default(),
        };
        if !journal.state.imported {
            crate::legacy::disk::import(&mut journal)?;
            journal.state.imported = true;
            journal.commit()?;
        } else {
            journal.recover_v2_views()?;
        }
        journal.check_root()?;
        Ok(journal)
    }

    fn remember_views(log: &mut Log, state: &State) -> io::Result<()> {
        for (tag, have) in &state.origins {
            if !state.copies.values().any(|c| c.origin == *tag) {
                return Err(invalid());
            }
            log.remember(tag, have).map_err(io::Error::other)?;
        }
        if let Some(receipt) = &state.receipt {
            log.remember(&receipt.tag, &receipt.have)
                .map_err(io::Error::other)?;
        }
        if let Some(initial) = &state.unbound {
            log.remember(&initial.basis.tag, &initial.basis.have)
                .map_err(io::Error::other)?;
        }
        for copy in state.copies.values() {
            let mut remember =
                |s: &Selection| log.remember(&s.tag, &s.have).map_err(io::Error::other);
            remember(&copy.view.basis)?;
            for value in copy
                .view
                .files
                .values()
                .chain(copy.pending.iter().flat_map(|d| d.previous.files.values()))
            {
                if let Value::Pinned(s) = value {
                    remember(s)?
                }
            }
            if let Some(d) = &copy.pending {
                remember(&d.selection)?;
                remember(&d.previous.basis)?;
            }
        }
        Ok(())
    }

    pub fn disagreement(&self) -> bool {
        self.disagreement
    }

    pub fn install_blocked(&self) -> bool {
        self.disagreement || self.archive_pending() && self.awaiting_key()
    }

    pub(crate) fn require_agreement(&self) -> io::Result<()> {
        self.check_root()?;
        if self.install_blocked() {
            return Err(stale());
        }
        Ok(())
    }

    #[cfg(feature = "relay")]
    pub(crate) fn peer_input(&self) -> io::Result<(Log, [u8; 32], u32)> {
        self.check_root()?;
        Ok((self.log.clone(), self.state.seed, self.state.generation))
    }

    /// Replay from the authenticated append boundary on a separate handle.
    /// A later append or replacement invalidates the comparison.
    #[cfg(feature = "relay")]
    pub(crate) fn recheck(&self) -> io::Result<impl FnOnce() -> io::Result<Log> + Send + 'static> {
        self.check_root()?;
        self.disk
            .recheck(self.log.vault().clone(), self.state.records.clone())
    }

    #[cfg(feature = "relay")]
    pub(crate) fn verdict(&mut self, conflict: bool, rebuilt: Option<Log>) -> io::Result<()> {
        self.check_root()?;
        if let Some(mut log) = rebuilt {
            if log.tag() != self.log.tag() {
                return Err(stale());
            }
            Self::remember_views(&mut log, &self.state)?;
            self.log = log;
            self.pending_keys.take();
            self.checked_pages.get_mut().clear();
            self.checked_ink.get_mut().clear();
        }
        if self.disagreement == conflict {
            return Ok(());
        }
        let marker: &[u8] = if conflict { b"hold" } else { b"clear" };
        self.disk.store_secret(
            self.log.vault(),
            ".pending-agreement",
            "agreement/3",
            marker,
        )?;
        self.disagreement = conflict;
        self.commit()?;
        if conflict {
            eprintln!("The same saves produced different pages. Tablet files were left in place.");
        }
        Ok(())
    }

    pub fn check_root(&self) -> io::Result<()> {
        if self.uncertain {
            return Err(io::Error::other("Reopen the encrypted journal"));
        }
        self.disk.check()
    }

    pub(crate) fn root(&self) -> &Path {
        self.disk.root()
    }

    pub fn import_legacy(
        &mut self,
        rows: impl IntoIterator<Item = io::Result<(String, String, String, Vec<u8>)>>,
    ) -> io::Result<()> {
        self.check_root()?;
        crate::legacy::disk::export(self, rows)
    }

    // Authenticate old files before writing any state under the proposed
    // key. A mistyped key cannot strand the directory behind that key.
    pub(crate) fn begin_import(&mut self, verified_key: u32) -> io::Result<()> {
        if verified_key < self.log.generation() {
            if !self.rows.is_empty() {
                return Err(invalid());
            }
            let mut vault = self.log.vault().clone();
            self.proposed = Some(vault.clone());
            vault.keys.truncate(verified_key as usize + 1);
            self.log = Log::new(vault);
            self.checked_ink.get_mut().clear();
        }
        self.state.key = verified_key;
        self.state.fresh_import = true;
        self.commit()
    }

    pub(crate) fn import_history(
        &mut self,
        importer: crate::legacy::Importer,
        installs: Vec<crate::legacy::disk::Install>,
    ) -> io::Result<()> {
        self.check_root()?;
        // Import as a single transaction. Until the final state replacement,
        // a restart will always resume at the last complete notebook.
        let mut error = None;
        let mut installed: crate::legacy::InstalledPages = installs
            .iter()
            .map(|i| (i.installed.clone(), BTreeMap::new()))
            .collect();
        let result = importer.finish_installed(
            self.state.generation,
            |p| {
                if self.rows.contains_key(&p.save.commitment) {
                    // A later converted save can reuse an object created in
                    // this conversion, even if an earlier run published this
                    // particular save under different ciphertext addresses.
                    for (id, data) in p.objects {
                        self.disk
                            .stage(&id, &data)
                            .map_err(|_| "Could not stage imported object")?;
                    }
                    return Ok(());
                }
                if let Err(e) = self.write(&p.save, &p.objects) {
                    error = Some(e);
                    return Err("Could not save imported notebook");
                }
                self.uncertain = false;
                Ok(())
            },
            &mut installed,
        );
        if let Err(e) = result {
            self.uncertain = true;
            return Err(error.unwrap_or_else(|| io::Error::other(e)));
        }
        // This conversion already authenticated each physical installation.
        // Keep its negative result so a reboot need not convert it again.
        let mut unchanged = BTreeMap::new();
        for install in installs {
            if installed
                .get(&install.installed)
                .is_some_and(BTreeMap::is_empty)
            {
                unchanged.insert(install.writer.clone(), install.installed.clone());
            }
            let view = |id: &str| {
                Ok::<_, io::Error>(View {
                    id: id.to_owned(),
                    basis: self.selection(id)?,
                    files: BTreeMap::new(),
                })
            };
            let mut current = view(&install.installed)?;
            if let Some(files) = installed
                .remove(&install.installed)
                .filter(|m| !m.is_empty())
            {
                // Keep public legacy pins independent of local observations.
                current.id = capture::observation(&install.writer, &install.installed);
                for (key, (raw, aliases)) in files {
                    current
                        .files
                        .insert(key.clone(), self.legacy_value(&key, &raw, &aliases)?);
                }
            }
            let pending = install
                .pending
                .map(|p| {
                    Ok::<_, io::Error>(Delivery {
                        committed: p.committed,
                        writer: install.writer.clone(),
                        previous: view(&p.parent)?,
                        parent: p.parent,
                        selection: self.selection(&p.source)?,
                        source: p.source,
                        keys: p.keys,
                        held: BTreeSet::new(),
                    })
                })
                .transpose()?;
            self.log
                .remember(&current.basis.tag, &current.basis.have)
                .map_err(io::Error::other)?;
            if let Some(d) = &pending {
                self.log
                    .remember(&d.previous.basis.tag, &d.previous.basis.have)
                    .map_err(io::Error::other)?;
                self.log
                    .remember(&d.selection.tag, &d.selection.have)
                    .map_err(io::Error::other)?;
            }
            if install.provenance == Provenance::Editor && self.state.originator.is_none() {
                self.state.originator = Some(install.writer.clone())
            }
            self.state.copies.insert(
                install.writer,
                CopyState {
                    provenance: install.provenance,
                    origin: install.first,
                    view: current,
                    pending,
                    transferred: None,
                    latest: Some(install.installed),
                    stale: BTreeSet::new(),
                },
            );
        }
        self.commit()?;
        self.cache_unchanged_v2(&unchanged);
        Ok(())
    }

    pub fn originating_writer(&self) -> Option<&str> {
        self.state.originator.as_deref()
    }

    pub fn local_parent(&self) -> io::Result<&Path> {
        self.check_root()?;
        self.disk.root().parent().ok_or_else(invalid)
    }

    pub fn progress(&self) -> u64 {
        self.state.progress
    }

    pub fn log(&self) -> &Log {
        &self.log
    }

    pub fn ids(
        &self,
    ) -> impl ExactSizeIterator<Item = &String> + std::ops::Index<usize, Output = String> {
        self.rows.keys()
    }

    pub fn initial(&self) -> Option<&str> {
        self.rows.first().map(|(id, _)| id.as_str())
    }

    pub fn head(&self, local: &str) -> Option<String> {
        if local == self.log.scope() {
            return self.live_head(local);
        }
        self.state
            .copies
            .get(local)
            .map(|copy| copy.view.id.clone())
    }

    pub fn live_head(&self, scope: &str) -> Option<String> {
        (scope == self.log.scope() && !self.rows.is_empty() && !self.uncertain)
            .then(|| self.log.tag())
    }

    pub fn directory_head(&self, pin: &str) -> Option<String> {
        let committed = self.state.receipt.as_ref()?;
        let keys = self.log.keys(&committed.tag).ok()?;
        (self.is_confirmed(pin)
            && keys.iter().any(|k| k == "directory")
            && keys
                .iter()
                .all(|k| matches!(k.as_str(), "directory" | "templates")))
        .then(|| committed.tag.clone())
    }

    pub fn contains(&self, id: &str) -> bool {
        !self.uncertain && self.log.contains(id)
    }

    /// Resolve a v2 address to its immutable v3 commitment. A plain save
    /// is already canonical. An inventory tag has no single such address.
    pub fn commitment(&self, id: &str) -> Option<&str> {
        if self.uncertain {
            return None;
        }
        if let Some((stored, _)) = self.rows.get_key_value(id) {
            return Some(stored);
        }
        let (writer, seq) = self.log.signed_position(id)?;
        self.rows
            .iter()
            .find(|(_, row)| row.writer == writer && row.seq == seq)
            .map(|(id, _)| id.as_str())
    }

    pub fn live_contains(&self, scope: &str, id: &str) -> bool {
        scope == self.log.scope() && self.contains(id)
    }

    pub fn live_range(&self, scope: &str, first: &str, last: &str) -> bool {
        self.live_contains(scope, first)
            && self.contains(last)
            && self
                .log
                .selection(last)
                .is_ok_and(|have| self.included(first, &have))
    }

    fn included(&self, id: &str, have: &[Have]) -> bool {
        self.log
            .selection(id)
            .and_then(|s| log::missing(&s, have))
            .is_ok_and(|d| d.is_empty())
    }

    pub fn is_confirmed(&self, id: &str) -> bool {
        !self.state.rewound
            && self.contains(id)
            && self
                .state
                .receipt
                .as_ref()
                .is_some_and(|r| id == r.tag || self.included(id, &r.have))
    }

    pub fn fully_confirmed(&self) -> bool {
        !self.uncertain
            && !self.archive_pending()
            && !self.state.rewound
            && self
                .state
                .receipt
                .as_ref()
                .is_some_and(|r| self.log.tag() == r.tag)
    }

    pub fn confirmed_head(&self) -> Option<String> {
        self.state
            .receipt
            .as_ref()
            .filter(|r| !self.state.rewound && !self.archive_pending() && !r.have.is_empty())
            .map(|r| r.tag.clone())
    }

    pub fn unpublished(&self, writer: &str) -> bool {
        self.unverified_v2.contains_key(writer)
            || self.state.copies.get(writer).is_some_and(|c| {
                !c.stale.is_empty() || c.latest.as_deref().is_some_and(|id| !self.is_confirmed(id))
            })
    }

    pub fn inventory(&self) -> Inventory {
        Inventory {
            version: 3,
            generation: self.state.generation,
            have: self.log.have(),
            checkpoints: vec![],
            tag: self.log.tag(),
        }
    }

    pub fn package(&self, id: &str) -> io::Result<(Save, Objects)> {
        let save = self.save(id)?;
        let objects = self.disk.objects(&save)?;
        Ok((save, objects))
    }

    pub fn frontier(&self) -> Vec<String> {
        self.state
            .receipt
            .iter()
            .filter(|r| !self.state.rewound || !self.log.names_draft(&r.tag))
            .map(|r| r.tag.clone())
            .collect()
    }

    pub fn pending_keys(&self) -> BTreeSet<String> {
        let mut keys = self.unresolved();
        keys.extend(self.unverified_v2.values().flatten().cloned());
        for copy in self.state.copies.values() {
            keys.extend(copy.stale.iter().cloned());
        }
        keys
    }

    fn unresolved(&self) -> BTreeSet<String> {
        let mut keys = self
            .pending_keys
            .get_or_init(|| {
                let mut pending = self.log.pending().into_iter().collect::<BTreeSet<_>>();
                // Verify the actual PNG, including externally stored chunks,
                // once per signed selection. It stays in the original history.
                for (marker, asset) in self.log.retained_photos() {
                    let valid = asset.split_once('/').is_some_and(|(_, name)| {
                        self.read("", asset).is_ok_and(|data| {
                            data.is_some_and(|b| crate::catalogue::valid_image(name, &b))
                        })
                    });
                    if !valid {
                        pending.insert(marker.clone());
                    }
                }
                // A sparse overlay can be released by an unrelated predecessor.
                // Keep its page held without caching a temporary read failure.
                let held: Vec<_> = pending
                    .iter()
                    .filter_map(|key| key.strip_suffix("/overlay"))
                    .filter(|page| crate::catalogue::uuid(page))
                    .map(|page| format!("{page}/ink"))
                    .collect();
                pending.extend(held);
                let active = self.log.keys("").unwrap_or_default();
                let mut pages = self.checked_pages.borrow_mut();
                for p in active
                    .iter()
                    .map(|k| capture::page(k))
                    .filter(|p| crate::catalogue::uuid(p))
                    .collect::<BTreeSet<_>>()
                {
                    let ink = format!("{p}/ink");
                    if pending.contains(&ink) {
                        pages.remove(p);
                        continue;
                    }
                    // A change to the paper can hide or reveal an existing
                    // annotation without writing the page itself.
                    let excluded = self.log.excluded_from_page(p);
                    let valid = match pages.get(p) {
                        Some((prior, ok)) if excluded == Some(prior.as_slice()) => *ok,
                        _ => {
                            let ok = self.check_page("", p).is_ok();
                            if let Some(hidden) = excluded {
                                pages.insert(p.to_owned(), (hidden.to_vec(), ok));
                            } else {
                                pages.remove(p);
                            }
                            ok
                        }
                    };
                    if !valid {
                        pending.insert(ink);
                    }
                }
                pending
            })
            .clone();
        // A physical override can outlive its signed predecessor. Do not
        // release an unrecognized file just because the source is local.
        for (key, valid) in self.log.local_markers() {
            if !valid {
                continue;
            }
            if self.state.copies.values().any(|copy| {
                matches!(copy.view.files.get(key), Some(value) if !matches!(value, Value::Missing))
                    && !self
                        .local_metadata_keys(&copy.view.id)
                        .is_ok_and(|keys| keys.contains(key))
                    && !self.observed_backup(&copy.view, key).unwrap_or(false)
                    && !self.observed_photo_marker(&copy.view, key).unwrap_or(false)
            }) {
                keys.insert(key.into());
            }
        }
        keys
    }

    // A missing local backup on the second copy never means that an
    // active scene is missing. Keep comparing files that are present.
    pub fn local_backup(&self, pin: &str, key: &str) -> bool {
        let Some(page) = self.log.local_backups().get(key) else {
            return false;
        };
        let id = self.selected(pin);
        let Ok(have) = self.log.selection(id) else {
            return false;
        };
        self.log.same_lifetime(&format!("{page}/ink"), &have) && self.log.owns_backup(id, key, page)
    }

    /// A physical backup can predate the winning assignment. Every signed
    /// candidate must belong to this same live page before any can match.
    pub fn matches_local_backup(&self, pin: &str, key: &str, bytes: &[u8]) -> bool {
        self.local_backup(pin, key) && self.log.signed_backup(key, bytes)
    }

    fn observed_backup(&self, view: &View, key: &str) -> io::Result<bool> {
        let Some(page) = self.log.local_backups().get(key) else {
            return Ok(false);
        };
        let read = |k| self.read(&view.id, k)?.ok_or_else(invalid);
        let doc = read("document")?;
        let ink = format!("{page}/ink");
        Ok(self.log.same_lifetime(&ink, &view.basis.have)
            && self.verify_entry("", "document", &doc)?
            && self.log.signed_backup(key, &read(key)?)
            && crate::catalogue::document_pages(&read("content")?)
                .is_ok_and(|ids| ids.contains(page))
            && crate::ink::native_hash(&read(&ink)?).is_some())
    }

    // A captured marker may still be pinned to the tablet's copy. It must
    // be byte-for-byte the signed marker and safe for that exact copy too.
    fn observed_photo_marker(&self, view: &View, key: &str) -> io::Result<bool> {
        let read = |k| self.read(&view.id, k)?.ok_or_else(invalid);
        let doc = read("document")?;
        let raw = read(key)?;
        let Some((page, name)) = crate::catalogue::photo_marker(
            key,
            &raw,
            std::str::from_utf8(&doc).map_err(|_| invalid())?,
        ) else {
            return Ok(false);
        };
        let asset = format!("{page}/{name}");
        let ink = format!("{page}/ink");
        let keys = self.keys(&view.id);
        Ok(self.verify_entry("", key, &raw)?
            && self.log.same_lifetime(&ink, &view.basis.have)
            && !keys.iter().any(|&k| k != asset && k.eq_ignore_ascii_case(&asset))
            // A signed selection contains at most the single verified upload.
            // Compare bytes only where the physical copy overrides that history.
            && (!view.files.contains_key(&asset) || !keys.contains(asset.as_str()) || self.verify_entry("", &asset, &read(&asset)?)?)
            && crate::catalogue::unreferenced_photo(page, name, &read("content")?, &read(&ink)?))
    }

    pub fn has_pin_packets(&self, pins: &crate::Pins) -> bool {
        pins.tips(&self.log.scope())
            .is_none_or(|ids| ids.iter().all(|id| self.contains(id)))
    }

    pub fn covers_key(&self, key: &crate::RecoveryKey) -> bool {
        key.pinned_tips(&self.log.scope())
            .is_none_or(|ids| ids.iter().all(|id| self.is_confirmed(id)))
    }

    pub fn awaiting_key(&self) -> bool {
        self.proposed.is_some() || self.state.key != self.log.generation()
    }

    #[cfg(feature = "relay")]
    pub(crate) fn proposed(&self) -> Option<Vault> {
        self.proposed.clone()
    }

    #[cfg(feature = "relay")]
    pub(crate) fn verify_rotation(&mut self, archive: &crate::legacy::Importer) -> io::Result<()> {
        self.check_root()?;
        let vault = self.proposed.as_ref().ok_or_else(stale)?;
        if !crate::legacy::disk::verifies_rotation(archive, vault) {
            return Err(stale());
        }
        self.log
            .adopt_verified_vault(vault.clone())
            .map_err(io::Error::other)?;
        self.state.key = self.log.generation();
        self.proposed = None;
        self.commit()
    }

    fn write_context(&self) -> io::Result<crate::log::WriteContext<'_>> {
        Ok(crate::log::WriteContext {
            seed: &self.state.seed,
            seq: self.state.issued.checked_add(1).ok_or_else(invalid)?,
            previous: self.log.clock(),
            now: now()?,
            generation: self.state.generation,
        })
    }

    /// Prepare an exact local action. Only the exclusive commit below may
    /// expose its signed bytes outside the journal.
    fn prepare_at(&self, kind: &str, batch: Batch, observed: &[Have]) -> io::Result<Package> {
        self.check_root()?;
        self.log
            .prepare_at(self.write_context()?, kind, batch, observed)
            .map_err(io::Error::other)
    }

    fn write<'a>(
        &mut self,
        input: impl Into<log::Incoming<'a>>,
        objects: &Objects,
    ) -> io::Result<bool> {
        self.check_root()?;
        let input = input.into();
        let save = input.save();
        if save.objects.len() > 4096 || objects.len() > save.objects.len() {
            return Err(invalid());
        }
        let mut remaining = log::MAX_OBJECT_BYTES;
        for (id, bytes) in objects {
            if save.objects.binary_search(id).is_err() {
                return Err(invalid());
            }
            remaining = remaining.checked_sub(bytes.len()).ok_or_else(invalid)?;
            self.disk.stage(id, bytes)?;
        }
        let fresh = match self.log.receive_input(input, |id| match objects.get(id) {
            Some(bytes) => Ok(bytes.clone()),
            None => self.disk.fetch(id),
        }) {
            Ok(fresh) => fresh,
            Err(error) => {
                // A second signature for the same position is evidence of
                // a cloned writer. An unauthenticated tag or broken packet
                // alone must never retire an installation's signing key.
                if !self.rows.contains_key(&save.commitment)
                    && self
                        .rows
                        .values()
                        .any(|r| r.writer == save.writer && r.seq == save.seq)
                    && save.verify_route(&self.log.scope()).is_ok()
                {
                    self.isolate(save)?;
                }
                return Err(io::Error::other(error));
            }
        };
        if fresh {
            self.pending_keys.take();
        }
        if !fresh && self.save(&save.commitment)? == *save {
            return Ok(false);
        }
        // Until commit() returns, callers may neither issue another sequence
        // nor treat in-memory receipt of this edit as a durability guarantee.
        self.uncertain = true;
        let slot = self.disk.append(&mut self.state.records, save)?;
        for key in self
            .log
            .changed(&save.commitment)
            .map_err(io::Error::other)?
        {
            self.checked_pages.get_mut().remove(capture::page(&key));
            self.keys.insert(key);
        }
        self.removed.extend(
            self.log
                .removed(&save.commitment)
                .map_err(io::Error::other)?,
        );
        self.rows
            .insert(save.commitment.clone(), Row::new(slot, save));
        if save.writer == log::writer(&self.state.seed) {
            self.state.issued = self.state.issued.max(save.seq);
        }
        Ok(true)
    }

    /// Preserve both original signatures and every referenced object. Do
    /// not synthesize a new edit from incompatible physical predecessors.
    fn isolate(&mut self, other: &Save) -> io::Result<()> {
        let name = format!(".pending-conflict-{}", other.commitment);
        let binding = format!("conflict/3/{}", other.commitment);
        if self
            .disk
            .secret(self.log.vault(), &name, &binding)?
            .is_none()
        {
            self.disk.store_secret(
                self.log.vault(),
                &name,
                &binding,
                &serde_json::to_vec(other)?,
            )?;
        }
        let local = other.writer == log::writer(&self.state.seed);
        if local {
            self.state.renew_writer()?;
        }
        if local || !self.state.rewound {
            self.state.rewound = true;
            self.commit()?;
        }
        Ok(())
    }

    fn commit(&mut self) -> io::Result<()> {
        self.commit_warming(None)
    }

    fn commit_warming(&mut self, page: Option<&str>) -> io::Result<()> {
        self.uncertain = true;
        self.state.progress = self.state.progress.checked_add(1).ok_or_else(invalid)?;
        let overlap = page.and_then(|page| {
            // The caller owns the journal mutex; only Disk crosses threads.
            // The projection stays on its original thread (including its
            // single-hot drawing eviction slot). Neither task uses the other
            // task's mutable fields or touches the native notebook.
            let disk = &mut self.disk;
            let state = &self.state;
            let log = &self.log;
            let vault = log.vault();
            std::thread::scope(|scope| {
                #[cfg(test)]
                if OVERLAP_TEST.with(|mode| mode.get() == 1) {
                    return None; // deterministic failed thread creation
                }
                let handle = std::thread::Builder::new()
                    .spawn_scoped(scope, move || disk.commit(vault, state))
                    .ok()?;
                let warm = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    #[cfg(test)]
                    OVERLAP_TEST.with(|mode| {
                        let old = mode.replace(3);
                        assert_ne!(old, 2, "injected projection panic");
                    });
                    log.warm_page_projection(page);
                }));
                let result = handle.join()
                    .map_err(|_| io::Error::other("Journal commit panicked"))
                    .and_then(|result| result);
                Some(result.and_then(|_| warm.map_err(|_| io::Error::other("Reopen after projection panic"))))
            })
        });
        // If thread creation failed, no worker ran; same durable write once.
        match overlap {
            Some(result) => result?,
            None => self.disk.commit(self.log.vault(), &self.state)?,
        }
        self.uncertain = false;
        Ok(())
    }

    /// Accept a complete verified package. Receipt from a peer never claims
    /// acknowledgement by the relay.
    pub fn receive(&mut self, save: &Save, objects: &Objects) -> io::Result<()> {
        if self.write(save, objects)? {
            self.commit()?;
        }
        Ok(())
    }

    /// Group a verified relay page under a single durable boundary. A
    /// malformed tail cannot discard the preceding complete saves.
    #[cfg(feature = "relay")]
    pub(crate) fn receive_page<'a>(
        &mut self,
        saves: impl IntoIterator<Item = impl Into<log::Incoming<'a>>>,
        offered: Option<&Inventory>,
    ) -> io::Result<()> {
        let mut changed = false;
        let prior = self.state.receipt.as_ref().filter(|receipt| {
            offered.is_some()
                && self.pending_keys.get().is_some_and(BTreeSet::is_empty)
                && self.state.copies.len() == 1
                && self.state.copies.values().all(|copy|
                    copy.pending.is_none() && copy.stale.is_empty()
                    && copy.view.basis.tag == receipt.tag)
                && self.unverified_v2.is_empty()
                && self.fully_confirmed()
        }).map(|receipt| receipt.tag.clone());
        let mut warm = None;
        let mut first = true;
        for incoming in saves {
            let input: log::Incoming<'a> = incoming.into();
            let save = input.save();
            match self.write(input, &Objects::new()) {
                Ok(fresh) => {
                    changed |= fresh;
                    self.uncertain = false;
                    warm = prior.as_ref().filter(|_| first && fresh && save.objects.is_empty())
                        .and_then(|tag| {
                            if self.log.kind(&save.commitment) != Some("edit")
                                || self.log.names_draft(&save.commitment)
                                || self.log.legacy_pin(&save.commitment).is_some()
                                || save.generation != self.state.generation
                            {
                                return None;
                            }
                            let keys = self.log.changed(&save.commitment).ok()?;
                            let page = keys.iter().find_map(|k| k.strip_suffix("/ink"))?;
                            if !crate::catalogue::uuid(page)
                                || keys.iter().any(|k| match k.split_once('/') {
                                    Some((p, "ink" | "overlay")) => p != page,
                                    _ => true,
                                })
                                || !self.log.removed(&save.commitment).ok()?.is_empty()
                                || !self.checked_ink.borrow().iter().any(|row|
                                    row.tag == *tag && row.page == page)
                            {
                                return None;
                            }
                            Some(page.to_owned())
                        });
                    first = false;
                }
                Err(e) => {
                    if changed && !self.uncertain {
                        self.commit()?;
                    }
                    return Err(e);
                }
            }
        }
        if changed {
            // A complete warm answer can confirm the head in this same
            // durable state write. Keep the normal two-step boundary for
            // generation changes, imports, rewinds, or large state files.
            if let Some(head) = offered.filter(|head| {
                self.state.receipt.is_some()
                    && !self.state.rewound
                    && !self.state.fresh_import
                    && !self.awaiting_key()
                    && self.state.generation == head.generation
                    && self.state.key == self.log.generation()
                    && self.state.previous_seeds.is_empty()
                    && self.disk.room_for_receipt(head)
            }) {
                let warm = warm.as_deref().filter(|_| head.tag == self.log.tag()
                    && head.have == self.log.have() && !self.install_blocked()
                    && !self.archive_pending());
                match self.commit_receipt(head, warm) {
                    Ok(true) => return Ok(()),
                    // A mismatched inventory must not discard the separately
                    // verified saves. Never retry an uncertain write.
                    Err(error) if self.uncertain => return Err(error),
                    _ => (),
                }
            }
            self.commit()?;
        }
        Ok(())
    }

    pub fn save(&self, id: &str) -> io::Result<Save> {
        self.check_root()?;
        let row = self.rows.get(id).ok_or_else(invalid)?;
        self.disk.save(row.slot)
    }

    pub fn object(&self, id: &str) -> io::Result<Vec<u8>> {
        self.check_root()?;
        self.disk.object(id)
    }

    /// Only an exact, independently verified inventory can advance the
    /// acknowledged boundary. Keep old receipts across a relay rewind.
    pub fn confirm(&mut self, inventory: &Inventory) -> io::Result<()> {
        self.check_root()?;
        self.commit_receipt(inventory, None).map(drop)
    }

    /// Verify the inventory fingerprint before changing the durable receipt.
    /// Return false when the receipt was already confirmed.
    fn commit_receipt(&mut self, inventory: &Inventory, warm: Option<&str>) -> io::Result<bool> {
        let Inventory {
            version,
            generation,
            have,
            tag,
            ..
        } = inventory;
        if *version != 3
            || *generation < self.state.generation
            || self
                .state
                .receipt
                .as_ref()
                .is_some_and(|r| !log::missing(&r.have, have).is_ok_and(|d| d.is_empty()))
        {
            return Err(stale());
        }
        if !self.state.rewound
            && (!self.state.fresh_import || !self.state.migrated || have.is_empty())
            && self
                .state
                .receipt
                .as_ref()
                .is_some_and(|r| r.tag == *tag && r.have == *have)
            && self.state.generation == *generation
            && (!self.awaiting_key() || self.archive_pending())
        {
            return Ok(false);
        }
        self.log
            .remember_inventory(inventory)
            .map_err(io::Error::other)?;
        let previous_seeds =
            (self.log.have() == *have).then(|| std::mem::take(&mut self.state.previous_seeds));
        let previous_generation = self.state.generation;
        let previous_key = self.state.key;
        let previous_fresh_import = self.state.fresh_import;
        self.state.generation = *generation;
        if !self.archive_pending() {
            self.state.key = self.log.generation();
        }
        let prior_receipt = self.state.receipt.replace(Selection {
            tag: tag.clone(),
            have: have.clone(),
        });
        let previous_rewound = std::mem::take(&mut self.state.rewound);
        if self.state.migrated && !have.is_empty() {
            self.state.fresh_import = false;
        }
        if let Err(error) = self.commit_warming(warm) {
            // Even advisory access must not expose an uncertain receipt.
            self.state.receipt = prior_receipt;
            self.state.rewound = previous_rewound;
            self.state.generation = previous_generation;
            self.state.key = previous_key;
            self.state.fresh_import = previous_fresh_import;
            if let Some(seeds) = previous_seeds {
                self.state.previous_seeds = seeds;
            }
            return Err(error);
        }
        Ok(true)
    }

    /// A single new local record can use the last verified receipt as a
    /// write precondition. Do not scan all rows or reseal a pending save.
    #[cfg(feature = "relay")]
    pub(crate) fn fresh_upload(
        &self,
        tag: &str,
        generation: u32,
    ) -> io::Result<Option<(Save, Vec<Have>)>> {
        let (Some(receipt), Some((id, row))) = (&self.state.receipt, self.rows.last()) else {
            return Ok(None);
        };
        if receipt.tag != tag
            || self.state.generation != generation
            || self.state.rewound
            || self.state.fresh_import
            || self.disagreement
            || self.awaiting_key()
            || row.edit_bytes > 64 << 10
            || log::includes(&receipt.have, &row.writer, row.seq)
            || row.writer != log::writer(&self.state.seed)
        {
            return Ok(None);
        }
        let mut selected = receipt.have.clone();
        log::observe(&mut selected, &row.writer, row.seq);
        // The previous exchange had no held keys. The only new record is
        // already durable and eligible for an ordinary upload. Installation
        // and the next confirmed boundary still check the current blockers.
        if self.log.have() != selected {
            return Ok(None);
        }
        let save = self.save(id)?;
        Ok(
            (save.objects.is_empty() && self.current_encryption(&save, generation)?)
                .then_some((save, selected)),
        )
    }

    #[cfg(feature = "relay")]
    fn current_encryption(&self, save: &Save, generation: u32) -> io::Result<bool> {
        use base64::{engine::general_purpose::STANDARD, Engine};
        // The conversion may predate the new vault key even when the
        // account generation number is already current.
        Ok(save.generation == generation
            && (self.log.generation() == 0
                || self
                    .log
                    .vault()
                    .generation(&STANDARD.decode(&save.header).map_err(|_| invalid())?)
                    .map_err(io::Error::other)?
                    == self.log.generation() as usize))
    }

    #[cfg(feature = "relay")]
    pub(crate) fn upload(&mut self, id: &str, generation: u32) -> io::Result<Save> {
        if self.archive_pending() {
            return Err(stale());
        }
        let save = self.save(id)?;
        if self.current_encryption(&save, generation)? {
            return Ok(save);
        }
        if save.generation > generation {
            return Err(stale());
        }
        let objects = self.disk.objects(&save)?;
        let seed = match std::iter::once(&self.state.seed)
            .chain(&self.state.previous_seeds)
            .find(|s| log::writer(s) == save.writer)
        {
            Some(seed) => *seed,
            None => crate::legacy::writer_seed(self.log.vault(), &save, &objects)
                .map_err(io::Error::other)?,
        };
        let package = self
            .log
            .reseal(&seed, generation, &save, &objects)
            .map_err(io::Error::other)?;
        self.receive(&package.save, &package.objects)?;
        Ok(package.save)
    }

    #[cfg(feature = "relay")]
    pub(crate) fn stage(&self, id: &str, bytes: &[u8]) -> io::Result<()> {
        self.check_root()?;
        self.disk.stage(id, bytes)
    }

    #[cfg(feature = "relay")]
    pub(crate) fn edit_bytes(&self, start: usize, covered: &[Have]) -> u64 {
        // The insertion order is stable across repacking. The normal idle
        // poll examines at most 255 new saves, never the objects they name.
        self.rows
            .values()
            .skip(start)
            .filter(|row| !log::includes(covered, &row.writer, row.seq))
            .map(|row| row.edit_bytes)
            .sum()
    }

    #[cfg(feature = "relay")]
    pub(crate) fn ordered(&self, have: &[Have]) -> Vec<String> {
        let mut rows = self
            .rows
            .iter()
            .filter(|(_, r)| log::includes(have, &r.writer, r.seq))
            .collect::<Vec<_>>();
        rows.sort_unstable_by_key(|(_, r)| (&r.writer, r.seq));
        rows.into_iter().map(|(id, _)| id.clone()).collect()
    }

    #[cfg(feature = "relay")]
    pub(crate) fn refresh_packages(&self, generation: u32) -> bool {
        self.state.fresh_import || generation > self.state.generation
    }

    #[cfg(feature = "relay")]
    pub(crate) fn rewind(&mut self) -> io::Result<()> {
        if !self.state.rewound {
            self.state.rewound = true;
            self.commit()?
        }
        Ok(())
    }

    #[cfg(feature = "relay")]
    pub(crate) fn receipt(&self) -> &[Have] {
        self.state
            .receipt
            .as_ref()
            .map_or(&[], |s| s.have.as_slice())
    }

    /// An inventory only covers the new stream. A locally converted v2
    /// journal can be missing an old peer's suffix, even if every local
    /// commitment already appears in that inventory.
    pub fn archive_pending(&self) -> bool {
        self.state.fresh_import && !self.state.migrated
    }

    #[cfg(feature = "relay")]
    pub(crate) fn check_import(&mut self, pin: Option<&str>, retired: bool) -> io::Result<bool> {
        let needed = self.archive_pending()
            || !self.state.migrated
                && match pin {
                    Some(id) => !self.rows.contains_key(id),
                    // An unpinned recovery key can see an imported document
                    // header while a previous transfer still lacks its tail.
                    None => {
                        self.rows.is_empty()
                            || !retired && self.ids().any(|id| self.log.legacy_pin(id).is_some())
                    }
                };
        if !needed || !retired {
            return Ok(needed);
        }
        // A converted directory keeps each notebook's original v2 pin.
        // After the relay explicitly retires import, a new cache may use
        // the signed closing alias of a fully verified save. A local v2
        // conversion still needs the archive, even with an equal receipt.
        self.require_agreement()?;
        let pin = pin.ok_or_else(stale)?;
        if !self.fully_confirmed()
            || self.awaiting_key()
            || !self.is_confirmed(pin)
            || self.commitment(pin).and_then(|id| self.log.legacy_pin(id)) != Some(pin)
        {
            return Err(stale());
        }
        self.migrated()?;
        Ok(false)
    }

    #[cfg(feature = "relay")]
    pub(crate) fn migrated(&mut self) -> io::Result<()> {
        // After retirement, the closing alias can arrive without the old packets.
        // Verify the combined selection before recording any success.
        self.log.state_hash().map_err(io::Error::other)?;
        self.state.migrated = true;
        self.state.key = self.log.generation();
        if !self.receipt().is_empty() {
            self.state.fresh_import = false;
        }
        self.commit()
    }

    #[cfg(feature = "relay")]
    pub(crate) fn interrupted(&self) -> bool {
        self.state
            .copies
            .values()
            .any(|copy| copy.pending.is_some())
    }

    pub fn publish(&mut self, kind: &str, batch: Batch) -> io::Result<String> {
        if batch.is_empty() {
            return Err(invalid());
        }
        let p = self.prepare_at(kind, batch, &self.log.have())?;
        self.receive(&p.save, &p.objects)?;
        Ok(p.save.commitment)
    }

    fn view(&self, id: &str) -> Option<&View> {
        if let Some(view) = self.state.unbound.as_ref().filter(|v| v.id == id) {
            return Some(view);
        }
        self.state.copies.values().find_map(|c| {
            if c.view.id == id {
                Some(&c.view)
            } else {
                c.pending
                    .as_ref()
                    .map(|d| &d.previous)
                    .filter(|v| v.id == id)
            }
        })
    }

    fn selected<'a>(&'a self, id: &'a str) -> &'a str {
        self.view(id).map_or(id, |view| &view.basis.tag)
    }

    pub fn keys(&self, id: &str) -> BTreeSet<&str> {
        let mut keys = self
            .log
            .keys(self.selected(id))
            .unwrap_or_default()
            .into_iter()
            .filter_map(|k| self.keys.get(&k).map(String::as_str))
            .collect::<BTreeSet<_>>();
        if let Some(view) = self.view(id) {
            for (k, v) in &view.files {
                if matches!(v, Value::Missing) {
                    keys.remove(k.as_str());
                } else {
                    keys.insert(k.as_str());
                }
            }
        }
        keys
    }

    fn materialize(&self, version: &str, key: &str) -> io::Result<Option<Vec<u8>>> {
        self.log
            .read(version, key, |id| self.disk.fetch(id))
            .map_err(io::Error::other)
    }

    pub fn read(&self, id: &str, key: &str) -> io::Result<Option<Vec<u8>>> {
        if self.view(id).is_none() {
            self.check_root()?;
            return self.materialize(id, key);
        }
        let mut bytes = Vec::new();
        Ok(self.copy_file(id, key, &mut bytes)?.then_some(bytes))
    }

    fn visit_chunks(
        &self,
        key: &str,
        chunks: &[String],
        mut emit: impl FnMut(&[u8]) -> io::Result<()>,
    ) -> io::Result<()> {
        let binding = format!("physical/3/{key}");
        for id in chunks {
            let data = self.disk.object(id)?;
            let piece = self
                .log
                .vault()
                .decrypt(Kind::Data, &data, &binding)
                .map_err(io::Error::other)?;
            emit(&piece)?;
        }
        Ok(())
    }

    fn visit_file(
        &self,
        id: &str,
        key: &str,
        mut emit: impl FnMut(&[u8]) -> io::Result<()>,
    ) -> io::Result<bool> {
        self.check_root()?;
        let version = match self.view(id).and_then(|view| view.files.get(key)) {
            Some(Value::Missing) => return Ok(false),
            Some(Value::At(save)) => save,
            Some(Value::Pinned(s)) => &s.tag,
            Some(Value::Exact(chunks) | Value::Legacy(chunks, _)) => {
                self.visit_chunks(key, chunks, &mut emit)?;
                return Ok(true);
            }
            None => self.selected(id),
        };
        let mut output_error = None;
        self.log
            .read_into(
                version,
                key,
                |id| self.disk.fetch(id),
                |piece| {
                    emit(piece).map_err(|error| {
                        output_error = Some(error);
                        "File output failed"
                    })
                },
            )
            .map_err(|e| output_error.unwrap_or_else(|| io::Error::other(e)))
    }

    /// Write to a private staging file. Only publish it on Ok(true), once
    /// all the pieces and the digest of the complete file are verified.
    pub fn copy_file(&self, id: &str, key: &str, mut output: impl Write) -> io::Result<bool> {
        self.visit_file(id, key, |piece| output.write_all(piece))
    }

    /// Compare a staged tablet source without collecting either file.
    pub fn verify_source(&self, id: &str, key: &str, mut reader: impl Read) -> io::Result<bool> {
        if !matches!(key, "pdf" | "epub") {
            return Err(invalid());
        }
        let mut buffer = vec![0; 64 << 10];
        let mut same = true;
        let found = self.visit_file(id, key, |piece| {
            for expected in piece.chunks(buffer.len()) {
                if !same {
                    break;
                }
                let block = &mut buffer[..expected.len()];
                match reader.read_exact(block) {
                    Ok(()) => same = block == expected,
                    Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => same = false,
                    Err(e) => return Err(e),
                }
            }
            Ok(())
        })?;
        if !found || !same {
            return Ok(false);
        }
        match reader.read_exact(&mut buffer[..1]) {
            Ok(()) => Ok(false),
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => Ok(true),
            Err(e) => Err(e),
        }
    }

    pub fn verify_entry(&self, id: &str, key: &str, bytes: &[u8]) -> io::Result<bool> {
        let mut left = Some(bytes);
        let found = self.visit_file(id, key, |piece| {
            left = left.and_then(|v| v.strip_prefix(piece));
            Ok(())
        })?;
        Ok(found && left == Some(&[]))
    }

    pub fn matches_entry(&self, id: &str, key: &str, bytes: &[u8]) -> bool {
        self.verify_entry(id, key, bytes).unwrap_or(false)
    }

    pub fn with_shared_reads<T>(&mut self, read: impl FnOnce(&mut Self) -> T) -> T {
        read(self)
    }

    pub fn file_versions(&self, tip: &str, stop: &str, key: &str) -> io::Result<Vec<String>> {
        if !self.live_range(&self.log.scope(), stop, tip) || !self.is_confirmed(tip) {
            return Err(stale());
        }
        Ok(self.file_saves_since(tip, stop, key))
    }

    pub fn file_saves_since(&self, tip: &str, from: &str, key: &str) -> Vec<String> {
        let Ok(all) = self.log.selection(self.selected(tip)) else {
            return vec![];
        };
        let prior = self.log.selection(self.selected(from)).unwrap_or_default();
        let Ok(range) = log::missing(&all, &prior) else {
            return vec![];
        };
        self.log
            .versions()
            .into_iter()
            .rev()
            .filter(|id| {
                self.rows
                    .get(id)
                    .is_some_and(|r| log::includes(&range, &r.writer, r.seq))
                    && self
                        .log
                        .changed(id)
                        .is_ok_and(|keys| keys.iter().any(|k| k == key))
            })
            .collect()
    }

    pub fn latest_save(&self, key: &str) -> Option<String> {
        self.log.versions().into_iter().rev().find(|id| {
            self.log
                .changed(id)
                .is_ok_and(|keys| keys.iter().any(|k| k == key))
        })
    }

    pub fn saw(&self, tip: &str, key: &str, bytes: &[u8]) -> bool {
        self.matches_entry(tip, key, bytes)
            || self
                .file_saves_since(tip, "new", key)
                .iter()
                .any(|id| self.matches_entry(id, key, bytes))
    }

    pub fn local_copy(&self, writer: &str, document: &str) -> io::Result<(String, Vault)> {
        self.check_root()?;
        if self.awaiting_key() {
            return Err(stale());
        }
        self.log.vault().local_copy(writer, document)
    }

    pub fn enrollment(&self, writer: &str) -> io::Result<Option<Vec<u8>>> {
        self.disk.secret(
            self.log.vault(),
            ".pending-books",
            &format!("books/1/{writer}"),
        )
    }
    pub fn save_enrollment(&mut self, writer: &str, bytes: &[u8]) -> io::Result<()> {
        self.check_root()?;
        self.disk.store_secret(
            self.log.vault(),
            ".pending-books",
            &format!("books/1/{writer}"),
            bytes,
        )
    }
}

impl Vault {
    /// Unregistered tablet data has a separate, reproducible encrypted scope.
    pub fn local_copy(&self, writer: &str, document: &str) -> io::Result<(String, Vault)> {
        if !identifier(writer, 32) || !crate::catalogue::uuid(document) {
            return Err(invalid());
        }
        let key = self.keys.last().unwrap().clone();
        let digest = Sha256::new()
            .chain_update(b"weft/local/1")
            .chain_update(self.scope)
            .chain_update(key.id)
            .chain_update(writer)
            .chain_update(document)
            .finalize();
        let scope = digest[..16].try_into().unwrap();
        Ok((
            hex::encode(scope),
            Vault {
                scope,
                keys: vec![key],
            },
        ))
    }
}
