use super::*;
use tempfile::TempDir;

// Exercise the same boundaries with small files in the unit test.
const BATCH: usize = if cfg!(test) { 4096 } else { LIMIT / 2 };

fn packet_count(dir: &Path) -> io::Result<usize> {
    if !dir.symlink_metadata()?.is_dir() {
        return Err(io::Error::other(INVALID));
    }
    fs::read_dir(dir)?.try_fold(0, |n, entry| entry.map(|_| n + 1))
}

impl Journal {
    /// Capture a stable inventory. The iterator supplies only files to check.
    /// A missing file is never an implicit deletion.
    pub fn capture(
        &mut self,
        branch: &str,
        files: impl IntoIterator<Item = io::Result<(String, Vec<u8>)>>,
        verify: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        if self.uncertain
            || self.history.parts.contains_key(branch)
            || !identifier(branch, 32)
            || !matches!(self.root.join(".pending-delivery").symlink_metadata(), Err(e) if e.kind() == io::ErrorKind::NotFound)
        {
            return Err(io::Error::other(STALE));
        }
        let start = self.ids().len();
        let base = self.history.head(branch).unwrap_or_else(|| ROOT.into());
        let result = self.stage(branch, &base, files, verify);
        if result.is_err() {
            // Staging is private to this exclusive borrow. Until the directory
            // rename there is no durable capture and no change to a branch.
            self.history.entries.truncate(start);
            self.history.parts.remove(branch);
            if start == 0 {
                self.history.live.clear();
            }
        }
        result
    }

    fn stage(
        &mut self,
        branch: &str,
        base: &str,
        files: impl IntoIterator<Item = io::Result<(String, Vec<u8>)>>,
        verify: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        let invalid = || io::Error::other(INVALID);
        let start = self.ids().len();
        let mut directory: Option<TempDir> = None;
        let mut changes = Changes::new();
        let mut size = 0;
        let mut seen = BTreeSet::new();
        for file in files {
            let (key, bytes) = file?;
            if !seen.insert(key.clone()) || bytes.len() > LIMIT {
                return Err(invalid());
            }
            let old = self.history.version(base, &key);
            if old.is_none() && source::unused(&key, &bytes) || hash(Some(&bytes)) == old {
                continue;
            }
            let before = if old.is_some() {
                self.read_entry(base, &key)?
            } else {
                None
            };
            // A maximum-size file still needs room for its encrypted header.
            // Split only a large replacement, never a small delta on a large file.
            let mut prior = before.as_deref();
            let (prefix, suffix, middle) = retained(prior.unwrap_or_default(), &bytes);
            // Three postcard u32 fields cost at most 15 bytes.
            let reused = middle.map_or(0, |run| run.len as usize - 15);
            let inserted = bytes.len() - prefix - suffix - reused;
            let split = (inserted > BATCH).then(|| &bytes[..BATCH]);
            for after in split.into_iter().chain([bytes.as_slice()]) {
                let cost = key.len() + 128 + inserted.min(BATCH);
                if size > 0 && size + cost > BATCH {
                    if directory.is_none() {
                        directory = Some(
                            tempfile::Builder::new()
                                .prefix(".pending-capture-")
                                .tempdir_in(&self.root)?,
                        );
                    }
                    self.write_part(
                        directory.as_ref().unwrap(),
                        branch,
                        base,
                        std::mem::take(&mut changes),
                    )?;
                    size = 0;
                }
                size += cost;
                changes
                    .patch(key.clone(), prior, Some(after), false)
                    .map_err(io::Error::other)?;
                prior = Some(after);
            }
        }
        if changes.is_empty() {
            return verify();
        }
        let mut header = Header {
            branch: branch.into(),
            parent: base.into(),
            action: Action::Edit,
            source: String::new(),
        };
        if let Some(dir) = &directory {
            self.write_part(dir, branch, base, std::mem::take(&mut changes))?;
            header.parent.clone_from(&self.history.parts[branch]);
            header.source.clone_from(&header.parent);
        }
        let (sealed, header, files) = self
            .history
            .encode(Packet { header, changes })
            .map_err(io::Error::other)?;
        let id = Vault::id(&sealed);
        let end = self.ids().len();
        if let Some(dir) = directory {
            self.stage_packet(&dir, &sealed)?;
            File::open(dir.path())?.sync_all()?;
            verify()?;
            self.check_root()?;
            if packet_count(dir.path())? != end - start + 1 {
                return Err(invalid());
            }
            let target = self.path(start, &format!("@{id}"));
            for slot in start..=end {
                let expected = if slot == end { &id } else { &self.ids()[slot] };
                if Vault::id(&read_packet(&dir.path().join(slot.to_string()))?) != *expected {
                    return Err(invalid());
                }
            }
            self.uncertain = true;
            fs::rename(dir.path(), &target)?;
            self.lock.sync_all()?;
            self.check_root()?;
            for slot in start..=end {
                self.batches.insert(slot, target.join(slot.to_string()));
            }
            self.uncertain = false;
        } else {
            verify()?;
            self.persist(&self.path(end, &id), &sealed)?;
        }
        self.history.install(&id, header, files);
        Ok(())
    }

