//! The order here is capture order on this device. The relay cursor may lag
//! behind it. Only the authenticated parents determine revision ancestry.
use super::*;
mod capture;
#[cfg(feature = "relay")]
mod rotation;
use std::collections::HashMap;
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

#[cfg(feature = "relay")]
#[derive(Debug, PartialEq, Eq)]
pub enum SiblingCapture {
    /// Some bytes are still only on the stock filesystem.
    Pending,
    /// Safe for another stock pass, but not for sidecar removal.
    Captured,
    Merged(String),
}

pub struct Delivery {
    pub committed: bool,
    pub parent: String,
    pub source: String,
    pub keys: Vec<String>,
    writer: String,
    sealed: Vec<u8>,
}

pub(crate) const GROUP: usize = 32;
pub(crate) const SMALL: usize = 4096;

fn unpack(bytes: &[u8]) -> io::Result<[&[u8]; GROUP]> {
    let (packets, tail) = postcard::take_from_bytes::<[&[u8]; GROUP]>(bytes)
        .map_err(|_| io::Error::other(INVALID))?;
    if !tail.is_empty() || packets.iter().any(|p| p.len() > SMALL) {
        return Err(io::Error::other(INVALID));
    }
    Ok(packets)
}

struct Shared {
    id: String,
    sealed: Vec<u8>,
    changes: Changes,
}

pub struct Journal {
    shared: Option<std::sync::Mutex<Option<Shared>>>,
    root: PathBuf,
    lock: File,
    history: History,
    packs: HashMap<usize, PathBuf>,
    batches: HashMap<usize, PathBuf>,
    uncertain: bool,
}

impl Vault {
    /// An unpublished device history has its own authenticated scope.
    /// A key rotation starts a new local history. Open older ones with
    /// the matching prefix of the directory recovery key.
    pub fn local_copy(&self, writer: &str, document: &str) -> io::Result<(String, Vault)> {
        if !identifier(writer, 32) || !crate::catalogue::uuid(document) {
            return Err(io::Error::other(INVALID));
        }
        let key = self.keys.last().unwrap().clone();
        let digest = Sha256::new()
            .chain_update(b"weft/local/1")
            .chain_update(self.scope)
            .chain_update(key.id)
            .chain_update(writer)
            .chain_update(document)
            .finalize();
        let scope: [u8; 16] = digest[..16].try_into().unwrap();
        Ok((
            hex::encode(scope),
            Vault {
                scope,
                keys: vec![key],
            },
        ))
    }
}

