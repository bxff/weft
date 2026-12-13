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
        self.ready(branch)?;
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

    fn ready(&self, branch: &str) -> io::Result<()> {
        if self.uncertain
            || self.history.parts.contains_key(branch)
            || !identifier(branch, 32)
            || !matches!(self.delivery_path(branch).symlink_metadata(), Err(e) if e.kind() == io::ErrorKind::NotFound)
        {
            return Err(io::Error::other(STALE));
        }
        Ok(())
    }

    // A pending tablet writer starts with an empty replica fork. Before
    // registration both writers defer delivery. In particular, never put
    // a merged page into the stock copy before its key is confirmed.
    fn local_saves(&self, writer: &str, pin: &str) -> io::Result<Vec<(&str, &Files)>> {
        let stale = || io::Error::other(STALE);
        let tip = self.history.tip(writer).ok_or_else(stale)?;
        let mut saves = Vec::new();
        for (id, entry) in self.history.path(tip) {
            let h = &entry.header;
            if h.branch != writer {
                return Err(stale());
            }
            match h.action {
                kind if kind.replica() && entry.files.is_empty() && h.parent == pin => {
                    saves.reverse();
                    return Ok(saves);
                }
                Action::Edit if entry.files.values().all(|f| f.value.is_some()) => {
                    saves.push((id, &entry.files))
                }
                Action::Adopt if entry.files.is_empty() => (),
                _ => return Err(stale()),
            }
        }
        Err(stale())
    }

    /// Keep the actual tablet bytes when registering independently edited
    /// pages or reading positions against the same native snapshot.
    pub fn independent_file(&self, pin: &str, key: &str, bytes: &[u8]) -> io::Result<bool> {
        if matches!(key, "metadata" | "content") {
            return Ok(self.read_entry(pin, key)?.is_some_and(|before| {
                if key == "metadata" {
                    crate::catalogue::independent_metadata(&before, bytes)
                } else {
                    crate::catalogue::same_catalogue(&before, bytes)
                }
            }));
        }
        Ok(native_ink(key)
            && crate::ink::framed(bytes)
            && self
                .read_entry(pin, key)?
                .is_some_and(|b| crate::ink::framed(&b)))
    }

    /// Keep the page left by stock sync as an independent observation.
    /// The ordinary mirror still describes the actual files on disk.
    /// Return the verified live revision once both observations have merged.
    #[cfg(feature = "relay")]
    pub fn capture_siblings<'a>(
        &mut self,
        stock: &str,
        keys: impl Iterator<Item = &'a str> + Clone,
        read: impl Fn(&str) -> io::Result<Vec<u8>>,
        verify: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<Option<String>> {
        let stale = || io::Error::other(STALE);
        let writer = crate::relay::Relay::sibling_writer(stock);
        let h = &self.history;
        let live = h.head(&h.live).ok_or_else(stale)?;
        let primary = h.head(stock).ok_or_else(stale)?;
        let previous = h.head(&writer);
        if !h.accepts_writer(stock, true) || !h.accepts_writer(&writer, true) {
            return Err(stale());
        }
        for id in std::iter::once(&primary).chain(&previous) {
            if !h.is_confirmed(id) || h.needs_merge(id).map_err(io::Error::other)? {
                return Ok(None);
            }
        }
        if !h.is_confirmed(&live) {
            return Ok(None);
        }
        let content = |id| self.read(id, "content")?.ok_or_else(stale);
        let current = content(&primary)?;
        let pages = crate::catalogue::document_pages(&current).map_err(io::Error::other)?;
        if h.background(&primary) != h.background(&live)
            || keys.clone().any(|key| {
                key != "metadata" && (!native_ink(key) || !pages.iter().any(|p| p == page(key)))
            })
        {
            return Err(stale());
        }
        crate::catalogue::same_background(
            &current,
            &content(&live)?,
            keys.clone().filter(|&k| native_ink(k)).map(page),
        )
        .map_err(io::Error::other)?;
        // A restart can leave just a subset of the already merged pages.
        // Compare before adopting, or replay would upload them again.
        let mut inputs = Vec::new();
        let mut saved = true;
        for key in keys {
            let bytes = read(key)?;
            // A rename or move may land after the sidecar was accepted.
            // Its original anchor, rather than today's title, proves a retry.
            if key == "metadata" {
                let value = hash(Some(&bytes));
                let original = h
                    .path(previous.as_deref().unwrap_or(&live))
                    .take_while(|(_, e)| e.header.branch == writer)
                    .filter(|(_, e)| e.header.action == Action::Edit)
                    .chain(h.path(&live))
                    .find(|(_, e)| e.files.get(key).is_some_and(|f| f.value == value));
                if let Some((id, _)) = original {
                    let (_, anchor) = h.origin(id).map_err(io::Error::other)?;
                    if h.is_confirmed(id)
                        && self.independent_file(anchor, key, &bytes)?
                        && self.verify_entry(id, key, &bytes)?
                    {
                        continue;
                    }
                }
            }
            if !self.independent_file(&live, key, &bytes)? {
                return Err(stale());
            }
            saved &= self.verify_entry(previous.as_deref().unwrap_or(&live), key, &bytes)?;
            // If another page is new, adoption replaces this page's base too.
            inputs.push(key);
        }
        if saved {
            verify()?;
            return Ok(Some(live));
        }
        self.fork_mirror(&writer, Some(&live))?;
        if let Some(d) = self.delivery(&writer, false)? {
            self.append(&Vault::id(&d.sealed), &d.sealed)?;
        }
        let inputs = inputs
            .into_iter()
            .map(|key| Ok((key.to_owned(), read(key)?)));
        self.capture(&writer, inputs, verify)?;
        Ok(None)
    }

    /// Two offline tablets can register the same book under different
    /// keys. Preserve the first independent ink and replay later saves.
    /// Check an interrupted import save by save before resuming it.
    pub fn enroll_from(
        &mut self,
        writer: &str,
        pin: &str,
        prior: &Self,
        old: &str,
    ) -> io::Result<()> {
        self.ready(writer)?;
        prior.ready(old)?;
        let stale = || io::Error::other(STALE);
        let h = &prior.history;
        // An observed writer can have an explicit merge even without a
        // peer. Locate its real starting point instead of guessing from the
        // files in the newest merge.
        let (first, initial) = h
            .path(h.tip(&h.live).ok_or_else(stale)?)
            .find(|(_, e)| e.header.action != Action::Merge || !h.on_branch(old, &e.header.source))
            .ok_or_else(stale)?;
        if h.heads.len() != 2
            || !h.parts.is_empty()
            || initial.parent.is_some()
            || initial.header.action != Action::Edit
            || !self.history.live_contains(&self.history.live, pin)
        {
            return Err(stale());
        }
        let mut source = prior.local_saves(old, first)?;
        let read = |id, key: &str| prior.read_entry(id, key)?.ok_or_else(stale);
        // Compare physical keys as well as logical names. A large PDF can
        // begin with exactly the bytes of a smaller one.
        let target = self.history.latest_since(pin, ROOT);
        if initial.files.len() != target.len()
            || !["document", "metadata", "content"]
                .iter()
                .all(|k| target.contains_key(k))
        {
            return Err(stale());
        }
        let mut independent = Files::new();
        for (key, file) in &initial.files {
            if !target.contains_key(key.as_str()) {
                return Err(stale());
            }
            let bytes = read(first, key)?;
            if !self.verify_entry(pin, key, &bytes)? {
                if !self.independent_file(pin, key, &bytes)? {
                    return Err(stale());
                }
                independent.insert(key.clone(), file.clone());
            }
        }
        let mut kind = h.heads[old].kind;
        if !independent.is_empty() {
            if kind == Action::Replica {
                kind = Action::Import;
            }
            source.insert(0, (first, &independent));
        }
        self.fork(writer, Some(pin), kind)?;
        let saved = self.local_saves(writer, pin)?;
        // A full initial page can become a delta against the registered
        // copy. Compare the resulting files, independent of their storage.
        if saved.len() > source.len()
            || saved.iter().zip(&source).any(|((_, a), (_, b))| {
                a.len() != b.len()
                    || a.iter()
                        .any(|(k, f)| b.get(k).is_none_or(|g| f.value != g.value))
            })
        {
            return Err(stale());
        }
        for (id, files) in source.into_iter().skip(saved.len()) {
            let inputs = files.keys().map(|key| Ok((key.clone(), read(id, key)?)));
            self.capture(writer, inputs, || Ok(()))?;
        }
        Ok(())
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
        let mut inputs = files.into_iter();
        let mut projection = None;
        loop {
            let derived = projection.is_some();
            let Some(file) = projection.take().or_else(|| inputs.next()) else {
                break;
            };
            let (key, bytes) = file?;
            if !seen.insert(key.clone()) || bytes.len() > LIMIT {
                return Err(invalid());
            }
            let old = self.history.version(base, &key);
            if !derived
                && (old.is_none() && source::unused(&key, &bytes) || hash(Some(&bytes)) == old)
            {
                continue;
            }
            let before = if old.is_some() {
                self.read_entry(base, &key)?
            } else {
                None
            };
            // Each offline save must be restorable on its own. A tablet
            // edits the ink but cannot update a browser object's metadata.
            if native_ink(&key) && self.history.is_replica(branch) {
                let overlay = format!("{}/overlay", page(&key));
                if let (Some(ink), Some(old)) = (&before, self.read_entry(base, &overlay)?) {
                    // Keep even an unfamiliar scene on the input branch.
                    // Only a verified projection may be restored or published.
                    projection = overlay::reconcile_overlay(ink, &bytes, &old)
                        .map(|updated| Ok((overlay, updated)));
                }
            }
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
                    .patch(key.clone(), prior, Some(after), derived)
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

#[test]
fn registration_replays_only_the_unsaved_suffix_at_a_shared_anchor() {
    let home = tempfile::tempdir().unwrap();
    let remote = tempfile::tempdir().unwrap();
    let live = "03".repeat(16);
    let writer = "04".repeat(16);
    let old = "05".repeat(16);
    let seed = |folder: &Path, key| {
        let mut log = Journal::open(folder, Vault::new(&[key; 16], &[key; 32]).unwrap()).unwrap();
        log.capture(
            &live,
            ["document", "metadata", "content", "p/ink"].map(|k| Ok((k.into(), vec![1]))),
            || Ok(()),
        )
        .unwrap();
        log
    };
    let mut a = seed(home.path(), 1);
    let mut b = seed(remote.path(), 2);
    let first = b.history.head(&live).unwrap();
    let draw = |log: &mut Journal, branch: &str, x| {
        log.capture(
            branch,
            [Ok(("p/ink".into(), vec![x; BATCH * 2]))],
            || Ok(()),
        )
        .unwrap()
    };
    draw(&mut b, &live, 8);
    a.fork_mirror(&old, None).unwrap();
    draw(&mut a, &old, 5);
    let newer = b.history.head(&live).unwrap();
    assert!(b.enroll_from(&writer, &newer, &a, &old).is_err());
    assert!(b.enroll_from(&writer, &first, &a, &writer).is_err());
    assert!(b.history.head(&writer).is_none());
    b.enroll_from(&writer, &first, &a, &old).unwrap();
    let imported = b.history.head(&writer).unwrap();
    assert!(b.history.observed(&imported));
    assert!(b.fork_writer(&writer, None).is_err());
    drop(b);
    draw(&mut a, &old, 6);
    let mut b = Journal::open(remote.path(), Vault::new(&[2; 16], &[2; 32]).unwrap()).unwrap();
    b.enroll_from(&writer, &first, &a, &old).unwrap();
    let last = b.history.head(&writer).unwrap();
    b.enroll_from(&writer, &first, &a, &old).unwrap();
    assert_eq!(
        b.history
            .revisions_since(&last, Some(imported.clone()))
            .unwrap(),
        std::slice::from_ref(&last)
    );
    assert_eq!(b.history.head(&writer).unwrap(), last);
    for (id, x) in [(imported, 5), (last, 6), (newer, 8)] {
        assert_eq!(b.read(&id, "p/ink").unwrap().unwrap(), vec![x; BATCH * 2]);
    }
    draw(&mut b, &writer, 7);
    draw(&mut a, &old, 9);
    assert!(b.enroll_from(&writer, &first, &a, &old).is_err());
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn a_stock_sibling_waits_for_its_own_merge_across_restart() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
    let mut log = open()?;
    let (live, stock) = ("01".repeat(16), "02".repeat(16));
    let page = "00000000-1111-2222-3333-444444444444";
    let key = format!("{page}/ink");
    let content = format!(r#"{{"fileType":"notebook","pages":["{page}"]}}"#);
    let frame = |value| {
        let mut bytes =
            b"reMarkable .lines file, version=6          \x01\0\0\0\0\x01\x01\x01".to_vec();
        bytes.push(value);
        bytes
    };
    log.capture(
        &live,
        [
            Ok(("content".into(), content.into_bytes())),
            Ok((key.clone(), frame(1))),
        ],
        || Ok(()),
    )?;
    log.fork_mirror(&stock, None)?;
    let capture = |log: &mut Journal| {
        log.capture_siblings(
            &stock,
            std::iter::once(key.as_str()),
            |_| Ok(frame(2)),
            || Ok(()),
        )
    };
    let confirm = |log: &mut Journal| -> io::Result<()> {
        for id in log.ids().cloned().collect::<Vec<_>>() {
            if !log.history.is_confirmed(&id) {
                log.received_locally(&id)?;
            }
        }
        log.save_frontier()
    };
    assert!(capture(&mut log)?.is_none());
    assert_eq!(log.ids().len(), 2);
    confirm(&mut log)?;
    assert!(capture(&mut log)?.is_none());
    let incoming = log
        .history
        .head(&crate::relay::Relay::sibling_writer(&stock))
        .unwrap();
    confirm(&mut log)?;
    drop(log);
    let mut log = open()?;
    assert!(capture(&mut log)?.is_none());
    let parent = log.history.head(&live).unwrap();
    let mut changes = Changes::new();
    changes.resolve(key.clone(), frame(1), frame(3)).unwrap();
    let merge = log
        .history
        .prepare(live, parent, Action::Merge, incoming.clone(), changes)
        .unwrap();
    log.append(&Vault::id(&merge), &merge)?;
    assert!(capture(&mut log)?.is_none());
    confirm(&mut log)?;
    assert_eq!(capture(&mut log)?, Some(Vault::id(&merge)));
    assert_eq!(log.ids().len(), 5);
    assert_eq!(log.read(&incoming, &key)?, Some(frame(2)));
    Ok(())
}
