//! One owner, one committed append boundary. Nothing past it was published.
//! Each object is verified before use. The encrypted state authenticates the
//! committed frame order as well as the exact installed views and receipts.
use super::*;
use std::{
    fs::OpenOptions,
    io::Read,
    os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt},
    path::PathBuf,
    sync::Arc,
};

const STATE: &str = "journal.v3";
const DATA: &str = "saves.v3";
const FILE_LIMIT: usize = 32 << 20;
const RECORD_LIMIT: usize = 8 << 20;
pub(super) const CHUNK: usize = 4 << 20;

#[derive(Clone, Copy)]
pub(super) struct Slot {
    at: u64,
    size: u32,
    hash: [u8; 32],
}

#[derive(Serialize, Deserialize, Default, Clone)]
pub(super) struct Boundary {
    end: u64,
    hash: [u8; 32],
}

impl Boundary {
    fn extend(&mut self, bytes: &[u8]) -> io::Result<Slot> {
        let slot = Slot {
            at: self.end.checked_add(4).ok_or_else(invalid)?,
            size: bytes.len().try_into().map_err(|_| invalid())?,
            hash: Sha256::digest(bytes).into(),
        };
        self.end = slot
            .at
            .checked_add(u64::from(slot.size))
            .ok_or_else(invalid)?;
        self.hash = Sha256::new()
            .chain_update(self.hash)
            .chain_update(slot.hash)
            .finalize()
            .into();
        Ok(slot)
    }
}