impl Journal {
    pub fn open(dir: &Path, vault: Vault) -> io::Result<Self> {
        if !dir.symlink_metadata()?.is_dir() {
            return Err(io::Error::other(INVALID));
        }
        let root = dir.canonicalize()?;
        let lock = File::open(&root)?;
        lock.try_lock()?;
        let mut log = Self {
            shared: None,
            root,
            lock,
            history: History::new(vault),
            packs: HashMap::new(),
            batches: HashMap::new(),
            uncertain: false,
        };
        let mut paths = fs::read_dir(&log.root)?
            .map(|e| e.map(|e| e.path()))
            .collect::<io::Result<Vec<_>>>()?;
        paths.sort_unstable();
        let mut leftovers = Vec::new();
        for path in paths {
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| io::Error::other(INVALID))?;
            if name.starts_with(".pending-") {
                if name.starts_with(".pending-capture-") && path.symlink_metadata()?.is_dir() {
                    fs::remove_dir_all(path)?;
                }
                continue;
            }
            let (_, id) = name
                .split_once('.')
                .ok_or_else(|| io::Error::other(INVALID))?;
            let slot = log.ids().len();
            if let Some(last) = id.strip_prefix('@') {
                if path != log.path(slot, id) {
                    return Err(io::Error::other(INVALID));
                }
                log.load_capture(&path, last)?;
            } else if let Some(hash) = id.strip_prefix('+') {
                // '+' sorts before the loose files it replaces.
                let bytes = read_pack(&path)?;
                if !slot.is_multiple_of(GROUP)
                    || path != log.path(slot, id)
                    || Vault::id(&bytes) != hash
                {
                    return Err(io::Error::other(INVALID));
                }
                for sealed in unpack(&bytes)? {
                    let key = Vault::id(sealed);
                    if log.history.contains(&key) {
                        return Err(io::Error::other(INVALID));
                    }
                    log.accept(&key, sealed, false, None)?;
                }
                log.packs.insert(slot / GROUP, path);
            } else if let Some(old) = log.history.entries.get_index_of(id) {
                // A crash may have left some loose originals beside the pack.
                if path != log.path(old, id)
                    || !log.packs.contains_key(&(old / GROUP))
                    || Vault::id(&read_bounded(&path, SMALL)?) != id
                {
                    return Err(io::Error::other(INVALID));
                }
                leftovers.push(old);
            } else {
                if path != log.path(slot, id) {
                    return Err(io::Error::other("Incomplete local journal"));
                }
                log.accept(id, &read_packet(&path)?, false, None)?;
            }
        }
        // A prior process may have exited between rename and directory sync.
        log.lock.sync_all()?;
        log.check_root()?;
        for slot in leftovers {
            log.remove_original(slot)?;
        }
        // Older builds kept one unnamed receipt. It belongs to the writer
        // authenticated inside the packet, even if another writer opens first.
        let old = log.root.join(".pending-delivery");
        if old.try_exists()? {
            let bytes = read_packet(&old)?;
            let packet =
                decode(&log.history.vault, &Vault::id(&bytes), &bytes).map_err(io::Error::other)?;
            let writer = &packet.header.branch;
            let path = log.delivery_path(writer);
            if packet.header.action != Action::Adopt
                || log.history.tip(writer).is_none()
                || path.try_exists()?
            {
                return Err(io::Error::other(INVALID));
            }
            fs::rename(old, path)?;
            log.lock.sync_all()?;
        }
        log.compact()?;
        #[cfg(feature = "relay")]
        log.load_frontier();
        Ok(log)
    }

    pub fn check_root(&self) -> io::Result<()> {
        let pinned = self.lock.metadata()?;
        let named = self.root.symlink_metadata()?;
        if pinned.dev() != named.dev() || pinned.ino() != named.ino() {
            return Err(io::Error::other("Journal directory changed"));
        }
        Ok(())
    }

    /// Only native files retired before the first shared catalogue may
    /// stay private. Any page save on any branch takes precedence.
    pub fn retired_originals(
        &self,
        library: &str,
        local: &serde_json::Value,
    ) -> io::Result<BTreeSet<String>> {
        fn deleted(content: &serde_json::Value) -> BTreeSet<String> {
            content["cPages"]["pages"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|row| {
                    content["formatVersion"] == 2 && crate::catalogue::deleted(row) == Some(true)
                })
                .filter_map(|row| row["id"].as_str().map(str::to_owned))
                .collect()
        }
        let mut ids = deleted(local);
        if ids.is_empty() {
            return Ok(ids);
        }
        let Some(head) = self.history.live_head(library) else {
            return Ok(BTreeSet::new());
        };
        let first = self.history.file_saves_since(&head, ROOT, "content").last();
        for id in first.into_iter().chain([head.as_str()]) {
            let Some(bytes) = self.read(id, "content")? else {
                return Ok(BTreeSet::new());
            };
            let content = serde_json::from_slice(&bytes)?;
            crate::catalogue::document_order(&content).ok_or_else(|| io::Error::other(INVALID))?;
            let retired = deleted(&content);
            ids.retain(|id| retired.contains(id));
        }
        for key in self.history.entries.values().flat_map(|e| e.files.keys()) {
            ids.remove(page(key));
        }
        Ok(ids)
    }

    /// Locate a private sibling archive only while the journal directory is unchanged.
    pub fn local_parent(&self) -> io::Result<&Path> {
        self.check_root()?;
        self.root.parent().ok_or_else(|| io::Error::other(INVALID))
    }

    fn path(&self, slot: usize, id: &str) -> PathBuf {
        self.root.join(format!("{slot:016x}.{id}"))
    }

    pub fn history(&self) -> &History {
        &self.history
    }
    pub fn ids(
        &self,
    ) -> impl ExactSizeIterator<Item = &String> + std::ops::Index<usize, Output = String> {
        self.history.entries.keys()
    }

    pub fn route(&self, id: &str) -> Option<(&str, &str)> {
        let h = &self.history.entries.get(id)?.header;
        Some((&h.branch, &h.parent))
    }

    #[cfg(feature = "relay")]
    pub(crate) fn is_part(&self, id: &str) -> bool {
        self.history.entries[id].header.action == Action::Part
    }

    // Enrollment may pin an older live revision whose exact files were
    // verified on disk. Like an offline fork it can arrive after a newer edit.
    pub fn fork_writer(&mut self, writer: &str, pin: Option<&str>) -> io::Result<()> {
        self.fork(writer, pin, Action::Replica)
    }

    pub fn fork_import(&mut self, writer: &str, pin: &str) -> io::Result<()> {
        self.fork(writer, Some(pin), Action::Import)
    }

    pub fn fork_mirror(&mut self, writer: &str, pin: Option<&str>) -> io::Result<()> {
        self.fork(writer, pin, Action::Mirror)
    }

    fn fork(&mut self, writer: &str, pin: Option<&str>, action: Action) -> io::Result<()> {
        if self.history.entries.is_empty() {
            return Ok(());
        }
        if let Some(branch) = self.history.heads.get(writer) {
            if branch.name.is_some() {
                return Err(io::Error::other(STALE));
            }
            return if branch.kind == action
                || action == Action::Replica && matches!(branch.kind, Action::Fork | Action::Import)
            {
                Ok(())
            } else {
                Err(io::Error::other(STALE))
            };
        }
        let parent = pin
            .map(str::to_owned)
            .or_else(|| self.history.head(&self.history.live))
            .ok_or_else(|| io::Error::other(STALE))?;
        let fork = self
            .history
            .prepare(writer.into(), parent, action, String::new(), Changes::new())
            .map_err(io::Error::other)?;
        self.append(&Vault::id(&fork), &fork)
    }

    /// Compare the entire inventory at enrollment, including files absent
    /// from this tablet. Later captures intentionally ignore missing paths.
    pub fn keys<'a>(&'a self, tip: &'a str) -> BTreeSet<&'a str> {
        self.history.keys(tip)
    }

    fn remove_original(&self, slot: usize) -> io::Result<()> {
        let id = &self.ids()[slot];
        let path = self.path(slot, id);
        if Vault::id(&read_bounded(&path, SMALL)?) != *id {
            return Err(io::Error::other(INVALID));
        }
        self.check_root()?;
        fs::remove_file(path)
    }

    fn write_pack(&mut self, start: usize, packets: [&[u8]; GROUP]) -> io::Result<()> {
        let bytes = postcard::to_allocvec(&packets).map_err(io::Error::other)?;
        let pack = self.path(start, &format!("+{}", Vault::id(&bytes)));
        self.persist(&pack, &bytes)?;
        self.uncertain = true;
        let written = read_pack(&pack)?;
        if written != bytes || unpack(&written)? != packets {
            return Err(io::Error::other(INVALID));
        }
        self.check_root()?;
        self.packs.insert(start / GROUP, pack);
        self.uncertain = false;
        Ok(())
    }

    /// Pack complete groups without changing a single encrypted receipt.
    pub fn compact(&mut self) -> io::Result<()> {
        'groups: for group in 0..self.history.entries.len() / GROUP {
            if self.packs.contains_key(&group) {
                continue;
            }
            let start = group * GROUP;
            let mut packets = [const { Vec::new() }; GROUP];
            for (i, packet) in packets.iter_mut().enumerate() {
                if self.batches.contains_key(&(start + i)) {
                    continue 'groups;
                }
                let id = &self.ids()[start + i];
                let path = self.path(start + i, id);
                if path.symlink_metadata()?.len() > SMALL as u64 {
                    continue 'groups;
                }
                *packet = self.packet(id)?;
            }
            if let Err(e) = self.write_pack(start, packets.each_ref().map(Vec::as_slice)) {
                if e.kind() == io::ErrorKind::StorageFull {
                    // Even if the rename succeeded, all originals are intact.
                    self.check_root()?;
                    self.uncertain = false;
                    return Ok(());
                }
                return Err(e);
            }
            for slot in start..start + GROUP {
                self.remove_original(slot)?;
            }
            self.lock.sync_all()?;
        }
        Ok(())
    }

    pub fn packet(&self, id: &str) -> io::Result<Vec<u8>> {
        self.read_slot(id, &mut None)
    }

    fn read_slot(&self, id: &str, pack: &mut Option<(usize, Vec<u8>)>) -> io::Result<Vec<u8>> {
        let bytes = self.load_slot(id, pack)?;
        if Vault::id(&bytes) != id {
            return Err(io::Error::other(INVALID));
        }
        Ok(bytes)
    }

    fn load_slot(&self, id: &str, pack: &mut Option<(usize, Vec<u8>)>) -> io::Result<Vec<u8>> {
        let slot = self
            .history
            .entries
            .get_index_of(id)
            .ok_or_else(|| io::Error::other(STALE))?;
        let group = slot / GROUP;
        if pack.as_ref().is_some_and(|(n, _)| *n != group) {
            *pack = None;
        }
        let bytes = if let Some(path) = self.batches.get(&slot) {
            read_packet(path)?
        } else if let Some(path) = self.packs.get(&group) {
            if pack.is_none() {
                *pack = Some((group, read_pack(path)?));
            }
            unpack(&pack.as_ref().unwrap().1)?[slot % GROUP].to_vec()
        } else {
            read_packet(&self.path(slot, id))?
        };
        Ok(bytes)
    }

    pub fn read(&self, tip: &str, key: &str) -> io::Result<Option<Vec<u8>>> {
        if !matches!(key, "pdf" | "epub") {
            return self.read_entry(tip, key);
        }
        let mut bytes = Vec::new();
        Ok(self.copy_file(tip, key, &mut bytes)?.then_some(bytes))
    }

    /// Stream a verified file to a temporary file. Publish it only after success.
    pub fn copy_file(&self, tip: &str, key: &str, mut output: impl Write) -> io::Result<bool> {
        let Some(bytes) = self.read_entry(tip, key)? else {
            return Ok(false);
        };
        output.write_all(&bytes)?;
        drop(bytes);
        for part in self.history.source_parts(tip, key) {
            output.write_all(
                &self
                    .read_entry(tip, &part)?
                    .ok_or_else(|| io::Error::other(INVALID))?,
            )?;
        }
        Ok(true)
    }

    // A replacement can leave empty tail chunks in history. Neither
    // these nor browser-only records are present in a native snapshot.
    fn native_value(key: &str, file: &super::File) -> Option<Fingerprint> {
        file.value.filter(|v| {
            !crate::catalogue::private_file(key) && (v.len > 0 || source::logical(key) == key)
        })
    }

    /// Find one published snapshot for the entire tablet copy. Prefer an
    /// exact match. The same set of known files is a candidate even if the
    /// reader updated the page list. The caller verifies each file and any
    /// additions together before accepting it.
    pub fn enrollment_point(
        &self,
        first: &str,
        tip: &str,
        inputs: impl Iterator<Item = io::Result<(String, Vec<u8>)>>,
    ) -> io::Result<Option<&str>> {
        let mut wanted = BTreeMap::new();
        for input in inputs {
            let (key, bytes) = input?;
            if !source::unused(&key, &bytes) {
                wanted.insert(key, hash(Some(&bytes)).unwrap());
            }
        }
        self.match_enrollment(first, tip, &wanted)
    }

    fn match_enrollment(
        &self,
        first: &str,
        tip: &str,
        wanted: &BTreeMap<String, Fingerprint>,
    ) -> io::Result<Option<&str>> {
        let h = &self.history;
        if !h.live_range(&h.live, first, tip) || !h.is_confirmed(tip) {
            return Err(io::Error::other(STALE));
        }
        let mut different: BTreeSet<_> = wanted.keys().map(String::as_str).collect();
        // Exclude genuinely new files, but require every file that appeared
        // in the published history, even if it was subsequently removed.
        let mut unmatched: BTreeSet<_> = h
            .latest_since(tip, ROOT)
            .into_keys()
            .filter(|key| wanted.contains_key(*key))
            .collect();
        let mut eligible = false;
        let mut exact = None;
        let mut layout = None;
        let mut catalogue = None;
        for (id, save) in h.path(tip).collect::<Vec<_>>().into_iter().rev() {
            eligible |= id == first;
            for (key, file) in &save.files {
                let value = Self::native_value(key, file);
                if wanted.contains_key(key) == value.is_some() {
                    unmatched.remove(key.as_str());
                } else {
                    unmatched.insert(key);
                }
                if wanted.get(key) == value.as_ref() {
                    different.remove(key.as_str());
                } else {
                    different.insert(key);
                }
            }
            if eligible && unmatched.is_empty() && h.revision(id).is_some() {
                layout = Some(id);
                if !different.contains("content") {
                    catalogue = Some(id);
                }
                if different.is_empty() {
                    exact = Some(id);
                }
            }
        }
        Ok(exact.or(catalogue).or(layout))
    }

    /// A fresh install has no writer record for a local rename or move.
    /// Accept a new listing from this document, never a replay of an older
    /// field with a newer reading timestamp. An exact older copy can still
    /// match its own enrollment point.
    pub fn enrollment_metadata(&self, pin: &str, bytes: &[u8]) -> io::Result<bool> {
        let Some(prior) = self.read_entry(pin, "metadata")? else {
            return Ok(false);
        };
        if crate::catalogue::metadata_parent(&prior, bytes).is_none() {
            return Ok(false);
        }
        let changed =
            |old: &[u8]| crate::catalogue::changed_fields(old, bytes).map_err(io::Error::other);
        let edits = changed(&prior)?;
        for id in self.history.file_saves_since(pin, ROOT, "metadata").skip(1) {
            if let Some(old) = self.read_entry(id, "metadata")? {
                if changed(&old)? & edits != edits {
                    return Ok(false);
                }
            }
        }
        Ok(edits != 0)
    }

    /// Was this exact file captured at or before a particular local save?
    pub fn saw(&self, tip: &str, key: &str, bytes: &[u8]) -> bool {
        let fingerprint = hash(Some(bytes));
        self.history.path(tip).any(|(_, entry)| {
            entry
                .files
                .get(key)
                .is_some_and(|file| file.value == fingerprint)
        })
    }

    /// Compare a native file with the authenticated revision index. The
    /// caller must separately check the retained packets are still on disk.
    pub fn matches_entry(&self, tip: &str, key: &str, bytes: &[u8]) -> bool {
        match self.history.version(tip, key) {
            Some(expected) => hash(Some(bytes)) == Some(expected),
            None => source::unused(key, bytes),
        }
    }

    pub fn verify_entry(&self, tip: &str, key: &str, bytes: &[u8]) -> io::Result<bool> {
        Ok(match self.read_entry(tip, key)? {
            Some(existing) => existing == bytes,
            None => source::unused(key, bytes),
        })
    }

    /// Share at most one packet for the duration of an install.
    pub fn with_shared_reads<T>(&mut self, install: impl FnOnce(&mut Self) -> T) -> T {
        self.shared = Some(std::sync::Mutex::new(None));
        let result = install(self);
        self.shared = None;
        result
    }

    fn read_entry(&self, tip: &str, key: &str) -> io::Result<Option<Vec<u8>>> {
        let mut reader = self.history.reader(tip, key).map_err(io::Error::other)?;
        if reader.path.is_empty() {
            return Ok(None);
        }
        if let Some(batch) = &self.shared {
            let mut shared = batch.lock().unwrap();
            let single = match reader.path.as_slice() {
                [id] if self.history.entries[id].files.len() > 1 => Some(id),
                _ => None,
            };
            // Reuse only while walking adjacent files from the same packet.
            let previous = shared.take();
            if let Some(id) = single {
                let previous = previous.filter(|old| old.id == *id);
                let sealed = self.load_slot(id, &mut None)?;
                if let Some(old) = previous {
                    // Reopen each file. Only byte-identical ciphertext can
                    // reuse the previous authenticated packet.
                    if old.sealed != sealed {
                        return Err(io::Error::other(INVALID));
                    }
                    let value = old.changes.apply(key, None).map_err(io::Error::other)?;
                    *shared = Some(old);
                    return Ok(value);
                }
                let changes = decode(&self.history.vault, id, &sealed)
                    .map_err(io::Error::other)?
                    .changes;
                let value = changes.apply(key, None).map_err(io::Error::other)?;
                let size = changes.0.capacity() * std::mem::size_of::<(String, Patch)>()
                    + changes
                        .0
                        .iter()
                        .map(|(k, p)| k.capacity() + p.insert.capacity())
                        .sum::<usize>();
                if size + sealed.capacity() <= LIMIT {
                    *shared = Some(Shared {
                        id: id.clone(),
                        sealed,
                        changes,
                    });
                }
                return Ok(value);
            }
        }
        let cache = reader
            .cache_key()
            .map(|name| self.root.join(format!(".pending-cache-{name}")));
        if let Some(bytes) = cache.as_ref().and_then(|path| read_packet(path).ok()) {
            reader.resume(&self.history, &bytes);
        }
        // Nearby deltas often share a pack. Reuse one pack only for
        // this replay so later reads still see changes on disk.
        let mut pack = None;
        while let Some(id) = reader.next_id() {
            let packet = self.read_slot(&id, &mut pack)?;
            if let Some(bytes) = reader
                .step(&self.history, &packet)
                .map_err(io::Error::other)?
            {
                if let Some(path) = &cache {
                    let _ = self.cache(path, &bytes);
                }
            }
        }
        reader.finish().map_err(io::Error::other)
    }

    fn cache(&self, path: &Path, bytes: &[u8]) -> io::Result<()> {
        self.check_root()?;
        let mut temp = tempfile::Builder::new()
            .prefix(".pending-")
            .tempfile_in(&self.root)?;
        temp.write_all(bytes)?;
        temp.persist(path).map_err(|e| e.error)?;
        Ok(())
    }

    /// Only a receipt made with the current notebook key counts. Invalidate
    /// the old one before sending, in case the reply is lost and the tablet
    /// switches back to the previous image.
    pub fn begin_cover(&self, digest: &str) -> io::Result<bool> {
        self.check_root()?;
        let path = self.root.join(".pending-cover");
        let vault = &self.history.vault;
        if let Ok(b) = read_bounded(&path, 256) {
            if vault.generation(&b).ok() == Some(vault.keys.len() - 1)
                && vault
                    .decrypt(Kind::Data, &b, "cover/1")
                    .is_ok_and(|s| s == digest.as_bytes())
            {
                return Ok(false);
            }
            fs::remove_file(path)?;
        }
        Ok(true)
    }

    pub fn remember_cover(&self, digest: &str) -> io::Result<()> {
        let sealed = self
            .history
            .vault
            .encrypt(Kind::Data, digest.as_bytes(), "cover/1")
            .map_err(io::Error::other)?;
        self.cache(&self.root.join(".pending-cover"), &sealed)
    }

    // A lost cache costs a new listing. It never discards a packet or
    // advances past a local capture that the relay has not acknowledged.
    #[cfg(feature = "relay")]
    fn load_frontier(&mut self) {
        let h = &mut self.history;
        let Some(bytes) = read_bounded(&self.root.join(".pending-frontier"), 1 << 20)
            .ok()
            .and_then(|v| h.vault.decrypt(Kind::Data, &v, "frontier/1").ok())
        else {
            return;
        };
        let Ok(tips) = postcard::from_bytes::<Vec<&str>>(&bytes) else {
            return;
        };
        if tips.iter().all(|id| h.contains(id)) {
            for id in tips {
                h.confirm(id);
            }
        }
    }

    #[cfg(feature = "relay")]
    pub(crate) fn save_frontier(&self) -> io::Result<()> {
        let bytes = postcard::to_allocvec(&self.history.frontier()).map_err(io::Error::other)?;
        let sealed = self
            .history
            .vault
            .encrypt(Kind::Data, &bytes, "frontier/1")
            .map_err(io::Error::other)?;
        self.cache(&self.root.join(".pending-frontier"), &sealed)
    }

    #[cfg(feature = "relay")]
    pub(crate) fn received_locally(&mut self, id: &str) -> io::Result<()> {
        let h = &mut self.history;
        h.check_receipt(id, &h.entries[id].header)
            .map_err(io::Error::other)?;
        h.confirm(id);
        Ok(())
    }

    /// Prepare a merge from the local journal without a server connection.
    /// Returns the reviewed live parent and the sealed merge, or None if
    /// the live history already contains this source.
    pub fn prepare_merge(&self, source: &str) -> io::Result<Option<(String, Vec<u8>)>> {
        let h = &self.history;
        let invalid = || io::Error::other(INVALID);
        if !h.needs_merge(source).map_err(io::Error::other)? {
            return Ok(None);
        }
        let parent = h.head(&h.live).ok_or_else(invalid)?;
        self.check_pages(&parent, source)?;
        let mut changes = Changes::new();
        let base = h.merge_base(source).map_err(io::Error::other)?;
        for key in h
            .merge_inputs(&parent, source, &mut changes)
            .map_err(io::Error::other)?
        {
            let read = |tip: &str, k: &str| self.read(tip, k)?.ok_or_else(invalid);
            let draft = read(source, &key)?;
            if key == "content" {
                changes.resolve_catalogue(&read(&base, &key)?, &draft, &read(&parent, &key)?)
            } else if key == "metadata" {
                let prior = read(&base, &key)?;
                let fields = |bytes: &[u8]| {
                    crate::catalogue::changed_fields(&prior, bytes).map_err(io::Error::other)
                };
                let mut changed = 0;
                if fields(&draft)? != 0 {
                    for id in h
                        .intervening_listings(&parent, source)
                        .map_err(io::Error::other)?
                    {
                        changed |= fields(&read(&id, &key)?)?;
                    }
                }
                changes.resolve_metadata(&prior, &draft, read(&parent, &key)?, changed)
            } else {
                let group = key.strip_suffix("/ink").ok_or_else(invalid)?;
                let overlay = format!("{group}/overlay");
                let mut page = h
                    .page_merge(
                        &parent,
                        source,
                        key.clone(),
                        self.read(&base, &key)?,
                        draft,
                        read(&parent, &key)?,
                    )
                    .map_err(io::Error::other)?;
                while let Some(id) = page.predecessor() {
                    page.check(&read(&id, &key)?).map_err(io::Error::other)?;
                }
                page.finish(
                    &mut changes,
                    self.read(&base, &overlay)?,
                    self.read(source, &overlay)?,
                    self.read(&parent, &overlay)?,
                )
            }
            .map_err(io::Error::other)?;
        }
        let bytes = h
            .prepare(
                h.live.clone(),
                parent.clone(),
                Action::Merge,
                source.to_owned(),
                changes,
            )
            .map_err(io::Error::other)?;
        Ok(Some((parent, bytes)))
    }

    fn check_bindings(&self, parent: &str, source: &str, pages: &[String]) -> io::Result<()> {
        for page in pages {
            let changed = self
                .history
                .check_page(
                    parent,
                    source,
                    page,
                    self.read(source, &format!("{page}/ink"))?,
                    self.read(source, &format!("{page}/overlay"))?,
                )
                .map_err(io::Error::other)?;
            for name in changed {
                if !self
                    .read(source, &format!("{page}/{name}"))?
                    .is_some_and(|bytes| crate::catalogue::valid_image(&name, &bytes))
                {
                    return Err(io::Error::other(MISSING_IMAGE));
                }
            }
        }
        Ok(())
    }

    pub(crate) fn check_pages(&self, parent: &str, source: &str) -> io::Result<()> {
        let check = |bytes, prior| {
            self.history
                .check_pages(parent, source, bytes, prior)
                .map_err(io::Error::other)
        };
        let read = |id, key| self.read(id, key)?.ok_or_else(|| io::Error::other(OVERLAP));
        let inputs = check(None, None)?;
        let pages = self
            .history
            .changed_pages(parent, source)
            .map_err(io::Error::other)?;
        self.check_bindings(parent, source, &pages)?;
        if let [id] = inputs.as_slice() {
            check(Some(read(id, "content")?), None)?;
        } else if let [id, base, edits @ ..] = inputs.as_slice() {
            let pages = read(id, "content")?;
            let prior = read(base, "content")?;
            if let [after] = edits {
                crate::catalogue::independent_move(
                    &read(base, "metadata")?,
                    &read(after, "metadata")?,
                    &prior,
                    &pages,
                )
                .map_err(io::Error::other)?;
            }
            check(Some(pages), Some(prior))?;
        }
        Ok(())
    }

    #[cfg(feature = "relay")]
    pub(crate) fn submission(&self, id: &str, sealed: &[u8]) -> io::Result<Vec<String>> {
        let route = self
            .history
            .routing(id, sealed, !self.history.contains(id))
            .map_err(io::Error::other)?;
        if let [_, parent, source] = route.as_slice() {
            self.check_pages(parent, source)?;
        } else if let [_, parent, source, pages @ ..] = route.as_slice() {
            self.check_bindings(parent, source, pages)?;
            self.history
                .check_restore(
                    parent,
                    source,
                    pages.to_vec(),
                    self.read(parent, "content")?,
                    self.read(source, "content")?,
                )
                .map_err(io::Error::other)?;
        }
        Ok(route)
    }

    /// A missing file is an edit only when explicitly supplied as None.
    pub fn add_change(
        &self,
        changes: &mut Changes,
        parent: &str,
        key: String,
        after: Option<Vec<u8>>,
    ) -> io::Result<()> {
        if parent != ROOT && !self.history.contains(parent) {
            return Err(io::Error::other(STALE));
        }
        let prior = self.history.version(parent, &key);
        if hash(after.as_deref()) != prior {
            let before = if prior.is_some() {
                self.read_entry(parent, &key)?
            } else {
                None
            };
            changes.put(key, before, after).map_err(io::Error::other)?;
        }
        Ok(())
    }

    fn delivery_path(&self, writer: &str) -> PathBuf {
        self.root.join(format!(".pending-delivery-{writer}"))
    }

    /// A joined catalogue may use different slot numbers for the same
    /// authors. Only apply that rule to a copy included in a published merge.
    pub fn installation_pages(
        &self,
        delivery: &Delivery,
        before: &[u8],
        after: &[u8],
    ) -> Option<crate::catalogue::PageChanges> {
        use crate::catalogue::{
            check_catalogue, installed_appends, join_appends, same_native_structure, PageChanges,
        };
        if let Some(changes) = check_catalogue(before, after) {
            return Some(changes);
        }
        // A writer can be several merges behind. Cross a slot remapping
        // only at the revision that actually combined the two catalogues.
        let h = &self.history;
        let read = |id: &str| self.read(id, "content").ok().flatten();
        let mut target = after.to_vec();
        let mut changes = PageChanges::default();
        // Walk backwards. An unseen page can be added then retired before
        // delivery. Keep both checks (including the new ink file), but never
        // let a later addition reuse an already retired ID.
        let prepend = |changes: &mut PageChanges, earlier: PageChanges| {
            if !earlier.retired.is_disjoint(&changes.added) {
                return None;
            }
            changes.added.extend(earlier.added);
            changes.retired.extend(earlier.retired);
            Some(())
        };
        for id in h.file_saves_since(&delivery.source, ROOT, "content") {
            let header = &h.entries[id].header;
            if header.action != Action::Merge {
                continue;
            }
            let merged = read(id)?;
            if merged != target {
                prepend(&mut changes, check_catalogue(&merged, &target)?)?;
            }
            let live = read(&header.parent)?;
            let draft = read(&header.source)?;
            let step = |prior: &[u8]| {
                check_catalogue(prior, &merged).or_else(|| {
                    let base = h.base_at(&header.source, &header.parent).ok()?;
                    // The merge may also carry the winning reading position.
                    // Require the exact joined pages, clocks and author slots.
                    let joined = join_appends(&read(&base)?, &live, &draft)?;
                    if !same_native_structure(&joined, &merged) {
                        return None;
                    }
                    installed_appends(prior, &merged)
                })
            };
            // A later merge can publish just the page turn. Walk past it
            // to the actual join before allowing a change of author slots.
            let fork = same_native_structure(&draft, before)
                .then(|| step(&draft))
                .flatten();
            let reached = fork.is_some() || same_native_structure(&live, before);
            prepend(&mut changes, fork.or_else(|| step(&live))?)?;
            if reached {
                return Some(changes);
            }
            target = live;
        }
        None
    }

    /// An interrupted installation must finish before another capture can
    /// claim those bytes as a new local edit.
    pub fn delivery(&self, writer: &str, resume: bool) -> io::Result<Option<Delivery>> {
        let h = &self.history;
        let Some(parent) = h.head(writer) else {
            return Ok(None);
        };
        let (source, sealed, files) = if resume {
            let path = self.delivery_path(writer);
            if !path.try_exists()? {
                return Ok(None);
            }
            let sealed = read_packet(&path)?;
            let id = Vault::id(&sealed);
            let packet = decode(&h.vault, &id, &sealed).map_err(io::Error::other)?;
            if packet.header.action != Action::Adopt || packet.header.branch != writer {
                return Err(io::Error::other(INVALID));
            }
            if let Some(receipt) = h.entries.get(&id) {
                // The new writer head is durable. Only local cleanup remains.
                return Ok(Some(Delivery {
                    committed: true,
                    writer: writer.into(),
                    parent: packet.header.parent,
                    source: packet.header.source,
                    keys: source::keys(&receipt.files),
                    sealed,
                }));
            }
            if h.vault.generation(&sealed) != Ok(h.rotations.len()) {
                return Err(io::Error::other(STALE));
            }
            let files = h.validate(&packet, false).map_err(io::Error::other)?;
            (packet.header.source, sealed, files)
        } else {
            let Some((header, files)) = h.adoption(writer) else {
                return Ok(None);
            };
            let source = header.source.clone();
            let sealed = h
                .seal(Packet {
                    header,
                    changes: Changes::new(),
                })
                .map_err(io::Error::other)?;
            (source, sealed, files)
        };
        Ok(Some(Delivery {
            committed: false,
            writer: writer.into(),
            parent,
            source,
            keys: source::keys(&files),
            sealed,
        }))
    }

    pub fn stage_delivery(&mut self, delivery: &Delivery) -> io::Result<()> {
        self.persist(&self.delivery_path(&delivery.writer), &delivery.sealed)
    }

    /// Identify which page the pen extended, independently of any companion
    /// files or API receipts in this delivery.
    pub fn continued_ink(&self, d: &Delivery, key: &str, after: &[u8]) -> io::Result<bool> {
        let stale = || io::Error::other(STALE);
        let page = key.strip_suffix("/ink").ok_or_else(stale)?;
        let overlay = format!("{page}/overlay");
        if !d.keys.iter().any(|k| k == key) {
            return Err(stale());
        }
        let (_, origin) = self.history.origin(&d.parent).map_err(io::Error::other)?;
        if d.committed
            || self
                .history
                .path(&d.source)
                .take_while(|(id, _)| *id != origin)
                .any(|(id, _)| self.history.restored.contains_key(id))
        {
            return Err(stale());
        }
        let parent = self.read_entry(&d.parent, key)?;
        let installed = self.read_entry(&d.source, key)?.ok_or_else(stale)?;
        let shapes = self.read_entry(&d.source, &overlay)?;
        if crate::ink::appended_to(parent.as_deref(), &installed, after).is_none() {
            let prior = parent.as_deref().ok_or_else(stale)?;
            if crate::ink::erased_new(prior, &installed, after).is_none() {
                if shapes.is_some() || self.history.version(&d.parent, &overlay).is_some() {
                    return Err(stale());
                }
                crate::ink::extended_parent(prior, &installed, after).ok_or_else(stale)?;
                return Ok(false);
            }
        }
        if let Some(shapes) = shapes {
            crate::overlay::reconcile_overlay(&installed, after, &shapes).ok_or_else(stale)?;
        }
        Ok(true)
    }

    fn verify_delivery(&self, delivery: &Delivery) -> io::Result<()> {
        self.check_root()?;
        if self.uncertain || read_packet(&self.delivery_path(&delivery.writer))? != delivery.sealed
        {
            return Err(io::Error::other(STALE));
        }
        Ok(())
    }

    /// Withdraw only an uncommitted install. Both original revisions remain.
    pub fn cancel_delivery(&mut self, delivery: &Delivery) -> io::Result<()> {
        self.verify_delivery(delivery)?;
        if self.history.contains(&Vault::id(&delivery.sealed)) {
            return Err(io::Error::other(STALE));
        }
        fs::remove_file(self.delivery_path(&delivery.writer))?;
        self.lock.sync_all()
    }

    pub fn finish_delivery(
        &mut self,
        delivery: &Delivery,
        cleanup: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        self.verify_delivery(delivery)?;
        self.append(&Vault::id(&delivery.sealed), &delivery.sealed)?;
        cleanup()?;
        self.check_root()?;
        fs::remove_file(self.delivery_path(&delivery.writer))?;
        self.lock.sync_all()
    }

    pub fn append(&mut self, id: &str, sealed: &[u8]) -> io::Result<()> {
        self.accept(id, sealed, true, None)
    }

    // Only fresh rows can occupy a contiguous block. Validate them with
    // the same index as a single receipt, while the journal is exclusive.
    #[cfg(feature = "relay")]
    pub(crate) fn receive_group(
        &mut self,
        rows: [(&str, &str, &str, &[u8]); GROUP],
    ) -> io::Result<bool> {
        let start = self.ids().len();
        if !start.is_multiple_of(GROUP) || self.uncertain {
            return Err(io::Error::other(INVALID));
        }
        let h = &mut self.history;
        let generation = h.rotations.len();
        let mut prior = BTreeMap::new();
        let valid = rows.into_iter().all(|(branch, parent, id, bytes)| {
            prior.entry(branch).or_insert_with(|| {
                (
                    h.heads.get(branch).cloned(),
                    h.parts.get(branch).cloned(),
                    h.confirmed.get(branch).copied(),
                )
            });
            bytes.len() <= SMALL && !h.contains(id) && h.receive(branch, parent, id, bytes).is_ok()
        });
        let result = if valid {
            self.write_pack(start, rows.map(|r| r.3))
        } else {
            Ok(())
        };
        if !valid || result.is_err() {
            let h = &mut self.history;
            for (id, _) in h.entries.drain(start..) {
                h.restored.remove(&id);
            }
            h.rotations.truncate(generation);
            if start == 0 {
                h.live.clear();
            }
            fn restore<T>(map: &mut BTreeMap<String, T>, key: &str, value: Option<T>) {
                if let Some(value) = value {
                    map.insert(key.into(), value);
                } else {
                    map.remove(key);
                }
            }
            for (branch, (head, part, slot)) in prior {
                restore(&mut h.heads, branch, head);
                restore(&mut h.parts, branch, part);
                restore(&mut h.confirmed, branch, slot);
            }
        }
        result.map(|_| valid)
    }

    pub fn receive(
        &mut self,
        id: &str,
        sealed: &[u8],
        branch: &str,
        parent: &str,
    ) -> io::Result<()> {
        self.accept(id, sealed, true, Some((branch, parent)))?;
        self.history.confirm(id);
        Ok(())
    }

    pub fn awaiting_key(&self) -> bool {
        !self.history.entries.is_empty() && !self.history.current_key()
    }

    pub fn local_copy(&self, writer: &str, document: &str) -> io::Result<(String, Vault)> {
        if self.awaiting_key() {
            return Err(io::Error::other(INVALID));
        }
        self.history.vault.local_copy(writer, document)
    }

    /// A tablet must keep keys for newly created books across a crash, even
    /// before it can add them to the shared directory.
    pub fn enrollment(&self, writer: &str) -> io::Result<Option<Vec<u8>>> {
        self.check_root()?;
        let bytes = match read_bounded(&self.root.join(".pending-books"), LIMIT) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            result => result?,
        };
        self.history
            .vault
            .decrypt(Kind::Data, &bytes, &format!("books/1/{writer}"))
            .map(Some)
            .map_err(io::Error::other)
    }

    pub fn save_enrollment(&mut self, writer: &str, bytes: &[u8]) -> io::Result<()> {
        let sealed = self
            .history
            .vault
            .encrypt(Kind::Data, bytes, &format!("books/1/{writer}"))
            .map_err(io::Error::other)?;
        if sealed.len() > LIMIT {
            return Err(io::Error::other(INVALID));
        }
        self.write_packet(&self.root.join(".pending-books"), &sealed, true)
    }

    fn persist(&mut self, path: &Path, sealed: &[u8]) -> io::Result<()> {
        self.write_packet(path, sealed, false)
    }

    fn write_packet(&mut self, path: &Path, sealed: &[u8], replace: bool) -> io::Result<()> {
        if self.uncertain {
            return Err(io::Error::other("Reopen the local journal"));
        }
        self.check_root()?;
        let mut staged = tempfile::Builder::new()
            .prefix(".pending-")
            .tempfile_in(&self.root)?;
        staged.write_all(sealed)?;
        staged.as_file().sync_all()?;
        self.uncertain = true;
        if replace {
            staged.persist(path)
        } else {
            staged.persist_noclobber(path)
        }
        .map_err(|e| e.error)?;
        self.lock.sync_all()?;
        self.check_root()?;
        self.uncertain = false;
        Ok(())
    }

    fn accept(
        &mut self,
        id: &str,
        sealed: &[u8],
        write: bool,
        route: Option<(&str, &str)>,
    ) -> io::Result<()> {
        if self.uncertain {
            return Err(io::Error::other("Reopen the local journal"));
        }
        let Some((header, files)) = self
            .history
            .incoming(id, sealed, route, route.is_some())
            .map_err(io::Error::other)?
        else {
            self.packet(id)?;
            return Ok(());
        };
        let slot = self.ids().len();
        if write {
            if route.is_none() && header.action == Action::Rotate {
                return Err(io::Error::other(STALE));
            }
            self.persist(&self.path(slot, id), sealed)?;
        }
        self.history.install(id, header, files);
        Ok(())
    }
}

