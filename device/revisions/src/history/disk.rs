//! The order here is capture order on this device. The relay cursor may lag
//! behind it. Only the authenticated parents determine revision ancestry.
use super::*;
use std::{
    fs::{self, File},
    io::{self, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

pub struct Delivery {
    pub parent: String,
    pub source: String,
    pub keys: Vec<String>,
    sealed: Vec<u8>,
}

pub struct Journal {
    root: PathBuf,
    lock: File,
    history: History,
    order: Vec<String>,
    slots: HashMap<String, usize>,
    uncertain: bool,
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
            root,
            lock,
            history: History::new(vault),
            order: Vec::new(),
            slots: HashMap::new(),
            uncertain: false,
        };
        let mut paths = fs::read_dir(&log.root)?
            .map(|e| e.map(|e| e.path()))
            .collect::<io::Result<Vec<_>>>()?;
        paths.sort_unstable();
        for path in paths {
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| io::Error::other(INVALID))?;
            if name.starts_with(".pending-") {
                continue;
            }
            let (_, id) = name
                .split_once('.')
                .ok_or_else(|| io::Error::other(INVALID))?;
            if path != log.path(log.order.len(), id) || log.history.contains(id) {
                return Err(io::Error::other("Incomplete local journal"));
            }
            log.accept(id, &read_packet(&path)?, false, None)?;
        }
        // A prior process may have exited between rename and directory sync.
        log.lock.sync_all()?;
        log.check_root()?;
        Ok(log)
    }

    fn check_root(&self) -> io::Result<()> {
        let pinned = self.lock.metadata()?;
        let named = self.root.symlink_metadata()?;
        if pinned.dev() != named.dev() || pinned.ino() != named.ino() {
            return Err(io::Error::other("Journal directory changed"));
        }
        Ok(())
    }

    fn path(&self, slot: usize, id: &str) -> PathBuf {
        self.root.join(format!("{slot:016x}.{id}"))
    }

    pub fn history(&self) -> &History {
        &self.history
    }
    pub fn ids(&self) -> &[String] {
        &self.order
    }

    pub fn route(&self, id: &str) -> Option<(&str, &str)> {
        let h = &self.history.entries.get(id)?.header;
        Some((&h.branch, &h.parent))
    }

    // Enrollment may pin an older live revision whose exact files were
    // verified on disk. Like an offline fork it can arrive after a newer edit.
    pub fn fork_writer(&mut self, writer: &str, pin: Option<&str>) -> io::Result<()> {
        if self.history.head(writer).is_some() || self.order.is_empty() {
            return Ok(());
        }
        let parent = pin
            .map(str::to_owned)
            .unwrap_or_else(|| self.history.head(&self.history.live).unwrap());
        let header = Header {
            branch: writer.into(),
            parent,
            action: Action::Replica,
            source: String::new(),
        };
        let fork = self
            .history
            .seal(Packet {
                header,
                changes: Changes::new(),
            })
            .map_err(io::Error::other)?;
        self.append(&Vault::id(&fork), &fork)
    }

    /// Compare the entire inventory at enrollment, including files absent
    /// from this tablet. Later captures intentionally ignore missing paths.
    pub fn keys<'a>(&'a self, tip: &'a str) -> BTreeSet<&'a str> {
        let mut files = BTreeMap::new();
        for (_, entry) in self.history.path(tip) {
            for (key, file) in &entry.files {
                files.entry(key.as_str()).or_insert(file.value.is_some());
            }
        }
        files
            .into_iter()
            .filter_map(|(k, live)| live.then_some(k))
            .collect()
    }

    pub fn packet(&self, id: &str) -> io::Result<Vec<u8>> {
        let slot = *self.slots.get(id).ok_or_else(|| io::Error::other(STALE))?;
        let bytes = read_packet(&self.path(slot, id))?;
        if Vault::id(&bytes) != id {
            return Err(io::Error::other(INVALID));
        }
        Ok(bytes)
    }

    pub fn read(&self, tip: &str, key: &str) -> io::Result<Option<Vec<u8>>> {
        let path = self.history.replay(tip, key).map_err(io::Error::other)?;
        path.iter().try_fold(None, |before, id| {
            self.history
                .apply(id, &self.packet(id)?, key, before)
                .map_err(io::Error::other)
        })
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
                self.read(parent, &key)?
            } else {
                None
            };
            changes.put(key, before, after).map_err(io::Error::other)?;
        }
        Ok(())
    }

    /// An interrupted installation must finish before another capture can
    /// claim those bytes as a new local edit.
    pub fn delivery(&self, writer: &str, resume: bool) -> io::Result<Option<Delivery>> {
        let h = &self.history;
        let Some(parent) = h.head(writer) else {
            return Ok(None);
        };
        let (source, sealed, files) = if resume {
            let path = self.root.join(".pending-delivery");
            if !path.try_exists()? {
                return Ok(None);
            }
            let sealed = read_packet(&path)?;
            let id = Vault::id(&sealed);
            if h.contains(&id) {
                self.clear_delivery()?;
                return Ok(None);
            }
            let packet = decode(&h.vault, &id, &sealed).map_err(io::Error::other)?;
            if packet.header.action != Action::Adopt || packet.header.branch != writer {
                return Err(io::Error::other(INVALID));
            }
            let files = h.validate(&packet).map_err(io::Error::other)?;
            (packet.header.source, sealed, files)
        } else {
            let source = h.head(&h.live).ok_or_else(|| io::Error::other(STALE))?;
            let header = Header {
                branch: writer.into(),
                parent: parent.clone(),
                source: source.clone(),
                action: Action::Adopt,
            };
            let Ok(files) = h.adopt(&header) else {
                return Ok(None);
            };
            if files.is_empty() {
                return Ok(None);
            }
            let sealed = h
                .prepare(
                    writer.into(),
                    parent.clone(),
                    Action::Adopt,
                    source.clone(),
                    Changes::new(),
                )
                .map_err(io::Error::other)?;
            (source, sealed, files)
        };
        Ok(Some(Delivery {
            parent,
            source,
            keys: files.into_keys().collect(),
            sealed,
        }))
    }

    pub fn stage_delivery(&mut self, delivery: &Delivery) -> io::Result<()> {
        self.persist(&self.root.join(".pending-delivery"), &delivery.sealed)
    }

    pub fn finish_delivery(&mut self, delivery: Delivery) -> io::Result<()> {
        self.append(&Vault::id(&delivery.sealed), &delivery.sealed)?;
        self.clear_delivery()
    }

    fn clear_delivery(&self) -> io::Result<()> {
        self.check_root()?;
        fs::remove_file(self.root.join(".pending-delivery"))?;
        self.lock.sync_all()
    }

    pub fn append(&mut self, id: &str, sealed: &[u8]) -> io::Result<()> {
        self.accept(id, sealed, true, None)
    }

    pub fn receive(
        &mut self,
        id: &str,
        sealed: &[u8],
        branch: &str,
        parent: &str,
    ) -> io::Result<()> {
        self.accept(id, sealed, true, Some((branch, parent)))
    }

    fn persist(&mut self, path: &Path, sealed: &[u8]) -> io::Result<()> {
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
        staged.persist_noclobber(path).map_err(|e| e.error)?;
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
        let packet = decode(&self.history.vault, id, sealed).map_err(io::Error::other)?;
        if route.is_some_and(|(b, p)| packet.header.branch != b || packet.header.parent != p) {
            return Err(io::Error::other(INVALID));
        }
        if self.history.contains(id) {
            self.packet(id)?;
            return Ok(());
        }
        let files = self.history.validate(&packet).map_err(io::Error::other)?;
        let slot = self.order.len();
        if write {
            self.persist(&self.path(slot, id), sealed)?;
        }
        self.history.install(id, packet.header, files);
        self.slots.insert(id.into(), slot);
        self.order.push(id.into());
        Ok(())
    }
}

fn read_packet(path: &Path) -> io::Result<Vec<u8>> {
    let stat = path.symlink_metadata()?;
    if !stat.is_file() || stat.len() > LIMIT as u64 {
        return Err(io::Error::other(INVALID));
    }
    fs::read(path)
}