pub(crate) fn bounded(path: &Path, limit: usize) -> io::Result<Vec<u8>> {
    let stat = path.symlink_metadata()?;
    if !stat.is_file() || stat.len() > limit as u64 {
        return Err(invalid());
    }
    let file = File::open(path)?;
    if (stat.dev(), stat.ino()) != identity(&file)? {
        return Err(invalid());
    }
    same_file(&file, path)?;
    let mut bytes = Vec::with_capacity(stat.len() as usize);
    file.take(stat.len() + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != stat.len() {
        return Err(invalid());
    }
    Ok(bytes)
}

fn identity(file: &File) -> io::Result<(u64, u64)> {
    let m = file.metadata()?;
    Ok((m.dev(), m.ino()))
}

fn same_file(file: &File, path: &Path) -> io::Result<()> {
    let m = path.symlink_metadata()?;
    if (m.dev(), m.ino()) != identity(file)? {
        return Err(io::Error::other("Journal directory or file changed"));
    }
    Ok(())
}

fn stamp(data: &File) -> io::Result<(u64, i64, i64)> {
    let stat = data.metadata()?;
    Ok((stat.len(), stat.ctime(), stat.ctime_nsec()))
}

// A concurrent spawn may hold a duplicate of the directory descriptor
// until exec. Explicitly release ownership on the final journal or replay
// handle, so a restart need not wait for that unrelated child.
struct DirectoryLock(File);

impl Drop for DirectoryLock {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

pub(super) struct Disk {
    root: PathBuf,
    lock: Arc<DirectoryLock>,
    data: File,
    data_version: (u64, i64, i64),
    dirty: bool,
    stamp: Option<([u8; 32], usize)>,
}

impl Disk {
    pub(super) fn open(dir: &Path) -> io::Result<Self> {
        if !dir.symlink_metadata()?.is_dir() {
            return Err(invalid());
        }
        let root = dir.canonicalize()?;
        let lock = File::open(&root)?;
        lock.try_lock()?;
        let lock = Arc::new(DirectoryLock(lock));
        same_file(&lock.0, dir)?;
        let path = root.join(DATA);
        let data = match path.symlink_metadata() {
            Ok(m) if m.is_file() && m.nlink() == 1 => {
                OpenOptions::new().read(true).write(true).open(&path)?
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound && !root.join(STATE).try_exists()? => {
                OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(&path)?
            }
            _ => return Err(invalid()),
        };
        let disk = Self {
            root,
            lock,
            data_version: stamp(&data)?,
            dirty: false,
            data,
            stamp: None,
        };
        disk.check()?;
        Ok(disk)
    }

    pub(super) fn check(&self) -> io::Result<()> {
        same_file(&self.lock.0, &self.root)?;
        same_file(&self.data, &self.root.join(DATA))?;
        if self.data.metadata()?.nlink() != 1 || stamp(&self.data)? != self.data_version {
            return Err(invalid());
        }
        Ok(())
    }

    pub(super) fn root(&self) -> &Path {
        &self.root
    }

    pub(super) fn identity(&self) -> io::Result<(u64, u64)> {
        identity(&self.lock.0)
    }

    fn write(&self, name: &str, bytes: &[u8], replace: bool) -> io::Result<()> {
        self.check()?;
        let mut tmp = tempfile::Builder::new()
            .prefix(".pending-")
            .tempfile_in(&self.root)?;
        tmp.write_all(bytes)?;
        tmp.as_file().sync_all()?;
        let dest = self.root.join(name);
        if replace {
            tmp.persist(dest)
        } else {
            tmp.persist_noclobber(dest)
        }
        .map_err(|e| e.error)?;
        self.lock.0.sync_all()?;
        self.check()
    }

    pub(super) fn secret(
        &self,
        vault: &Vault,
        name: &str,
        purpose: &str,
    ) -> io::Result<Option<Vec<u8>>> {
        self.check()?;
        match bounded(&self.root.join(name), FILE_LIMIT) {
            Ok(bytes) => vault
                .decrypt(Kind::Data, &bytes, purpose)
                .map(Some)
                .map_err(io::Error::other),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    pub(super) fn store_secret(
        &self,
        vault: &Vault,
        name: &str,
        purpose: &str,
        bytes: &[u8],
    ) -> io::Result<()> {
        let sealed = vault
            .encrypt(Kind::Data, bytes, purpose)
            .map_err(io::Error::other)?;
        if sealed.len() > FILE_LIMIT {
            return Err(invalid());
        }
        self.write(name, &sealed, true)
    }

    pub(super) fn load(
        &mut self,
        vault: &Vault,
    ) -> io::Result<(Option<State>, usize, BTreeSet<String>)> {
        let bytes = match bounded(&self.root.join(STATE), FILE_LIMIT) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == io::ErrorKind::NotFound && self.data.metadata()?.len() == 0 => {
                return Ok((None, vault.keys.len(), BTreeSet::new()))
            }
            Err(e) => return Err(e),
        };
        self.stamp = Some((Sha256::digest(&bytes).into(), bytes.len()));
        let plain = vault
            .decrypt(Kind::Data, &bytes, "journal/3")
            .map_err(io::Error::other)?;
        // Postcard structs have no length marker. Appending a field to each
        // copy would shift the following fields of every older journal.
        let (mut state, tail) =
            postcard::take_from_bytes::<State>(&plain).map_err(|_| invalid())?;
        let mut unresolved = BTreeSet::new();
        if tail.is_empty() {
            for copy in state.copies.values() {
                if copy.view.basis.tag != copy.origin {
                    unresolved.insert(copy.origin.clone());
                }
            }
        } else {
            let (origins, rest) = postcard::take_from_bytes(tail).map_err(|_| invalid())?;
            if !rest.is_empty() {
                return Err(invalid());
            }
            state.origins = origins;
        }
        let prefix = vault.generation(&bytes).map_err(io::Error::other)? + 1;
        self.lock.0.sync_all()?;
        Ok((Some(state), prefix, unresolved))
    }

    // This is a bound on the *prospective* sealed state, not merely a
    // heuristic. A bounded inventory needs at most 4096 * (65 + 3)
    // writer/count bytes + 32768 * 20 range bytes + <128 tag/vector
    // bytes (even counting worst-case u64 varints). The receive path
    // changes only the record boundary, issued sequence and progress;
    // warm same-key receipt confirmation can grow by <128 other bytes.
    // Less than 1 MiB total, including a possible envelope header change.
    // Enforce wire limits here too, independent of the caller.
    #[cfg(feature = "relay")]
    pub(super) fn room_for_receipt(&self, head: &Inventory) -> bool {
        self.stamp
            .is_some_and(|(_, size)| size <= FILE_LIMIT - (1 << 20))
            && head.tag.len() == 64
            && head.have.len() <= 4096
            && head
                .have
                .iter()
                .all(|h| h.writer.len() == 64 && h.ranges.len() <= 4096)
            && head.have.iter().map(|h| h.ranges.len()).sum::<usize>() <= 32768
    }

    pub(super) fn commit(&mut self, vault: &Vault, state: &State) -> io::Result<()> {
        let plain = postcard::to_allocvec(&(state, &state.origins)).map_err(io::Error::other)?;
        let bytes = vault
            .encrypt(Kind::Data, &plain, "journal/3")
            .map_err(io::Error::other)?;
        if bytes.len() > FILE_LIMIT {
            return Err(invalid());
        }
        if let Some((old, _)) = self.stamp {
            if <[u8; 32]>::from(Sha256::digest(bounded(&self.root.join(STATE), FILE_LIMIT)?)) != old
            {
                return Err(stale());
            }
        }
        if self.dirty {
            self.data.sync_data()?;
            self.dirty = false;
        }
        self.write(STATE, &bytes, self.stamp.is_some())?;
        self.stamp = Some((Sha256::digest(&bytes).into(), bytes.len()));
        Ok(())
    }

    pub(super) fn append(&mut self, end: &mut Boundary, save: &Save) -> io::Result<Slot> {
        self.check()?;
        let bytes = postcard::to_allocvec(save).map_err(io::Error::other)?;
        if bytes.len() > RECORD_LIMIT || self.data.metadata()?.len() < end.end {
            return Err(invalid());
        }
        let slot = end.extend(&bytes)?;
        self.data
            .write_all_at(&slot.size.to_be_bytes(), slot.at - 4)?;
        self.data.write_all_at(&bytes, slot.at)?;
        if self.data_version.0 > end.end {
            self.data.set_len(end.end)?
        }
        self.data_version = stamp(&self.data)?;
        self.dirty = true;
        Ok(slot)
    }

    #[cfg(feature = "relay")]
    pub(super) fn recheck(
        &self,
        vault: Vault,
        boundary: Boundary,
    ) -> io::Result<impl FnOnce() -> io::Result<Log> + Send + 'static> {
        let disk = Self {
            root: self.root.clone(),
            lock: self.lock.clone(),
            data: self.data.try_clone()?,
            data_version: self.data_version,
            dirty: false,
            stamp: self.stamp,
        };
        Ok(move || {
            let mut log = Log::new(vault);
            disk.replay(&boundary, |_, save| {
                log.receive_with(&save, |id| disk.fetch(id))
                    .map_err(io::Error::other)?;
                Ok(())
            })?;
            disk.check()?;
            Ok(log)
        })
    }

    pub(super) fn replay(
        &self,
        expected: &Boundary,
        mut receive: impl FnMut(Slot, Save) -> io::Result<()>,
    ) -> io::Result<()> {
        if self.data.metadata()?.len() < expected.end {
            return Err(invalid());
        }
        let mut cursor = Boundary::default();
        while cursor.end < expected.end {
            let mut len = [0; 4];
            self.data.read_exact_at(&mut len, cursor.end)?;
            let size = u32::from_be_bytes(len) as usize;
            if size == 0 || size > RECORD_LIMIT || (size + 4) as u64 > expected.end - cursor.end {
                return Err(invalid());
            }
            let mut bytes = vec![0; size];
            self.data.read_exact_at(&mut bytes, cursor.end + 4)?;
            let save = postcard::from_bytes(&bytes).map_err(|_| invalid())?;
            receive(cursor.extend(&bytes)?, save)?;
        }
        if cursor.hash != expected.hash {
            return Err(invalid());
        }
        Ok(())
    }

    pub(super) fn save(&self, slot: Slot) -> io::Result<Save> {
        self.check()?;
        let mut len = [0; 4];
        self.data.read_exact_at(&mut len, slot.at - 4)?;
        if u32::from_be_bytes(len) != slot.size {
            return Err(invalid());
        }
        let mut bytes = vec![0; slot.size as usize];
        self.data.read_exact_at(&mut bytes, slot.at)?;
        if <[u8; 32]>::from(Sha256::digest(&bytes)) != slot.hash {
            return Err(invalid());
        }
        postcard::from_bytes(&bytes).map_err(|_| invalid())
    }

    pub(super) fn object(&self, id: &str) -> io::Result<Vec<u8>> {
        if !identifier(id, 64) {
            return Err(invalid());
        }
        let bytes = bounded(&self.root.join(format!("object-{id}")), CHUNK)?;
        if Vault::id(&bytes) != id {
            return Err(invalid());
        }
        Ok(bytes)
    }

    pub(super) fn fetch(&self, id: &str) -> Result<Vec<u8>, &'static str> {
        self.object(id).map_err(|_| "Journal object unavailable")
    }

    pub(super) fn stage(&self, id: &str, bytes: &[u8]) -> io::Result<()> {
        if bytes.is_empty() || bytes.len() > CHUNK || Vault::id(bytes) != id {
            return Err(invalid());
        }
        match self.object(id) {
            Ok(old) if old == bytes => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                self.write(&format!("object-{id}"), bytes, false)
            }
            _ => Err(invalid()),
        }
    }

    pub(super) fn objects(&self, save: &Save) -> io::Result<Objects> {
        if save.objects.len() > 4096 {
            return Err(invalid());
        }
        let mut remaining = log::MAX_OBJECT_BYTES;
        save.objects
            .iter()
            .map(|id| {
                let bytes = self.object(id)?;
                remaining = remaining.checked_sub(bytes.len()).ok_or_else(invalid)?;
                Ok((id.clone(), bytes))
            })
            .collect()
    }
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn only_the_last_journal_handle_releases_the_directory() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let disk = Disk::open(dir.path())?;
    // Model the file description briefly inherited by a child before exec.
    let inherited = disk.lock.0.try_clone()?;
    let replay = disk.recheck(Vault::new(&[1; 16], &[2; 32]).unwrap(), Boundary::default())?;
    drop(disk);
    assert!(Disk::open(dir.path()).is_err_and(|e| e.kind() == io::ErrorKind::WouldBlock));
    replay()?;
    let next = Disk::open(dir.path())?;
    drop(inherited);
    assert!(Disk::open(dir.path()).is_err_and(|e| e.kind() == io::ErrorKind::WouldBlock));
    drop(next);
    Ok(())
}

#[test]
fn old_inventory_registration_recovers_only_its_verified_append_prefix() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let writer = "02".repeat(16);
    let open = || Journal::open(dir.path(), vault.clone());
    let mut j = open()?;
    let stock = "03".repeat(16);
    let empty = j.inventory().tag;
    j.attach(&stock, Provenance::Stock, Some(&empty))?;
    let mut first = Batch::default();
    first
        .put("api/file".to_owned(), None, Some(vec![1]))
        .unwrap();
    let registered = j.publish("edit", first)?;
    let origin = j.inventory();
    j.attach(&writer, Provenance::Editor, Some(&origin.tag))?;
    let mut next = Batch::default();
    next.put("api/file".to_owned(), Some(vec![1]), Some(vec![2]))
        .unwrap();
    let later = j.publish("edit", next)?;
    j.confirm(&j.inventory())?;
    for copy in [&writer, &stock] {
        let delivery = j.delivery(copy, false)?.unwrap();
        j.stage_delivery(&delivery)?;
        j.finish_delivery(&delivery, || Ok(()))?;
    }

    // Write a state in the prior v3 layout. Neither the receipt nor the
    // installed view now contains the original set of saves.
    let write = |plain: &[u8]| -> io::Result<()> {
        let sealed = vault
            .encrypt(Kind::Data, plain, "journal/3")
            .map_err(io::Error::other)?;
        fs::write(dir.path().join(STATE), sealed)
    };
    let scope = j.log.scope();
    let legacy = postcard::to_allocvec(&j.state).unwrap();
    let tag = origin.tag;
    let have = j.log.have();
    j.state.copies.get_mut(&writer).unwrap().origin = Vault::id(b"absent");
    let absent = postcard::to_allocvec(&j.state).unwrap();
    drop(j);

    write(&absent)?;
    assert!(!open()?.live_range(&scope, &registered, &Vault::id(b"absent")));
    let wrong = BTreeMap::from([(tag.clone(), have)]);
    let mut mismatched = legacy.clone();
    mismatched.extend(postcard::to_allocvec(&wrong).unwrap());
    write(&mismatched)?;
    assert!(open().is_err());
    write(&[legacy.as_slice(), &[0, 0]].concat())?;
    assert!(open().is_err());

    write(&legacy)?;
    let j = open()?;
    #[cfg(feature = "relay")]
    let mut j = j;
    assert!(j.live_range(&scope, &registered, &tag));
    assert!(!j.live_range(&scope, &later, &tag));
    assert_eq!(j.state.origins[&tag], origin.have);
    assert!(j.state.origins[&empty].is_empty());
    assert!(!j.live_range(&scope, &registered, &empty));
    #[cfg(feature = "relay")]
    j.verdict(false, Some(j.recheck()?()?))?;
    assert!(j.live_range(&scope, &registered, &tag));
    drop(j);

    // A new state retains a readable v3 prefix and the exact coverage.
    let bytes = fs::read(dir.path().join(STATE))?;
    let plain = vault.decrypt(Kind::Data, &bytes, "journal/3").unwrap();
    let (old_view, tail) = postcard::take_from_bytes::<State>(&plain).unwrap();
    assert_eq!(old_view.copies[&writer].origin, tag);
    assert!(!tail.is_empty());
    let j = open()?;
    assert!(j.live_range(&scope, &registered, &tag));
    assert!(!j.live_range(&scope, &later, &tag));
    assert_eq!(j.read(&tag, "api/file")?, Some(vec![1]));
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn a_named_draft_is_a_selection_but_not_an_inventory_receipt() -> io::Result<()> {
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let source = tempfile::tempdir()?;
    let home = tempfile::tempdir()?;
    let open = || Journal::open(home.path(), vault.clone());
    let mut sender = Journal::open(source.path(), vault.clone())?;
    let mut first = Batch::default();
    first.put("api/file".into(), None, Some(vec![1])).unwrap();
    let base = sender.publish("edit", first)?;
    let prior = sender.inventory();
    let mut local = open()?;
    local.receive(&sender.save(&base)?, &Objects::new())?;
    local.confirm(&prior)?;
    let before = local.progress();

    let mut draft = Batch::default();
    let alias = "1".repeat(64);
    draft.import(&alias, [7; 32], [3; 32]).unwrap();
    draft.named_draft = Some("legacy".into());
    draft
        .put("api/file".into(), Some(vec![1]), Some(vec![2]))
        .unwrap();
    let id = sender.publish("import", draft)?;
    let head = sender.inventory();
    let mut bad = head.clone();
    bad.tag = id.clone();
    assert_ne!(head.tag, id);
    local.receive(&sender.save(&id)?, &Objects::new())?;
    assert!(local.confirm(&bad).is_err());
    assert_eq!(local.progress(), before + 1);
    drop(local);

    let mut local = open()?;
    assert!(local.ids().eq([&base, &id]));
    assert_eq!(local.frontier(), [prior.tag]);
    assert!(!local.is_confirmed(&id));
    for pin in [&id, &alias] {
        local
            .log
            .remember(pin, &head.have)
            .map_err(io::Error::other)?;
        assert_eq!(local.read(pin, "api/file")?, Some(vec![2]));
        bad.tag.clone_from(pin);
        assert!(local.confirm(&bad).is_err());
    }
    // An ordinary signed row and an unrelated 64-hex tag are also not receipts.
    for tag in [base, "0".repeat(64)] {
        bad.tag = tag;
        assert!(local.confirm(&bad).is_err());
    }
    assert_eq!(local.progress(), before + 1);
    assert_eq!(local.read("", "api/file")?, Some(vec![1]));
    local.confirm(&head)?;
    drop(local);
    let local = open()?;
    assert!(local.fully_confirmed());
    assert_eq!(local.read(&head.tag, "api/file")?, Some(vec![1]));
    assert_eq!(local.read(&id, "api/file")?, Some(vec![2]));
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn an_old_draft_receipt_preserves_coverage_until_the_relay_reconfirms() -> io::Result<()> {
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let home = tempfile::tempdir()?;
    let open = || Journal::open(home.path(), vault.clone());
    let mut local = open()?;
    let empty = local.inventory();
    let mut draft = Batch::default();
    draft.named_draft = Some("legacy".into());
    draft.put("api/draft".into(), None, Some(vec![2])).unwrap();
    let id = local.publish("edit", draft)?;
    let head = local.inventory();
    // Recreate an older, properly sealed journal with the exact draft selection.
    local.state.receipt = Some(Selection {
        tag: id.clone(),
        have: head.have.clone(),
    });
    local.commit()?;
    let before = local.progress();
    drop(local);

    let mut local = open()?;
    assert_eq!(local.progress(), before);
    assert_eq!(local.read(&id, "api/draft")?, Some(vec![2]));
    assert!(local.frontier().is_empty());
    assert!(local.confirmed_head().is_none());
    assert!(!local.is_confirmed(&id));
    assert_eq!(local.receipt(), head.have);
    assert!(local.confirm(&empty).is_err());
    let mut bad = head.clone();
    bad.tag = id.clone();
    assert!(local.confirm(&bad).is_err());
    local.confirm(&head)?;
    drop(local);

    let mut local = open()?;
    assert_eq!(local.frontier(), [head.tag]);
    assert!(local.fully_confirmed() && local.is_confirmed(&id));
    // A draft without its exact authenticated coverage remains a hard error.
    local.state.receipt = Some(Selection {
        tag: id,
        have: vec![],
    });
    local.commit()?;
    drop(local);
    assert!(open().is_err());
    Ok(())
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn directory_sync_failure_after_install_requires_reopening_the_journal() -> io::Result<()> {
    use rustix::fs::{open, Mode, OFlags};

    let home = tempfile::tempdir()?;
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let reopen = || Journal::open(home.path(), vault.clone());
    let writer = "02".repeat(16);
    let mut j = reopen()?;
    let mut first = Batch::default();
    first.put("api/file".into(), None, Some(vec![1])).unwrap();
    j.publish("edit", first)?;
    j.attach(&writer, Provenance::Editor, Some(&j.inventory().tag))?;
    let mut next = Batch::default();
    next.put("api/file".into(), Some(vec![1]), Some(vec![2]))
        .unwrap();
    j.publish("edit", next)?;
    j.confirm(&j.inventory())?;
    let d = j.delivery(&writer, false)?.unwrap();
    j.stage_delivery(&d)?;
    let progress = j.progress();
    let path = home.path().join(STATE);
    let staged = fs::read(&path)?;

    // Keep the original lock held. O_PATH refers to that same directory
    // but fails the real sync_all after the new state has been renamed.
    let bad = File::from(open(
        home.path(),
        OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
    )?);
    let lock = std::mem::replace(&mut Arc::get_mut(&mut j.disk.lock).unwrap().0, bad);
    j.disk.check()?;
    let err = j.finish_without_cleanup(&d).unwrap_err();
    Arc::get_mut(&mut j.disk.lock).unwrap().0 = lock;
    assert_eq!(
        err.raw_os_error(),
        Some(rustix::io::Errno::BADF.raw_os_error())
    );
    assert!(j.uncertain && j.check_root().is_err());
    assert!(j.needs_install(&writer));
    assert_eq!(j.head(&writer).as_ref(), Some(&d.parent));
    assert_ne!(fs::read(&path)?, staged);
    drop(j);

    // Either state may survive a crash. Only the staged one needs a retry.
    for retry in [false, true] {
        if retry {
            fs::write(&path, &staged)?;
            let mut j = reopen()?;
            assert!(j.delivery(&writer, true)?.as_ref() == Some(&d));
            j.finish_without_cleanup(&d)?;
        }
        let j = reopen()?;
        assert_eq!(j.progress(), progress + 1);
        assert_eq!(j.head(&writer).as_ref(), Some(&d.source));
        assert!(!j.needs_install(&writer));
        assert!(j.delivery(&writer, true)?.is_none());
        assert_eq!(j.ids().len(), 2);
    }
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn offered_save_cannot_publish_an_uncertain_receipt_or_displace_a_staged_install() -> io::Result<()>
{
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let source = tempfile::tempdir()?;
    let home = tempfile::tempdir()?;
    let open = || Journal::open(home.path(), vault.clone());
    let mut sender = Journal::open(source.path(), vault.clone())?;
    let put = |j: &mut Journal, key: &str| {
        let mut batch = Batch::default();
        batch.put(key.to_owned(), None, Some(vec![1])).unwrap();
        j.publish("edit", batch)
    };
    let base = put(&mut sender, "api/first")?;
    let mut local = open()?;
    local.receive(&sender.save(&base)?, &Objects::new())?;
    let initial = sender.inventory();
    local.confirm(&initial)?;
    let branch = "02".repeat(16);
    local.attach(&branch, Provenance::Editor, Some(&initial.tag))?;
    let before = local.progress();
    let next = put(&mut sender, "api/next")?;
    let save = sender.save(&next)?;
    let target = sender.inventory();

    // Swap the encrypted state after opening. The append reaches the data
    // file, but publishing the combined boundary must fail without a retry.
    let path = home.path().join(STATE);
    let durable = fs::read(&path)?;
    fs::write(&path, b"changed")?;
    let page = std::slice::from_ref(&save);
    assert!(local.receive_page(page, Some(&target)).is_err());
    assert!(local.check_root().is_err());
    assert_eq!(local.frontier(), [initial.tag.clone()]);
    assert!(!local.is_confirmed(&next));
    assert_eq!(local.progress(), before + 1);
    assert_eq!(fs::read(&path)?, b"changed");
    drop(local);

    // Reopening the last durable state ignores the uncommitted suffix.
    fs::write(&path, durable)?;
    let mut local = open()?;
    assert_eq!(local.progress(), before);
    assert!(local.ids().eq([&base]));
    local.receive_page(page, Some(&target))?;
    assert_eq!(local.progress(), before + 1);
    let delivery = local.delivery(&branch, false)?.unwrap();
    local.stage_delivery(&delivery)?;

    // A newer receipt does not complete or replace an earlier native handoff.
    let third = put(&mut sender, "api/third")?;
    let head = sender.inventory();
    local.receive_page(&[sender.save(&third)?], Some(&head))?;
    drop(local);
    let mut recovered = open()?;
    assert!(recovered.ids().eq([&base, &next, &third]));
    assert_eq!(recovered.frontier(), [head.tag]);
    assert!(recovered.delivery(&branch, true)?.as_ref() == Some(&delivery));
    recovered.finish_delivery(&delivery, || Ok(()))?;
    let remaining = recovered.delivery(&branch, false)?.unwrap();
    assert_eq!(remaining.source, sender.inventory().tag);
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn a_full_journal_retains_the_old_two_step_boundary() -> io::Result<()> {
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let source = tempfile::tempdir()?;
    let home = tempfile::tempdir()?;
    let mut sender = Journal::open(source.path(), vault.clone())?;
    let mut local = Journal::open(home.path(), vault.clone())?;
    let mut first = Batch::default();
    first.put("api/first".into(), None, Some(vec![1])).unwrap();
    let prior = sender.publish("edit", first)?;
    local.receive(&sender.save(&prior)?, &Objects::new())?;
    local.confirm(&sender.inventory())?;
    let mut second = Batch::default();
    second.put("api/next".into(), None, Some(vec![1])).unwrap();
    let next = sender.publish("edit", second)?;

    // Exercise the cutoff without allocating a 32 MiB journal in every test.
    local.disk.stamp.as_mut().unwrap().1 = FILE_LIMIT - (1 << 20);
    assert!(local.disk.room_for_receipt(&sender.inventory()));
    local.disk.stamp.as_mut().unwrap().1 += 1;
    let before = local.progress();
    local.receive_page(&[sender.save(&next)?], Some(&sender.inventory()))?;
    drop(local);
    let mut recovered = Journal::open(home.path(), vault)?;
    assert!(recovered.contains(&next) && !recovered.is_confirmed(&next));
    assert_eq!(recovered.progress(), before + 1);
    recovered.confirm(&sender.inventory())?;
    assert_eq!(recovered.progress(), before + 2);
    assert!(recovered.fully_confirmed());
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn invalid_combined_inventory_preserves_verified_saves_but_never_confirms_a_draft() -> io::Result<()>
{
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let source = tempfile::tempdir()?;
    let home = tempfile::tempdir()?;
    let mut sender = Journal::open(source.path(), vault.clone())?;
    let mut local = Journal::open(home.path(), vault.clone())?;
    let mut first = Batch::default();
    first.put("api/file".into(), None, Some(vec![1])).unwrap();
    let base = sender.publish("edit", first)?;
    local.receive(&sender.save(&base)?, &Objects::new())?;
    let prior = sender.inventory();
    local.confirm(&prior)?;
    let before = local.progress();

    // Same coverage, but a named draft does not identify Main's selection.
    let mut draft = Batch::default();
    let alias = "1".repeat(64);
    draft.import(&alias, [7; 32], [3; 32]).unwrap();
    draft.named_draft = Some("legacy".into());
    draft
        .put("api/file".into(), Some(vec![1]), Some(vec![2]))
        .unwrap();
    let id = sender.publish("import", draft)?;
    let head = sender.inventory();
    let mut bad = head.clone();
    bad.tag = id.clone();
    local.receive_page(&[sender.save(&id)?], Some(&bad))?;
    assert_eq!(local.progress(), before + 1);
    assert!(local.confirm(&bad).is_err());
    assert_eq!(local.frontier(), [prior.tag.clone()]);
    drop(local);

    let mut local = Journal::open(home.path(), vault)?;
    assert!(local.ids().eq([&base, &id]));
    assert_eq!(local.frontier(), [prior.tag]);
    assert!(!local.is_confirmed(&id));
    local.confirm(&head)?;
    assert_eq!(local.progress(), before + 2);
    assert!(local.fully_confirmed());
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn invalid_combined_tail_keeps_the_durable_verified_prefix() -> io::Result<()> {
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let source = tempfile::tempdir()?;
    let home = tempfile::tempdir()?;
    let mut sender = Journal::open(source.path(), vault.clone())?;
    let mut local = Journal::open(home.path(), vault.clone())?;
    let put = |j: &mut Journal, key: &str| {
        let mut batch = Batch::default();
        batch.put(key.into(), None, Some(vec![1])).unwrap();
        j.publish("edit", batch)
    };
    let base = put(&mut sender, "api/first")?;
    let prior = sender.inventory();
    local.receive(&sender.save(&base)?, &Objects::new())?;
    local.confirm(&prior)?;
    let before = local.progress();
    let next = put(&mut sender, "api/second")?;
    let third = put(&mut sender, "api/third")?;
    let head = sender.inventory();
    let mut bad = serde_json::to_value(sender.save(&third)?)?;
    bad["signature"] = serde_json::json!("0".repeat(128));
    let bad: Save = serde_json::from_value(bad)?;
    assert!(local
        .receive_page(&[sender.save(&next)?, bad], Some(&head))
        .is_err());
    assert_eq!(local.progress(), before + 1);
    drop(local);

    let mut local = Journal::open(home.path(), vault)?;
    assert!(local.ids().eq([&base, &next]));
    assert_eq!(local.frontier(), [prior.tag]);
    assert!(!local.is_confirmed(&next));
    local.receive_page(&[sender.save(&third)?], Some(&head))?;
    assert_eq!(local.progress(), before + 2);
    assert!(local.fully_confirmed());
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn bounded_combined_receipt_cannot_exceed_its_reserved_state_growth() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let mut local = Journal::open(dir.path(), vault)?;
    local.disk.stamp.as_mut().unwrap().1 = FILE_LIMIT - (1 << 20);
    let mut head = local.inventory();
    head.tag = "f".repeat(64);
    // Count even the maximum possible postcard u64 encoding (the actual
    // verified relay sequence bound is smaller).
    head.have = (0..4096)
        .map(|i| Have {
            writer: format!("{i:064x}"),
            ranges: vec![(u64::MAX, u64::MAX); 8],
        })
        .collect();
    assert!(local.disk.room_for_receipt(&head));
    let bytes = postcard::to_allocvec(&Selection {
        tag: head.tag.clone(),
        have: head.have.clone(),
    })
    .unwrap();
    assert!(bytes.len() + 128 < 1 << 20);

    head.have.last_mut().unwrap().ranges.push((1, 1));
    assert!(!local.disk.room_for_receipt(&head));
    head.have.last_mut().unwrap().ranges.pop();
    head.have[0].writer.push('a');
    assert!(!local.disk.room_for_receipt(&head));
    head.have[0].writer.pop();
    head.tag.push('a');
    assert!(!local.disk.room_for_receipt(&head));
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn receipt_projection_overlap_preserves_durable_bytes_and_refetch() -> io::Result<()> {
    const PAGE: &str = "00000000-0000-4000-8000-000000000001";
    let key = format!("{PAGE}/ink");
    let writer = "02".repeat(16);
    let raw = include_bytes!("../../../../fixtures/ferrari-poc-append-history.rm");
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let src = tempfile::tempdir()?;
    let mut sender = Journal::open(src.path(), vault.clone())?;
    let edit = |j: &mut Journal, bytes: &[u8]| -> io::Result<String> {
        let mut b = Batch::default();
        b.put(key.clone(), j.read("", &key)?, Some(bytes.to_vec()))
            .unwrap();
        j.publish("edit", b)
    };
    let first = edit(&mut sender, &raw[..2450])?;
    let base = sender.save(&first)?;
    let initial = sender.inventory();
    let next = edit(&mut sender, &raw[..3437])?;
    let save = sender.save(&next)?;
    let target = sender.inventory();
    assert!(save.objects.is_empty());
    let desired = sender.read("", &key)?;
    let mut control_hash = None;
    // Real fsyncs in each arm. Mode 1 is failed-spawn synchronous fallback;
    // mode 2 injects an advisory projection panic after successful spawn;
    // mode 4 corrupts state before the actual commit checks its digest.
    #[cfg(target_os = "linux")]
    let modes = [1, 0, 2, 4, 5, 6, 7];
    #[cfg(not(target_os = "linux"))]
    let modes = [1, 0, 2, 4, 7];
    for mode in modes {
        let home = tempfile::tempdir()?;
        let open = || Journal::open(home.path(), vault.clone());
        let mut local = open()?;
        local.receive(&base, &Objects::new())?;
        local.confirm(&initial)?;
        local.attach(&writer, Provenance::Editor, Some(&initial.tag))?;
        local.check_page("", PAGE)?;
        assert!(local.pending_keys().is_empty());
        let progress = local.progress();
        let path = home.path().join(STATE);
        let durable = fs::read(&path)?;
        if mode == 4 {
            fs::write(&path, b"changed")?;
        }
        if mode == 7 {
            local.checked_ink.borrow_mut().clear(); // no proof of existing page
        }
        // Actual post-rename sync_all failure: O_PATH names the same
        // directory but cannot fsync. The original locked FD stays alive.
        #[cfg(target_os = "linux")]
        let previous_lock = if mode == 5 || mode == 6 {
            use rustix::fs::{open, Mode, OFlags};
            let bad = File::from(open(
                home.path(),
                OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC,
                Mode::empty(),
            )?);
            let old = std::mem::replace(&mut Arc::get_mut(&mut local.disk.lock).unwrap().0, bad);
            local.disk.check()?;
            Some(old)
        } else { None };
        OVERLAP_TEST.with(|flag| flag.set(mode));
        let result = local.receive_page([&save], Some(&target));
        #[cfg(target_os = "linux")]
        if let Some(old) = previous_lock {
            Arc::get_mut(&mut local.disk.lock).unwrap().0 = old;
            assert_eq!(result.as_ref().unwrap_err().raw_os_error(),
                Some(rustix::io::Errno::BADF.raw_os_error()));
        }
        let entered = OVERLAP_TEST.with(|flag| flag.replace(0));
        assert_eq!(entered, if mode == 1 || mode == 7 { mode } else { 3 });
        if mode >= 2 && mode <= 6 {
            assert!(result.is_err());
            assert!(local.uncertain && local.check_root().is_err());
            assert_eq!(local.frontier(), [initial.tag.clone()]);
            assert!(!local.is_confirmed(&next));
            drop(local);
            if mode == 4 || mode == 6 {
                // Exercise the old-state recovery/refetch outcome separately.
                // Mode 6 has an actually failed directory sync after rename;
                // restoring the prior state models its alternative crash outcome.
                if mode == 4 {
                    assert_eq!(fs::read(&path)?, b"changed");
                } else {
                    assert_ne!(fs::read(&path)?, durable);
                }
                fs::write(&path, &durable)?;
                local = open()?;
                assert_eq!(local.progress(), progress);
                assert!(local.ids().eq([&first]));
                local.receive_page([&save], Some(&target))?;
            } else {
                // Mode 2: projection panic did not interrupt durable write.
                // Mode 5: new state survived a failed directory fsync.
                // Reopening reconstructs the actual authenticated boundary.
                local = open()?;
            }
        } else {
            result?;
        }
        assert_eq!(local.progress(), progress + 1);
        assert_eq!(local.frontier(), [target.tag.clone()]);
        assert!(local.fully_confirmed());
        OVERLAP_TEST.with(|flag| flag.set(9));
        local.receive_page([&save], Some(&target))?; // duplicate/no-op
        assert_eq!(OVERLAP_TEST.with(|flag| flag.replace(0)), 9);
        assert_eq!(local.progress(), progress + 1);
        assert!(local.ids().eq([&first, &next]));
        assert_eq!(local.read("", &key)?, desired);
        assert!(local.pending_keys().is_empty());
        assert!(local.delivery(&writer, true)?.is_none());
        let delivery = local.delivery(&writer, false)?.unwrap();
        assert_eq!(delivery.parent, initial.tag);
        assert_eq!(delivery.source, target.tag);
        let hash = local.log.state_hash().unwrap();
        if let Some(control) = &control_hash {
            assert_eq!(&hash, control);
        } else {
            control_hash = Some(hash.clone());
        }
        drop(local);
        let recovered = open()?;
        assert_eq!(recovered.log.state_hash().unwrap(), hash);
        assert!(recovered.delivery(&writer, false)?.as_ref() == Some(&delivery));
        assert_eq!(recovered.read("", &key)?, desired);
    }
    // A complete multi-save page must not spawn even if its first save
    // individually met all of the warm-page guards.
    let mut third = Batch::default();
    third.put("api/other".into(), None, Some(vec![1])).unwrap();
    let id = sender.publish("edit", third)?;
    let extra = sender.save(&id)?;
    let home = tempfile::tempdir()?;
    let mut local = Journal::open(home.path(), vault.clone())?;
    local.receive(&base, &Objects::new())?;
    local.confirm(&initial)?;
    local.attach(&writer, Provenance::Editor, Some(&initial.tag))?;
    local.check_page("", PAGE)?;
    assert!(local.pending_keys().is_empty());
    let progress = local.progress();
    OVERLAP_TEST.with(|flag| flag.set(9));
    local.receive_page([&save, &extra], Some(&sender.inventory()))?;
    assert_eq!(OVERLAP_TEST.with(|flag| flag.replace(0)), 9);
    assert_eq!(local.progress(), progress + 1);
    assert_eq!(local.log.state_hash().unwrap(), sender.log.state_hash().unwrap());
    Ok(())
}