pub(crate) fn read_packet(path: &Path) -> io::Result<Vec<u8>> {
    read_bounded(path, LIMIT)
}

fn read_pack(path: &Path) -> io::Result<Vec<u8>> {
    read_bounded(path, GROUP * (SMALL + 2))
}

fn read_bounded(path: &Path, limit: usize) -> io::Result<Vec<u8>> {
    let stat = path.symlink_metadata()?;
    if !stat.is_file() || stat.len() > limit as u64 {
        return Err(io::Error::other(INVALID));
    }
    let file = File::open(path)?;
    let opened = file.metadata()?;
    if opened.dev() != stat.dev() || opened.ino() != stat.ino() {
        return Err(io::Error::other(INVALID));
    }
    let mut bytes = Vec::with_capacity(stat.len() as usize);
    file.take(stat.len() + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != stat.len() {
        return Err(io::Error::other(INVALID));
    }
    Ok(bytes)
}

#[test]
fn shared_packet_is_rechecked_for_each_file() -> io::Result<()> {
    let root = tempfile::tempdir()?;
    let mut log = Journal::open(root.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let branch = "01".repeat(16);
    log.capture(
        &branch,
        ["a", "b"].map(|k| Ok((k.into(), k.as_bytes().to_vec()))),
        || Ok(()),
    )?;
    let id = log.history.head(&branch).unwrap();
    log.with_shared_reads(|batch| -> io::Result<()> {
        assert!(batch.verify_entry(&id, "a", b"a")?);
        assert!(batch.shared.as_ref().unwrap().lock().unwrap().is_some());
        assert!(batch.verify_entry(&id, "b", b"b")?);
        let mut packet = batch.packet(&id)?;
        packet[1] ^= 1;
        fs::write(batch.path(0, &id), packet)?;
        assert!(batch.verify_entry(&id, "b", b"b").is_err());
        Ok(())
    })?;
    assert!(log.shared.is_none());
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
fn save(
    log: &mut Journal,
    branch: &str,
    parent: &str,
    action: Action,
    (file, bytes): (&str, &[u8]),
) -> String {
    let mut changes = Changes::new();
    log.add_change(&mut changes, parent, file.into(), Some(bytes.to_vec()))
        .unwrap();
    let packet = log
        .history
        .prepare(branch.into(), parent.into(), action, String::new(), changes)
        .unwrap();
    let id = Vault::id(&packet);
    log.append(&id, &packet).unwrap();
    id
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn a_bad_last_row_or_interrupted_write_cannot_confirm_a_pack() {
    let vault = || Vault::new(&[1; 16], &[2; 32]).unwrap();
    let mut source = History::new(vault());
    let branch = "01".repeat(16);
    let mut batch = || {
        std::array::from_fn::<_, GROUP, _>(|i| {
            let parent = source.head(&branch).unwrap_or_else(|| ROOT.into());
            let n = source.entries.len();
            let (action, target, edits) = if i == 2 {
                let target = source.entries.get_index(n - 2).unwrap().0;
                let edits = source
                    .page_restore(&parent, target, &(n - 1).to_string())
                    .unwrap();
                (Action::Restore, target.clone(), edits)
            } else {
                let mut edits = Changes::new();
                edits
                    .put(format!("{n}/photo"), None, Some(vec![i as u8]))
                    .unwrap();
                (Action::Edit, String::new(), edits)
            };
            let body = source
                .prepare(branch.clone(), parent.clone(), action, target, edits)
                .unwrap();
            let id = Vault::id(&body);
            source.receive(&branch, &parent, &id, &body).unwrap();
            (parent, id, body)
        })
    };
    let batches = [batch(), batch()];
    let [good, next] = batches.each_ref().map(|rows| {
        rows.each_ref()
            .map(|(p, id, b)| (branch.as_str(), p.as_str(), id.as_str(), b.as_slice()))
    });
    let dir = tempfile::tempdir().unwrap();
    let open = || Journal::open(dir.path(), vault()).unwrap();
    let mut log = open();
    let mut bad = good;
    bad[GROUP - 1].1 = ROOT;
    assert!(!log.receive_group(bad).unwrap());
    assert!(log.ids().len() == 0 && log.history.frontier().is_empty());
    assert!(log.history.restored.is_empty());
    let pack = postcard::to_allocvec(&good.map(|r| r.3)).unwrap();
    let path = log.path(0, &format!("+{}", Vault::id(&pack)));
    fs::write(&path, &pack).unwrap();
    assert!(log.receive_group(good).is_err());
    assert!(log.history.restored.is_empty());
    assert!(log.append(good[0].2, good[0].3).is_err());
    assert!(log.ids().len() == 0 && log.history.frontier().is_empty());
    drop(log);
    let mut log = open();
    assert!(log.history.frontier().is_empty());
    for (_, _, id, body) in good {
        assert_eq!(log.packet(id).unwrap(), body);
        log.received_locally(id).unwrap();
    }
    let prior = log.history.frontier();
    let mut bad = next;
    bad[GROUP - 1].1 = ROOT;
    assert!(!log.receive_group(bad).unwrap());
    assert_eq!(log.history.frontier(), prior);
    assert_eq!(log.history.restored.len(), 1);
    assert!(log.receive_group(next).unwrap());
    assert_eq!(log.history.restored, source.restored);
    assert_eq!(log.history.frontier(), source.frontier());
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn restart_keeps_confirmed_tips_separate_from_offline_edits() {
    let dir = tempfile::tempdir().unwrap();
    let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap()).unwrap();
    let (live, writer) = ("01".repeat(16), "02".repeat(16));
    let mut log = open();
    let root = save(&mut log, &live, ROOT, Action::Edit, ("a", b"first"));
    let fork = save(&mut log, &writer, &root, Action::Replica, ("b", b"ink"));
    let pending = save(&mut log, &writer, &fork, Action::Edit, ("b", b"offline"));
    let peer = save(&mut log, &live, &root, Action::Edit, ("a", b"peer"));
    for id in [&root, &peer, &fork] {
        log.received_locally(id).unwrap();
    }
    log.save_frontier().unwrap();
    drop(log);
    let log = open();
    assert_eq!(log.history.frontier(), [peer, fork]);
    assert!(!log.history.is_confirmed(&pending));
    drop(log);
    fs::write(dir.path().join(".pending-frontier"), b"truncated").unwrap();
    let log = open();
    assert!(log.history.frontier().is_empty());
    assert_eq!(log.read(&pending, "b").unwrap().unwrap(), b"offline");
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn adoption_includes_files_inherited_from_an_offline_tab() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let (live, a, b) = ("01".repeat(16), "02".repeat(16), "03".repeat(16));
    let root = save(&mut log, &live, ROOT, Action::Edit, ("name", b"A"));
    let first = save(&mut log, &a, &root, Action::Replica, ("name", b"B"));
    let back = save(&mut log, &a, &first, Action::Edit, ("name", b"A"));
    let other = save(&mut log, &b, &first, Action::Replica, ("text", b"note"));
    for tip in [back, other] {
        let (_, packet) = log.prepare_merge(&tip)?.unwrap();
        log.append(&Vault::id(&packet), &packet)?;
    }
    let saved = log.delivery(&b, false)?.unwrap();
    log.append(&Vault::id(&saved.sealed), &saved.sealed)?;
    let tip = log.history.head(&b).unwrap();
    assert_eq!(log.read(&tip, "name")?, Some(b"A".to_vec()));
    assert_eq!(log.read(&tip, "text")?, Some(b"note".to_vec()));
    assert!(log.delivery(&b, false)?.is_none());
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn confirmed_edits_still_need_a_merge_after_the_receipt_pull() {
    let dir = tempfile::tempdir().unwrap();
    let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap()).unwrap();
    let (live, writer, peer) = ("01".repeat(16), "02".repeat(16), "03".repeat(16));
    let connection: crate::relay::Connection = serde_json::from_value(serde_json::json!({
        "relay": "http://localhost", "replica": writer, "token": format!("che_{}", "ae".repeat(32)),
    }))
    .unwrap();
    let relay = connection.connect(&live, None).unwrap();
    let root = save(&mut log, &live, ROOT, Action::Edit, ("a", b"first"));
    log.received_locally(&root).unwrap();
    let old = save(&mut log, &writer, &root, Action::Fork, ("a", b"second"));
    log.received_locally(&old).unwrap();
    assert!(relay.pending(&log, &[]));
    let held = [old];
    assert!(!relay.pending(&log, &held));
    let late = save(&mut log, &peer, &root, Action::Replica, ("b", b"new"));
    log.received_locally(&late).unwrap();
    assert!(relay.pending(&log, &held));
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn a_direct_merge_cannot_hide_an_edit_on_a_retired_page() {
    let page = "01234567-89ab-cdef-0123-456789abcdef";
    let old = r#"{"fileType":"notebook","formatVersion":2,"cPages":{"uuids":[],"pages":[{"id":"01234567-89ab-cdef-0123-456789abcdef","idx":{"timestamp":"0:1","value":"aa"}},{"id":"11234567-89ab-cdef-0123-456789abcdef","idx":{"timestamp":"0:2","value":"bb"}}]}}"#;
    let remaining = "11234567-89ab-cdef-0123-456789abcdef";
    let new = crate::catalogue::revise_pages(
        old.as_bytes(),
        vec![remaining.into()],
        remaining,
        None,
        Some(page.into()),
    )
    .unwrap();
    for retirement_first in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap()).unwrap();
        let live = "01".repeat(16);
        let root = save(
            &mut log,
            &live,
            ROOT,
            Action::Edit,
            ("content", old.as_bytes()),
        );
        let ink = format!("{page}/ink");
        let mut edits = [
            ("content", new.as_slice()),
            (ink.as_str(), b"stroke".as_slice()),
        ];
        if !retirement_first {
            edits.reverse();
        }
        let source = save(&mut log, &"02".repeat(16), &root, Action::Fork, edits[1]);
        let parent = save(&mut log, &live, &root, Action::Edit, edits[0]);
        let mut decision = Changes::new();
        if !retirement_first {
            decision
                .resolve_catalogue(old.as_bytes(), &new, old.as_bytes())
                .unwrap();
        }
        let packet = log
            .history
            .prepare(
                live,
                parent.clone(),
                Action::Merge,
                source.clone(),
                decision,
            )
            .unwrap();
        assert_eq!(
            log.submission(&Vault::id(&packet), &packet)
                .unwrap_err()
                .to_string(),
            "Concurrent page retirement"
        );
        // Replaying an old merge must not change an in-flight check of its inputs.
        log.append(&Vault::id(&packet), &packet).unwrap();
        assert!(log.submission(&Vault::id(&packet), &packet).is_ok());
        assert!(log.check_pages(&parent, &source).is_err());

        // Retired ink stays readable, but it is no longer a writable page.
        let adopted = Vault::id(&packet);
        if retirement_first {
            assert!(log
                .history
                .check_restore(
                    &adopted,
                    &parent,
                    vec![page.into()],
                    Some(new.clone()),
                    Some(new.clone())
                )
                .is_err());
        }
        let late = save(
            &mut log,
            &"03".repeat(16),
            &adopted,
            Action::Mirror,
            (ink.as_str(), b"late"),
        );
        assert_eq!(
            log.check_pages(&adopted, &late).unwrap_err().to_string(),
            "Overlapping edits"
        );
    }
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn old_merge_receipts_remain_readable_but_cannot_be_submitted_as_new_edits() {
    let dir = tempfile::tempdir().unwrap();
    let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap()).unwrap();
    let live = "01".repeat(16);
    let parent = save(&mut log, &live, ROOT, Action::Edit, ("p/ink", &[1]));
    let source = save(
        &mut log,
        &"02".repeat(16),
        &parent,
        Action::Replica,
        ("p/ink", &[2]),
    );
    let mut changes = Changes::new();
    changes
        .put("p/ink".into(), Some(vec![1]), Some(vec![3]))
        .unwrap();
    let packet = Packet {
        header: Header {
            branch: live,
            parent,
            source,
            action: Action::Merge,
        },
        changes,
    };
    let bytes = log
        .history
        .vault
        .seal(Kind::Revision, &postcard::to_allocvec(&packet).unwrap())
        .unwrap();
    let id = Vault::id(&bytes);
    assert!(log.history.routing(&id, &bytes, true).is_err());
    assert!(log.submission(&id, &bytes).is_err());
    log.append(&id, &bytes).unwrap();
    assert_eq!(log.read(&id, "p/ink").unwrap(), Some(vec![3]));
    assert!(log.submission(&id, &bytes).is_ok());
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn rotation_freezes_every_branch_and_keeps_history_readable() {
    let dir = tempfile::tempdir().unwrap();
    let (live, old) = ("01".repeat(16), "02".repeat(32));
    let open = |key| Journal::open(dir.path(), Vault::from_hex(&live, key).unwrap());
    let mut log = open(&old).unwrap();
    let root = save(&mut log, &live, ROOT, Action::Edit, ("ink", b"x"));
    let fork = save(
        &mut log,
        &"03".repeat(16),
        &root,
        Action::Fork,
        ("ink", b"y"),
    );
    log.received_locally(&root).unwrap();
    assert!(log.history.next_key(&old).is_err());
    log.received_locally(&fork).unwrap();
    let key = log.history.next_key(&old).unwrap();
    let marker = log.history.prepare_rotation(&key, Changes::new()).unwrap();
    let id = Vault::id(&marker);
    assert!(log.receive(&id, &marker, &live, &root).is_err());
    let mut changes = Changes::new();
    changes
        .put("ink".into(), Some(vec![b'x']), Some(vec![b'z']))
        .unwrap();
    let late = log
        .history
        .prepare(
            "04".repeat(16),
            root.clone(),
            Action::Fork,
            String::new(),
            changes,
        )
        .unwrap();
    let stale = Vault::id(&late);
    drop(log);

    let mut log = open(&key).unwrap();
    log.received_locally(&root).unwrap();
    assert!(log.read(&root, "ink").is_err());
    assert!(log.receive(&id, &marker, &live, &root).is_err());
    log.received_locally(&fork).unwrap();
    assert!(log.append(&id, &marker).is_err());
    let connection: crate::relay::Connection = serde_json::from_value(serde_json::json!({
        "relay": "http://127.0.0.1:0", "replica": "03".repeat(16), "token": format!("che_{old}")
    }))
    .unwrap();
    let wrong = connection.connect(&live, Some(fork.clone())).unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    for _ in 0..2 {
        let error = runtime.block_on(wrong.refresh_key(&mut log)).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(log.awaiting_key());
    }
    log.receive(&id, &marker, &live, &root).unwrap();
    assert!(runtime.block_on(wrong.refresh_key(&mut log)).is_err());
    assert!(log.submission(&stale, &late).is_err());
    assert!(log.append(&stale, &late).is_err());
    let tip = save(&mut log, &live, &id, Action::Edit, ("ink", b"xx"));
    drop(log);

    assert!(open(&old).is_err());
    let mut log = open(&key).unwrap();
    log.received_locally(&root).unwrap();
    assert!(log.received_locally(&id).is_err());
    for save in [&fork, &id, &tip] {
        log.received_locally(save).unwrap();
    }
    assert_eq!(log.read(&root, "ink").unwrap().unwrap(), b"x");
    assert_eq!(log.read(&tip, "ink").unwrap().unwrap(), b"xx");
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn a_stock_photo_cannot_undo_a_restore_after_adoption() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap()).unwrap();
    let mut log = open();
    let (live, stock) = ("01".repeat(16), "02".repeat(16));
    let page = "01234567-89ab-cdef-0123-456789abcdef";
    let key = format!("{page}/image.png");
    let first = save(&mut log, &live, ROOT, Action::Edit, (&key, b"red"));
    let green = save(&mut log, &stock, &first, Action::Mirror, (&key, b"green"));
    let orange = save(&mut log, &stock, &green, Action::Edit, (&key, b"orange"));
    let merged = log
        .history
        .prepare(
            live.clone(),
            first.clone(),
            Action::Merge,
            orange.clone(),
            Changes::new(),
        )
        .unwrap();
    let last = Vault::id(&merged);
    log.append(&last, &merged).unwrap();
    let replay = save(&mut log, &stock, &orange, Action::Edit, (&key, b"red"));
    let (_, ack) = log.prepare_merge(&replay)?.unwrap();
    let tip = Vault::id(&ack);
    log.append(&tip, &ack)?;
    drop(log);
    let mut log = open();
    assert_eq!(log.read(&tip, &key)?.unwrap(), b"orange");
    assert!(log.prepare_merge(&replay)?.is_none());

    let changes = log.history.page_restore(&tip, &first, page).unwrap();
    let packet = log
        .history
        .prepare(live, tip, Action::Restore, first, changes)
        .unwrap();
    let restored = Vault::id(&packet);
    log.append(&restored, &packet)?;
    let d = log.delivery(&stock, false)?.unwrap();
    log.stage_delivery(&d)?;
    log.finish_delivery(&d, || Ok(()))?;
    drop(log);
    let mut log = open();
    let prior = Vault::id(&d.sealed);
    let late = save(&mut log, &stock, &prior, Action::Edit, (&key, b"green"));
    assert_eq!(
        log.history
            .merge_inputs(&restored, &late, &mut Changes::new()),
        Err("Draft predates a page restore")
    );
    let fresh = save(&mut log, &stock, &late, Action::Edit, (&key, b"blue"));
    let files = log
        .history
        .merge_inputs(&restored, &fresh, &mut Changes::new())
        .unwrap();
    assert!(files.is_empty());
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn a_delayed_move_or_title_does_not_undo_a_published_change() -> io::Result<()> {
    let other = "01b7c47a-d1c2-4c13-848c-95951cfe149b";
    let late_folder = "13eec039-9921-4452-8289-d1e207fb2022";
    let (live, writer) = ("01".repeat(16), "02".repeat(16));
    let meta = |folder, name| {
        let value = serde_json::json!({"type":"DocumentType","parent":folder,"visibleName":name});
        serde_json::to_vec(&value).unwrap()
    };
    let edit = |j: &mut Journal, branch: &str, folder, name| {
        let parent = j.history.head(branch).unwrap_or_else(|| ROOT.into());
        save(
            j,
            branch,
            &parent,
            Action::Edit,
            ("metadata", &meta(folder, name)),
        )
    };
    for stock in [false, true] {
        let dir = tempfile::tempdir()?;
        let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
        let mut log = open()?;
        edit(&mut log, &live, "", "A");
        if stock {
            log.fork_mirror(&writer, None)?;
        } else {
            log.fork_writer(&writer, None)?;
        }
        edit(&mut log, &live, other, "A");
        edit(&mut log, &live, "", "A");
        drop(log);
        let mut log = open()?;
        let current = log.history.head(&live).unwrap();
        assert!(log.enrollment_metadata(&current, &meta(late_folder, "New"))?);
        assert!(!log.enrollment_metadata(&current, &meta(other, "A"))?);
        // Keep the independent rename, then replay the old title and the
        // rejected move. Neither should put the notebook back in the other folder.
        for (folder, name) in [(late_folder, "New"), ("", "A"), (late_folder, "New")] {
            let late = edit(&mut log, &writer, folder, name);
            let (_, packet) = log.prepare_merge(&late)?.unwrap();
            let id = Vault::id(&packet);
            log.append(&id, &packet)?;
            assert!(log.prepare_merge(&late)?.is_none());
            let d = log.delivery(&writer, false)?.unwrap();
            log.stage_delivery(&d)?;
            log.finish_delivery(&d, || Ok(()))?;
            for tip in [id, Vault::id(&d.sealed)] {
                assert_eq!(log.read(&tip, "metadata")?.unwrap(), meta("", "New"));
            }
            if !stock {
                break;
            }
        }
        let fresh = edit(&mut log, &writer, "", "Later");
        assert!(log.prepare_merge(&fresh)?.is_some());
    }
    Ok(())
}

#[test]
fn cover_receipt_survives_only_the_same_key_and_image() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let open =
        |key: &str| Journal::open(dir.path(), Vault::from_hex(&"01".repeat(16), key).unwrap());
    let key = "02".repeat(32);
    let log = open(&key)?;
    assert!(log.begin_cover("a")?);
    log.remember_cover("a")?;
    drop(log);
    let log = open(&key)?;
    assert!(!log.begin_cover("a")?);
    assert!(log.begin_cover("b")?);
    assert!(log.begin_cover("a")?); // lost response for b
    log.remember_cover("a")?;
    drop(log);
    let rotated = open(&format!("{key}.{}", "03".repeat(64)))?;
    assert!(rotated.begin_cover("a")?);
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn a_template_and_a_page_turn_merge_in_both_orders() -> io::Result<()> {
    use crate::catalogue::{new_catalogue, set_template};
    use serde_json::{json, Value};
    let [a, b, actor] = [1, 2, 3].map(|i| format!("{i:08}-1111-4111-8111-111111111111"));
    let files = new_catalogue(
        json!({"name":"A","parent":"","createdTime":1,"pages":[{"id":a},{"id":b}]})
            .to_string()
            .as_bytes(),
    )
    .unwrap();
    let (_, mut doc): (Value, Value) = serde_json::from_slice(&files)?;
    let base = serde_json::to_vec(&doc)?;
    let grid = set_template(&base, &a, "Grid", &actor).unwrap();
    let lined = set_template(&base, &a, "Lines", &actor).unwrap();
    assert!(Changes::new()
        .resolve_catalogue(&base, &grid, &lined)
        .is_err());
    doc["cPages"]["lastOpened"] = json!({"timestamp":"1:9","value":b});
    let read = serde_json::to_vec(&doc)?;
    for (first, second) in [(&grid, &read), (&read, &grid)] {
        let dir = tempfile::tempdir()?;
        let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
        let mut log = open()?;
        let (live, writer) = ("01".repeat(16), "02".repeat(16));
        let root = save(&mut log, &live, ROOT, Action::Edit, ("content", &base));
        let source = save(
            &mut log,
            &writer,
            &root,
            Action::Replica,
            ("content", second),
        );
        save(&mut log, &live, &root, Action::Edit, ("content", first));
        let (_, packet) = log.prepare_merge(&source)?.unwrap();
        let merged = Vault::id(&packet);
        log.submission(&merged, &packet)?;
        log.append(&merged, &packet)?;
        drop(log);
        let log = open()?;
        let bytes = log.read(&merged, "content")?.unwrap();
        let out: Value = serde_json::from_slice(&bytes)?;
        assert_eq!(out["cPages"]["lastOpened"], doc["cPages"]["lastOpened"]);
        assert_eq!(out["cPages"]["pages"][0]["template"]["value"], "Grid");
        assert!(crate::catalogue::check_catalogue(second, &bytes).is_some());
        assert!(log.prepare_merge(&source)?.is_none());
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn concurrent_page_turns_keep_one_reading_location() -> io::Result<()> {
    use serde_json::{json, Value};
    let ids = [1, 2, 3].map(|i| format!("{i:08}-1111-4111-8111-111111111111"));
    let pages = ids.each_ref().map(|id| json!({"id":id}));
    let files = crate::catalogue::new_catalogue(
        json!({"name":"A","parent":"","createdTime":1,"pages":pages})
            .to_string()
            .as_bytes(),
    )
    .unwrap();
    let (mut meta, mut doc): (Value, Value) = serde_json::from_slice(&files)?;
    let mut turn = |log: &mut Journal, branch: &str, slot: usize| {
        meta["lastOpened"] = (10 + slot).to_string().into();
        meta["lastOpenedPage"] = slot.into();
        doc["cPages"]["lastOpened"] =
            json!({"timestamp":format!("1:{}", 9 + slot),"value":ids[slot]});
        log.capture(
            branch,
            [
                Ok(("content".into(), serde_json::to_vec(&doc)?)),
                Ok(("metadata".into(), serde_json::to_vec(&meta)?)),
            ],
            || Ok(()),
        )
    };
    let (live, writer) = ("01".repeat(16), "02".repeat(16));
    for (a, b) in [(1, 2), (2, 1)] {
        let dir = tempfile::tempdir()?;
        let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
        turn(&mut log, &live, 0)?;
        log.fork_writer(&writer, None)?;
        turn(&mut log, &writer, b)?;
        turn(&mut log, &live, a)?;
        let source = log.history.head(&writer).unwrap();
        let (_, packet) = log.prepare_merge(&source)?.unwrap();
        let merged = Vault::id(&packet);
        log.submission(&merged, &packet)?;
        log.append(&merged, &packet)?;
        let read = |key: &str| -> io::Result<Value> {
            Ok(serde_json::from_slice(&log.read(&merged, key)?.unwrap())?)
        };
        let meta = read("metadata")?;
        assert_eq!(meta["lastOpened"], "12");
        assert_eq!(meta["lastOpenedPage"], 2);
        assert_eq!(read("content")?["cPages"]["lastOpened"]["value"], ids[2]);
    }
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn a_page_turn_before_installing_a_concurrent_addition() -> io::Result<()> {
    use crate::catalogue::{document_pages, revise_pages};
    use serde_json::{json, Value};
    let [a, b, c] = [1, 2, 3].map(|i| format!("{i:08}-1111-4111-8111-111111111111"));
    let base = serde_json::to_vec(&json!({
        "fileType":"notebook", "formatVersion":2, "coverPageNumber":0, "pageCount":1,
        "cPages":{"uuids":[], "pages":[{"id":a,"idx":{"timestamp":"0:1","value":"aa"}}]}
    }))?;
    let (live, first, second) = ("01".repeat(16), "02".repeat(16), "03".repeat(16));
    let ink = |id: &str| Ok((format!("{id}/ink"), crate::ink::empty_page(id).unwrap()));
    let meta = |time: &str, slot: usize| {
        let bytes = serde_json::to_vec(&json!({
            "type":"DocumentType","visibleName":"A","parent":"",
            "lastOpened":time,"lastOpenedPage":slot
        }))?;
        Ok(("metadata".into(), bytes))
    };
    let merge = |j: &mut Journal, branch: &str| -> io::Result<()> {
        let (_, bytes) = j.prepare_merge(&j.history.head(branch).unwrap())?.unwrap();
        let id = Vault::id(&bytes);
        j.submission(&id, &bytes)?;
        j.append(&id, &bytes)
    };
    let join = |log: &mut Journal,
                time: Option<&str>,
                version: bool,
                reverse: bool|
     -> io::Result<String> {
        log.capture(
            &live,
            [
                Ok(("document".into(), a.as_bytes().to_vec())),
                Ok(("content".into(), base.clone())),
                meta("10", 0),
                ink(&a),
            ],
            || Ok(()),
        )?;
        let root = log.history.head(&live).unwrap();
        for (branch, id, turn) in [(&first, &b, time), (&second, &c, Some("12"))] {
            log.fork_writer(branch, None)?;
            let next = revise_pages(
                &base,
                vec![a.clone(), id.clone()],
                id,
                Some(id.clone()),
                None,
            )
            .unwrap();
            if let Some(clock) = turn {
                let mut doc: Value = serde_json::from_slice(&next)?;
                doc["cPages"]["lastOpened"] = json!({"timestamp":"1:8","value":id});
                let content = Ok(("content".into(), serde_json::to_vec(&doc)?));
                let mut listing = meta(clock, 1)?;
                if version && branch == &first {
                    let mut value: Value = serde_json::from_slice(&listing.1)?;
                    value["version"] = 2.into();
                    listing.1 = serde_json::to_vec(&value)?;
                }
                log.capture(branch, [content, Ok(listing), ink(id)], || Ok(()))?;
            } else {
                log.capture(branch, [Ok(("content".into(), next)), ink(id)], || Ok(()))?;
            }
        }
        for branch in if reverse {
            [&second, &first]
        } else {
            [&first, &second]
        } {
            merge(log, branch)?;
        }
        Ok(root)
    };
    // One writer opens C. Its slot can change even if the other only adds B.
    // On an exact tie retain the page selected by the live catalogue.
    for (time, version) in [
        (None, false),
        (Some("11"), false),
        (Some("13"), false),
        (Some("12"), false),
        (Some("12"), true),
    ] {
        for reverse in [false, true] {
            let dir = tempfile::tempdir()?;
            let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
            let root = join(&mut open()?, time, version, reverse)?;
            let mut log = open()?;
            let tip = log.history.head(&live).unwrap();
            let content = log.read(&tip, "content")?.unwrap();
            let listing: Value = serde_json::from_slice(&log.read(&tip, "metadata")?.unwrap())?;
            let doc: Value = serde_json::from_slice(&content)?;
            let pages = document_pages(&content).unwrap();
            let slot = listing["lastOpenedPage"].as_u64().unwrap() as usize;
            assert_eq!(pages, [a.clone(), b.clone(), c.clone()]);
            assert_eq!(doc["cPages"]["lastOpened"]["value"], pages[slot]);
            let on_b = time == Some("13") || time == Some("12") && !reverse;
            assert_eq!(slot, if on_b { 1 } else { 2 });
            for writer in [&first, &second] {
                let delivery = log.delivery(writer, false)?.unwrap();
                let prior = log.read(&delivery.parent, "content")?.unwrap();
                assert!(log
                    .installation_pages(&delivery, &prior, &content)
                    .is_some());
            }
            // A fresh tablet can enroll against the exact joined snapshot.
            log.history.confirm(&tip);
            let files = || {
                log.keys(&tip)
                    .into_iter()
                    .map(|k| Ok((k.to_owned(), log.read(&tip, k)?.unwrap())))
            };
            assert_eq!(
                log.enrollment_point(&root, &tip, files())?,
                Some(tip.as_str())
            );
            let replacement = tempfile::tempdir()?;
            let mut prior =
                Journal::open(replacement.path(), Vault::new(&[4; 16], &[5; 32]).unwrap())?;
            prior.capture(&"04".repeat(16), files(), || Ok(()))?;
            let writer = "05".repeat(16);
            prior.fork_writer(&writer, None)?;
            log.enroll_from(&writer, &root, &tip, &prior, &writer)?;
            let installed = log.history.head(&writer).unwrap();
            for key in ["content", "metadata"] {
                assert_eq!(log.read(&installed, key)?, log.read(&tip, key)?);
            }
        }
    }
    // Both writers initially own slot 1. The join assigns slot 2 to the second.
    let writers = [(&first, &b, &c, "1:9"), (&second, &c, &b, "2:9")];
    for (retire, (writer, own, other, timestamp)) in [false, true]
        .into_iter()
        .flat_map(|retire| writers.map(|w| (retire, w)))
    {
        let dir = tempfile::tempdir()?;
        let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
        let mut log = open()?;
        join(&mut log, None, false, false)?;
        let draft = log.history.head(writer).unwrap();
        let prior = log.read(&draft, "content")?.unwrap();
        let mut doc: Value = serde_json::from_slice(&prior)?;
        doc["cPages"]["lastOpened"] = json!({"timestamp":"1:9","value":own});
        doc["cPages"]["pages"][1]["verticalScroll"] = json!({"timestamp":"1:9","value":50});
        let turned = serde_json::to_vec(&doc)?;
        let merged = log
            .read(&log.history.head(&live).unwrap(), "content")?
            .unwrap();
        let joined: Value = serde_json::from_slice(&merged)?;
        assert_eq!(
            joined["cPages"]["lastOpened"],
            json!({"timestamp":"2:8","value":c})
        );
        let delivery = log.delivery(writer, false)?.unwrap();
        let listing: Value =
            serde_json::from_slice(&log.read(&delivery.source, "metadata")?.unwrap())?;
        assert_eq!(listing["lastOpenedPage"], 2);
        assert!(log.installation_pages(&delivery, &prior, &merged).is_some());
        doc["cPages"]["pages"][1]["template"]["value"] = json!("Grid");
        let structural = serde_json::to_vec(&doc)?;
        assert!(Changes::new()
            .resolve_catalogue(&prior, &structural, &merged)
            .is_err());
        assert!(log
            .installation_pages(&delivery, &structural, &merged)
            .is_none());
        log.capture(
            writer,
            [Ok(("content".into(), turned.clone())), meta("13", 1)],
            || Ok(()),
        )?;
        merge(&mut log, writer)?;
        drop(log);
        let mut log = open()?;
        let delivery = log.delivery(writer, false)?.unwrap();
        let after = log.read(&delivery.source, "content")?.unwrap();
        let changes = log.installation_pages(&delivery, &turned, &after).unwrap();
        let doc: Value = serde_json::from_slice(&after)?;
        assert_eq!(
            doc["cPages"]["lastOpened"],
            json!({"timestamp":timestamp,"value":own})
        );
        let entry = doc["cPages"]["pages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["id"] == *own)
            .unwrap();
        assert_eq!(
            entry["verticalScroll"],
            json!({"timestamp":timestamp,"value":50})
        );
        assert_eq!(
            changes.added,
            std::collections::HashSet::from([other.clone()])
        );
        assert_eq!(
            document_pages(&after).unwrap(),
            [a.clone(), b.clone(), c.clone()]
        );
        if !retire {
            log.stage_delivery(&delivery)?;
            log.finish_delivery(&delivery, || Ok(()))?;
            assert!(log.delivery(writer, false)?.is_none());
            continue;
        }
        // A third writer removes the peer's page before the tablet
        // installs the join. Its file must still accompany the tombstone.
        let third = "04".repeat(16);
        log.fork_writer(&third, None)?;
        let retired = revise_pages(
            &after,
            vec![a.clone(), own.clone()],
            "00000004-1111-4111-8111-111111111111",
            None,
            Some(other.clone()),
        )
        .unwrap();
        log.capture(&third, [Ok(("content".into(), retired))], || Ok(()))?;
        merge(&mut log, &third)?;
        drop(log);
        let mut log = open()?;
        let delivery = log.delivery(writer, false)?.unwrap();
        let final_doc = log.read(&delivery.source, "content")?.unwrap();
        assert_eq!(
            document_pages(&final_doc).unwrap(),
            [a.clone(), own.clone()]
        );
        let changes = log
            .installation_pages(&delivery, &turned, &final_doc)
            .unwrap();
        assert_eq!(
            changes.added,
            std::collections::HashSet::from([other.clone()])
        );
        assert_eq!(changes.retired, changes.added);
        assert!(delivery.keys.contains(&format!("{other}/ink")));
        log.stage_delivery(&delivery)?;
        log.finish_delivery(&delivery, || Ok(()))?;
        assert!(log.delivery(writer, false)?.is_none());
    }
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn concurrent_inserts_keep_both_pages_cover_and_reading_slot() -> io::Result<()> {
    use crate::catalogue::{document_pages, revise_pages};
    use serde_json::{json, Value};
    let [a, b, c, d] = [6, 2, 3, 1].map(|i| format!("{i:08}-1111-4111-8111-111111111111"));
    let (live, first, second) = ("01".repeat(16), "02".repeat(16), "03".repeat(16));
    let ink = |id: &str| Ok((format!("{id}/ink"), crate::ink::empty_page(id).unwrap()));
    let metadata = |clock: &str, slot: usize| {
        Ok((
            "metadata".into(),
            serde_json::to_vec(&json!({
                "type":"DocumentType","visibleName":"A","parent":"","lastOpened":clock,"lastOpenedPage":slot
            }))?,
        ))
    };
    // Even if both adjacent pages tie, a later insertion must stay
    // between them. The outer UUIDs deliberately sort in reverse.
    for (right, at) in [("ab", 1), ("ab", 2), ("aa", 1), ("aaa", 2)] {
        let base = serde_json::to_vec(&json!({
            "fileType":"notebook", "formatVersion":2, "coverPageNumber":1, "pageCount":2,
            "cPages":{"uuids":[], "pages":[
                {"id":a,"idx":{"timestamp":"0:1","value":"aa"}},
                {"id":d,"idx":{"timestamp":"0:2","value":right}}
            ]}
        }))?;
        for reverse in [false, true] {
            let dir = tempfile::tempdir()?;
            let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
            let mut log = open()?;
            log.capture(
                &live,
                [
                    Ok(("document".into(), a.as_bytes().to_vec())),
                    Ok(("content".into(), base.clone())),
                    metadata("10", 0),
                    ink(&a),
                    ink(&d),
                ],
                || Ok(()),
            )?;
            for (branch, id, slot, clock) in [(&first, &b, 1, "11"), (&second, &c, at, "12")] {
                log.fork_writer(branch, None)?;
                let mut pages = vec![a.clone(), d.clone()];
                pages.insert(slot, id.clone());
                let next = revise_pages(&base, pages, id, Some(id.clone()), None).unwrap();
                let mut doc: Value = serde_json::from_slice(&next)?;
                doc["cPages"]["lastOpened"] = json!({"timestamp":"1:8","value":id});
                log.capture(
                    branch,
                    [
                        Ok(("content".into(), serde_json::to_vec(&doc)?)),
                        metadata(clock, slot),
                        ink(id),
                    ],
                    || Ok(()),
                )?;
            }
            for branch in if reverse {
                [&second, &first]
            } else {
                [&first, &second]
            } {
                let (_, sealed) = log
                    .prepare_merge(&log.history.head(branch).unwrap())?
                    .unwrap();
                let id = Vault::id(&sealed);
                log.submission(&id, &sealed)?;
                log.append(&id, &sealed)?;
            }
            drop(log);
            let log = open()?;
            let tip = log.history.head(&live).unwrap();
            let content = log.read(&tip, "content")?.unwrap();
            let pages = document_pages(&content).unwrap();
            let mut expected = vec![a.clone(), b.clone(), d.clone()];
            expected.insert(at + 1, c.clone());
            assert_eq!(pages, expected);
            let doc: Value = serde_json::from_slice(&content)?;
            let meta: Value = serde_json::from_slice(&log.read(&tip, "metadata")?.unwrap())?;
            assert_eq!(pages[doc["coverPageNumber"].as_u64().unwrap() as usize], d);
            assert_eq!(pages[meta["lastOpenedPage"].as_u64().unwrap() as usize], c);
            assert_eq!(doc["cPages"]["lastOpened"]["value"], c);
            for writer in [&first, &second] {
                let delivery = log.delivery(writer, false)?.unwrap();
                let prior = log.read(&delivery.parent, "content")?.unwrap();
                assert!(log
                    .installation_pages(&delivery, &prior, &content)
                    .is_some());
            }
        }
    }
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn a_metadata_only_reading_position_follows_its_page() -> io::Result<()> {
    use crate::catalogue::{metadata_parent, revise_pages};
    use serde_json::{json, Value};
    let [a, b, c] = [1, 2, 3].map(|i| format!("{i:08}-1111-4111-8111-111111111111"));
    let base = serde_json::to_vec(&json!({
        "fileType":"notebook", "formatVersion":2, "coverPageNumber":0, "pageCount":2,
        "cPages":{"uuids":[], "pages":[
            {"id":a,"idx":{"timestamp":"0:1","value":"aa"}},
            {"id":b,"idx":{"timestamp":"0:2","value":"ab"}}
        ]}
    }))?;
    let metadata = br#"{"type":"DocumentType","visibleName":"A","parent":"","lastOpened":"10","lastOpenedPage":1}"#;
    for (pages, add, retire, slot) in [
        (
            vec![a.clone(), c.clone(), b.clone()],
            Some(c.clone()),
            None,
            2,
        ),
        (vec![b.clone(), a.clone()], None, None, 0),
        (vec![b.clone()], None, Some(a.clone()), 0),
    ] {
        let next = revise_pages(&base, pages, &c, add, retire).unwrap();
        let mut changes = Changes::new();
        changes
            .resolve_metadata(metadata, metadata, metadata.to_vec(), 0)
            .unwrap();
        changes.resolve_catalogue(&base, &next, &base).unwrap();
        let saved = changes
            .apply("metadata", Some(metadata.to_vec()))
            .unwrap()
            .unwrap();
        let meta: Value = serde_json::from_slice(&saved)?;
        assert_eq!(meta["lastOpenedPage"], slot);
        assert_eq!(meta["lastOpened"], "10");
        assert_eq!(
            changes
                .apply("content", Some(base.clone()))
                .unwrap()
                .unwrap(),
            next
        );
        assert!(metadata_parent(metadata, &saved).is_some());
    }
    Ok(())
}