    fn write_part(
        &mut self,
        dir: &TempDir,
        branch: &str,
        base: &str,
        changes: Changes,
    ) -> io::Result<()> {
        let parent = self.history.parts.get(branch).map_or(base, String::as_str);
        let header = Header {
            branch: branch.into(),
            parent: parent.into(),
            action: Action::Part,
            source: String::new(),
        };
        let (sealed, header, files) = self
            .history
            .encode(Packet { header, changes })
            .map_err(io::Error::other)?;
        self.stage_packet(dir, &sealed)?;
        self.history.install(&Vault::id(&sealed), header, files);
        Ok(())
    }

    fn stage_packet(&self, dir: &TempDir, bytes: &[u8]) -> io::Result<()> {
        let mut file = File::create_new(dir.path().join(self.ids().len().to_string()))?;
        file.write_all(bytes)?;
        file.sync_all()
    }

    // The directory appears in a single rename. Its name pins the last
    // packet, whose authenticated parent chain covers the entire edit.
    pub(super) fn load_capture(&mut self, dir: &Path, last: &str) -> io::Result<()> {
        let mut prior = String::new();
        let count = packet_count(dir)?;
        for i in 0..count {
            let slot = self.ids().len();
            let path = dir.join(slot.to_string());
            let bytes = read_packet(&path)?;
            let id = Vault::id(&bytes);
            self.accept(&id, &bytes, false, None)?;
            let entry = &self.history.entries[&id];
            if self.ids().len() != slot + 1
                || i > 0 && entry.header.parent != prior
                || (i + 1 < count) != (entry.header.action == Action::Part)
            {
                return Err(io::Error::other(INVALID));
            }
            self.batches.insert(slot, path);
            prior = id;
        }
        if count < 2 || prior != last {
            return Err(io::Error::other(INVALID));
        }
        Ok(())
    }
}

#[test]
fn only_a_complete_capture_advances_the_notebook() {
    let dir = tempfile::tempdir().unwrap();
    let fresh = |path: &Path| Journal::open(path, Vault::new(&[1; 16], &[2; 32]).unwrap());
    let live = "01".repeat(16);
    let writer = "02".repeat(16);
    let mut log = fresh(dir.path()).unwrap();
    let files = || {
        [
            Ok(("document".into(), vec![1])),
            Ok(("p/ink".into(), vec![9; 2 * BATCH])),
        ]
    };
    // Changing a staged file invalidates the whole save, including its in-memory index.
    for name in ["0", "extra"] {
        let corrupt = || {
            let temp = fs::read_dir(dir.path())?.next().unwrap()?.path();
            fs::write(temp.join(name), b"damaged")
        };
        assert!(log.capture(&live, files(), corrupt).is_err());
        assert_eq!(log.ids().len(), 0);
    }
    log.capture(&live, files(), || Ok(())).unwrap();
    let tip = log.history.head(&live).unwrap();
    drop(log);
    let log = fresh(dir.path()).unwrap();
    let peer_dir = tempfile::tempdir().unwrap();
    for id in log.ids() {
        let mut peer = fresh(peer_dir.path()).unwrap();
        let bytes = log.packet(id).unwrap();
        peer.append(id, &bytes).unwrap();
        if id != &tip {
            assert!(peer.history.head(&live).is_none() && peer.keys(id).is_empty());
            assert!(peer.read(id, "p/ink").is_err());
            assert!(peer.fork_writer(&writer, None).is_err());
            assert!(peer
                .history
                .prepare(
                    live.clone(),
                    id.clone(),
                    Action::Edit,
                    id.clone(),
                    Changes::new()
                )
                .is_err());
        }
    }
    let peer = fresh(peer_dir.path()).unwrap();
    assert_eq!(
        peer.history.revisions_since(&tip, None).unwrap(),
        std::slice::from_ref(&tip)
    );
    assert_eq!(
        peer.history.page_versions(&tip, "p").unwrap(),
        std::slice::from_ref(&tip)
    );
    assert_eq!(peer.read(&tip, "p/ink").unwrap(), Some(vec![9; 2 * BATCH]));
    fs::remove_file(&log.batches[&0]).unwrap();
    drop(log);
    assert!(fresh(dir.path()).is_err());
}
