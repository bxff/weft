use super::*;
#[cfg(any(test, target_os = "linux"))]
use crate::timing::history::Operation;
use crate::timing::history::{Attempt, Stage};
use crate::{
    native_capture::{
        directory, exchange_entries, hash_payload, remove_at, rename_new, MAX_ASSET_BYTES,
    },
    store::{atomic_write_checked, installed_hash, sha256_hex, stage_with_page_temp, Store},
};
use sha2::{Digest, Sha256};
use weft_revisions::catalogue::{document_order, metadata_parent, valid_image, PageChanges};
use weft_revisions::{
    codec::Reader,
    ink::{framed, tablet_page_compatible},
    journal::{DeliveryFile, OriginalInk},
    log::{FileTarget, FileView},
    Delivery,
};

// Xochitl can take its document lock in response to documentFinished.
// Retry only the read-only proof after that handoff. Replaying the signal
// would make the editor take the same lock again on every attempt.
pub(super) async fn confirm_reload<T>(
    signalled: bool,
    mut verify: impl FnMut() -> io::Result<T>,
) -> io::Result<T> {
    let mut result = verify();
    if signalled {
        for ms in [16, 32, 64, 128, 256, 512] {
            if !matches!(&result, Err(e) if e.kind() == io::ErrorKind::WouldBlock) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
            result = verify();
        }
    }
    result
}

// Only the isolated test subprocess arms a stop. Exit without unwinding
// the worker or running the journal's cleanup.
#[cfg(test)]
pub(super) static INSTALL_EXIT: std::sync::OnceLock<String> = std::sync::OnceLock::new();

#[cfg(test)]
tokio::task_local! {
    pub(super) static EDIT_DURING_INSTALL: Box<dyn Fn(&str) + Send + Sync>;
}

#[cfg(test)]
fn exit_after(point: &str) {
    let _ = EDIT_DURING_INSTALL.try_with(|f| f(point));
    if INSTALL_EXIT.get().is_some_and(|at| at == point) {
        std::process::exit(86);
    }
}

pub(super) const READER_UPDATE: &str = "Incompatible native page reader";

// The D-Bus interface alone does not identify the native page reader.
// Only 3.26 has a verified lower ceiling. Keep the existing 3.29 gate
// for other releases until their format contracts have been checked.
fn reader_for_release(release: &str) -> Reader {
    let older = release
        .lines()
        .filter_map(|line| line.strip_prefix("IMG_VERSION="))
        .any(|v| {
            v.trim()
                .trim_matches(['"', '\''])
                .split('.')
                .take(2)
                .eq(["3", "26"])
        });
    if older {
        Reader::PaperPro326
    } else {
        Reader::PaperPro329
    }
}

static TARGET_READER: std::sync::LazyLock<Reader> = std::sync::LazyLock::new(|| {
    reader_for_release(&fs::read_to_string("/etc/os-release").unwrap_or_default())
});

#[test]
fn release_selects_the_native_reader_independently_of_the_bus_profile() {
    use Reader::*;
    assert_eq!(reader_for_release("IMG_VERSION=3.26"), PaperPro326);
    assert_eq!(
        reader_for_release("VERSION_ID=other\nIMG_VERSION=\"3.26.0\""),
        PaperPro326
    );
    // The distribution release and tablet image have different numbers.
    assert_eq!(
        reader_for_release("VERSION_ID=6.0.112\nIMG_VERSION=\"3.29.1.0\""),
        PaperPro329
    );
    assert_eq!(reader_for_release("IMG_VERSION=3.260"), PaperPro329);
    assert_eq!(reader_for_release("VERSION_ID=3.26"), PaperPro329);
    assert_eq!(reader_for_release(""), PaperPro329);
}

pub(super) enum Target<'a> {
    Asset(&'a str, &'a str),
    RetireAsset(&'a str, PathBuf),
    Ink(&'a str),
    Metadata(String),
    Catalogue,
    PageData,
    Source,
}

pub(super) fn checked_item<'a>(key: &'a str, bytes: &[u8]) -> io::Result<Target<'a>> {
    let (page, file) = key
        .split_once('/')
        .filter(|(p, _)| uuid(p))
        .ok_or_else(invalid)?;
    match file {
        // Capture handles ink separately. Both first restores and later
        // deliveries must check the destination reader before publication.
        "ink" => match tablet_page_compatible(bytes, *TARGET_READER) {
            Some(true) => Ok(Target::Ink(page)),
            Some(false) => Err(io::Error::new(io::ErrorKind::Unsupported, READER_UPDATE)),
            None => Err(invalid()),
        },
        _ if valid_image(file, bytes) => Ok(Target::Asset(page, file)),
        _ => Err(invalid()),
    }
}

#[test]
fn native_reader_requires_complete_framing_even_after_an_unsupported_header() {
    let key = "12345678-1234-4234-8234-123456789abc/ink";
    let mut page = weft_revisions::codec::HEADER.to_vec();
    assert!(matches!(checked_item(key, &page), Err(e) if e.kind() == invalid().kind()));
    // A migration record is readable in the prelude, but not again in the body.
    let migration = [0, 0, 0, 0, 0, 1, 1, 0];
    page.extend(migration);
    assert!(matches!(checked_item(key, &page), Ok(Target::Ink(_))));
    page.extend(migration);
    assert!(matches!(checked_item(key, &page), Err(e) if reader_update(&e)));
    page.push(0);
    assert!(matches!(checked_item(key, &page), Err(e) if e.kind() == invalid().kind()));
}

pub(super) fn native_file<'a>(
    store: &Store,
    doc: &str,
    key: &'a str,
    bytes: &[u8],
) -> io::Result<(Target<'a>, PathBuf)> {
    let item = checked_item(key, bytes)?;
    let path = match item {
        Target::Ink(page) => store.page_path(doc, page),
        _ => store.xochitl_dir.join(doc).join(key),
    };
    Ok((item, path))
}

struct Change<'a> {
    key: &'a str,
    target_file: Target<'a>,
    path: PathBuf,
    prior: Option<String>,
    target: FileTarget,
    // On restart a later tablet save can extend the bytes we installed.
    continued: Option<String>,
}

// Keep the publish inputs separate from the checks that outlive them.
// Most files are immutable views into the journal's current selection.
struct Prepared<'a> {
    changes: Vec<Change<'a>>,
    pages: PageChanges,
    files: BTreeMap<&'a str, DeliveryFile>,
}

// The first read still checks the full file against the journal. If its
// tail is byte-identical to the immutable replacement, only its prefix
// needs a digest on the second read. Keep no copy of the predecessor.
struct Predecessor {
    prefix: u64,
    digest: [u8; 32],
    tail: usize,
}

// The comparison and its exact immutable replacement travel together.
// Drop the view as soon as this one page has been checked for publication.
type CheckedFile = (Predecessor, FileView);

impl Predecessor {
    fn read(
        input: impl io::Read,
        length: u64,
        replacement: &[u8],
    ) -> io::Result<(String, Option<Self>)> {
        let mut prefix = 0;
        let mut state = Sha256::new();
        let (digest, size) =
            crate::native_capture::hash_blocks(input, MAX_PAGE_BYTES, |block, end, hasher| {
                let remaining = length.checked_sub(end).ok_or_else(invalid)?;
                let matched = replacement
                    .len()
                    .checked_sub(remaining as usize)
                    .and_then(|stop| {
                        stop.checked_sub(block.len())
                            .map(|start| &replacement[start..stop])
                    })
                    .is_some_and(|expected| crate::store::same_block(block, expected));
                if !matched {
                    prefix = end;
                    state = hasher.clone();
                }
                Ok(())
            })?;
        if size != length {
            return Err(invalid());
        }
        Ok((
            digest,
            (prefix < size).then(|| Self {
                prefix,
                digest: state.finalize().into(),
                tail: (size - prefix) as usize,
            }),
        ))
    }

    fn matches(&self, mut file: impl io::Read, replacement: &[u8]) -> io::Result<bool> {
        let offset = replacement
            .len()
            .checked_sub(self.tail)
            .ok_or_else(invalid)?;
        let mut hash = Sha256::new();
        let count = io::copy(&mut io::Read::take(&mut file, self.prefix), &mut hash)?;
        if count != self.prefix || <[u8; 32]>::from(hash.finalize()) != self.digest {
            return Ok(false);
        }
        crate::store::same_file_bytes(file, &replacement[offset..])
    }
}

#[test]
fn preflight_rechecks_all_predecessor_bytes_even_across_short_reads() -> io::Result<()> {
    use std::io::Read;
    struct Pieces<'a>(&'a [u8], usize);
    impl Read for Pieces<'_> {
        fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
            let n = b.len().min(self.1);
            self.0.read(&mut b[..n])
        }
    }

    let old: Vec<_> = (0..200_003).map(|n| (n % 239) as u8).collect();
    for mut new in [
        [&[7u8, 8][..], old.as_slice()].concat(),
        old[3..].to_vec(),
        old.clone(),
    ] {
        // Separate edits on opposite sides of a block boundary.
        new[1024] ^= 1;
        new[69_732] ^= 1;
        for chunk in [503, 65_536] {
            let (digest, proof) = Predecessor::read(Pieces(&old, chunk), old.len() as u64, &new)?;
            assert_eq!(digest, sha256_hex(&old));
            let proof = proof.expect("the exact tail remains shared");
            assert!(proof.prefix > 65_536);
            assert!(proof.tail > 65_536);
            assert!(proof.matches(Pieces(&old, 17), &new)?);
            let cut = proof.prefix as usize;
            for at in [0, 1024, 65_536, cut - 1, cut, cut + 32, old.len() - 1] {
                let mut pen = old.clone();
                pen[at] ^= 1;
                assert!(!proof.matches(Pieces(&pen, 709), &new)?);
            }
            assert!(!proof.matches(&old[..cut - 1], &new)?);
            assert!(!proof.matches(&old[..old.len() - 1], &new)?);
            assert!(!proof.matches(old.as_slice().chain(&[42][..]), &new)?);
        }
    }
    let mut changed_end = old.clone();
    *changed_end.last_mut().unwrap() ^= 1;
    let len = old.len() as u64;
    assert!(Predecessor::read(&old[..], len, &changed_end)?.1.is_none());
    assert!(Predecessor::read(&old[..], len - 1, &old).is_err());
    assert!(Predecessor::read(&old[..], len + 1, &old).is_err());
    let inserted = [&[15][..], old.as_slice()].concat();
    let proof = Predecessor::read(&old[..], len, &inserted)?.1.unwrap();
    assert_eq!(proof.prefix, 0);
    assert!(proof.matches(&old[..], &inserted)?);
    assert!(!proof.matches(&inserted[..], &inserted)?);
    Ok(())
}

fn group_pages(changes: &[Change<'_>]) -> io::Result<Files> {
    let mut pages = Files::new();
    for c in changes
        .iter()
        .filter(|c| matches!(c.target_file, Target::Ink(_)))
    {
        add(&mut pages, c.key.into(), c.path.clone())?;
    }
    Ok(pages)
}

impl Change<'_> {
    fn page(&self) -> Option<&str> {
        match self.target_file {
            Target::Ink(page) | Target::Asset(page, _) | Target::RetireAsset(page, _) => Some(page),
            Target::Metadata(_) | Target::Catalogue | Target::PageData | Target::Source => None,
        }
    }

    fn check_destination(&self, store: &Store, doc: &str) -> io::Result<()> {
        if let Target::Metadata(parent) = &self.target_file {
            if !store.can_apply_parent(doc, parent) {
                return Err(invalid());
            }
        }
        Ok(())
    }

    fn current(path: &Path, limit: u64) -> io::Result<Option<String>> {
        Self::open_current(path, limit)?
            .map(|file| hash_payload(&file, limit, true, None))
            .transpose()
    }

    fn open_current(path: &Path, limit: u64) -> io::Result<Option<File>> {
        let parent = path.parent().ok_or_else(invalid)?;
        match parent.symlink_metadata() {
            Ok(m) if m.is_dir() => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            _ => return Err(invalid()),
        }
        let file = match regular_file(&File::open(parent)?, path.file_name().unwrap(), limit) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        Ok(Some(file))
    }

    fn check_scene(&self, store: &Store, doc: &str) -> io::Result<()> {
        if let Target::RetireAsset(page, _) = self.target_file {
            if Self::current(&store.page_path(doc, page), MAX_PAGE_BYTES)?.as_deref()
                != Some(self.target.digest())
            {
                return Err(invalid());
            }
        }
        Ok(())
    }

    // The old bytes remain in history. Stage the file beside its original
    // name so a concurrent replacement cannot be unlinked by mistake.
    fn retire(
        &self,
        store: &Store,
        doc: &str,
        page: &str,
        staged: &Path,
        resume: bool,
    ) -> io::Result<()> {
        let dir = directory(&store.xochitl_dir.canonicalize()?.join(doc).join(page))?;
        let name = self.path.file_name().unwrap();
        let temp = staged.file_name().unwrap();
        let moved = !resume || restore::absent(staged)?;
        if moved {
            self.check_scene(store, doc)?;
            rename_new(&dir, name, temp)?;
        }
        let hash = regular_file(&dir, temp, MAX_ASSET_BYTES)
            .and_then(|f| hash_payload(&f, MAX_ASSET_BYTES, false, None));
        let verified = hash.as_ref().ok() == self.prior.as_ref();
        if !verified || self.check_scene(store, doc).is_err() {
            if moved || verified {
                let _ = rename_new(&dir, temp, name);
            }
            return Err(invalid());
        }
        remove_at(&dir, temp, 0)?;
        dir.sync_all()
    }

    fn source_slot(&self, tip: &str) -> String {
        format!(".weft-{tip}-{}", self.key)
    }

    fn install_source(
        &self,
        book: &Notebook,
        tip: &str,
        resume: bool,
        verify: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        let root = self.path.parent().ok_or_else(invalid)?;
        let slot = self.source_slot(tip);
        let partial = format!("{slot}.part");
        if resume {
            restore::clear_partial(root, &partial)?;
        }
        let ready = root.join(&slot);
        if restore::absent(&ready)? {
            let staged =
                restore::stage(&book.journal.lock().unwrap(), tip, self.key, root, &partial)?;
            staged.persist_noclobber(&ready).map_err(|e| e.error)?;
            sync_directory(root)?;
        }
        if Self::current(&ready, MAX_SOURCE_BYTES)?.as_deref() != Some(self.target.digest()) {
            return Err(invalid());
        }
        let dir = File::open(root)?;
        let name = self.path.file_name().ok_or_else(invalid)?;
        verify()?;
        if self.prior.is_none() {
            rename_new(&dir, slot.as_ref(), name)?;
        } else {
            // Keep the displaced file until its bytes match the captured
            // predecessor. A late edit must survive even if it won the rename.
            exchange_entries(&dir, slot.as_ref(), name)?;
        }
        dir.sync_all()
    }

    fn verify_source(&self, tip: &str) -> io::Result<Option<PathBuf>> {
        let root = self.path.parent().ok_or_else(invalid)?;
        let slot = self.source_slot(tip);
        if let Some(displaced) = Self::current(&root.join(&slot), MAX_SOURCE_BYTES)? {
            if Some(displaced) != self.prior {
                return Err(invalid());
            }
            return Ok(Some(root.join(slot)));
        }
        Ok(None)
    }

    fn installed(&self) -> io::Result<bool> {
        self.check_current(false).map(|(installed, _)| installed)
    }

    fn check_current(&self, fresh: bool) -> io::Result<(bool, Option<CheckedFile>)> {
        #[cfg(test)]
        exit_after("check-target");
        let limit = if matches!(self.target_file, Target::Source) {
            MAX_SOURCE_BYTES
        } else {
            MAX_PAGE_BYTES
        };
        let replacement =
            fresh && self.prior.is_some() && matches!(self.target_file, Target::Ink(_));
        let (value, proof) =
            if let Some(view) = replacement.then(|| self.target.resident()).flatten() {
                let file = Self::open_current(&self.path, limit)?.ok_or_else(invalid)?;
                let length = file.metadata()?.len();
                let (value, proof) = Predecessor::read(&file, length, view.bytes())?;
                (Some(value), proof.map(|p| (p, view)))
            } else {
                (Self::current(&self.path, limit)?, None)
            };
        let expected = if let Target::RetireAsset(_, staged) = &self.target_file {
            if !restore::absent(staged)? {
                return if value.is_none() {
                    Ok((false, None))
                } else {
                    Err(invalid())
                };
            }
            None
        } else {
            Some(self.target.digest())
        };
        if value.as_deref() == expected {
            Ok((true, None))
        } else if self.continued.is_none() && value == self.prior {
            Ok((false, proof))
        } else {
            Err(invalid())
        }
    }

    fn ready_for_publish(&self, proof: Option<CheckedFile>) -> io::Result<bool> {
        let Some((proof, view)) = proof else {
            return self.installed();
        };
        #[cfg(test)]
        exit_after("check-target");
        let file = Self::open_current(&self.path, MAX_PAGE_BYTES)?.ok_or_else(invalid)?;
        let stamp = FileStamp::from_metadata(&file.metadata()?);
        #[cfg(test)]
        exit_after("compare-tail");
        if proof.matches(&file, view.bytes())? {
            crate::store::verify_installed_page_path(&self.path, &stamp)?;
            return Ok(false);
        }
        // A third version can never authorize replacement. Only an
        // independently installed exact target may be kept and synced.
        #[cfg(test)]
        exit_after("recheck-target");
        self.target_on_disk()?.then_some(true).ok_or_else(invalid)
    }

    // After giving the editor its turn we can accept only the target.
    // Reopen by name even when we still have the bytes written earlier.
    fn confirm_target(&self) -> io::Result<bool> {
        if !matches!(self.target_file, Target::Ink(_)) {
            return self.installed();
        }
        #[cfg(test)]
        exit_after("check-target");
        self.target_on_disk()
    }

    fn target_on_disk(&self) -> io::Result<bool> {
        let file = Self::open_current(&self.path, MAX_PAGE_BYTES)?.ok_or_else(invalid)?;
        let meta = file.metadata()?;
        if meta.len() > MAX_PAGE_BYTES || installed_hash(&file, meta.len(), &self.target)?.is_none()
        {
            return Ok(false);
        }
        #[cfg(test)]
        exit_after("read-target");
        crate::store::verify_installed_page_path(&self.path, &FileStamp::from_metadata(&meta))?;
        Ok(true)
    }
}

fn references_photo(log: &Journal, pin: &str, key: &str) -> io::Result<bool> {
    let (page, name) = key.split_once('/').ok_or_else(invalid)?;
    let scene = log.read(pin, &format!("{page}/ink"))?.ok_or_else(invalid)?;
    if !framed(&scene) {
        return Err(invalid());
    }
    Ok(weft_revisions::ink::images(&scene)
        .ok_or_else(invalid)?
        .iter()
        .any(|n| n == name))
}

// Track the step separately so retry and recovery still see the original error.
#[derive(Debug, Default)]
pub(super) enum UpdatePhase {
    #[default]
    Check,
    Resume,
    Archive,
    Capture,
    Install,
}

impl Notebook {
    // An interrupted install can meet genuinely different bytes after a pen
    // save. Preserve the whole observed package privately before retrying.
    // It is neither an acknowledgement nor a new edit based on a guessed
    // predecessor. Reopening keeps both the original receipt and the copy.
    fn retain_divergence(&self, local: Local<'_>, parent: &str, source: &str) -> io::Result<()> {
        let _timing = crate::timing::CAPTURE.start();
        local.verify_document(&self.document)?;
        let doc = &self.document;
        let files = inventory(&local.state.store, doc)?;
        let log = self.journal.lock().unwrap();
        self.archive_unresolved(local, &log, &files, (parent, source), || {
            if inventory(&local.state.store, doc)? != files {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            Ok(())
        })
    }

    // Resume the sealed receipt before scanning. Otherwise a restart between
    // rename and acknowledgement could turn our own install into a pen edit.
    #[cfg(any(test, target_os = "linux"))]
    pub(super) async fn update(&mut self, local: Local<'_>) -> io::Result<bool> {
        self.update_observed(local, None).await
    }

    #[cfg(any(test, target_os = "linux"))]
    pub(super) async fn update_observed(
        &mut self,
        local: Local<'_>,
        observed: Option<&Files>,
    ) -> io::Result<bool> {
        let mut timing = Attempt::new(Operation::StockUpdate, Stage::Check);
        let result = self
            .update_with_phase(local, observed, &mut UpdatePhase::default(), &mut timing)
            .await;
        timing.finish(&result);
        result
    }

    pub(super) async fn update_with_phase(
        &mut self,
        local: Local<'_>,
        mut observed: Option<&Files>,
        phase: &mut UpdatePhase,
        timing: &mut Attempt,
    ) -> io::Result<bool> {
        timing.enter(Stage::Check);
        *phase = UpdatePhase::Check;
        let mut installed = false;
        local.verify_document(&self.document)?;
        // The provisional editor may only *record* a local save while
        // upgrading. In particular it may not resume an old installation.
        if let Some(branch) = local
            .writer
            .filter(|_| local.deliver || local.stock.is_some())
        {
            *phase = UpdatePhase::Resume;
            // A disagreement or unverified replacement key can block
            // projections without blocking a new observation.
            // Journal capture independently refuses an interrupted install.
            let pending = {
                let log = self.journal.lock().unwrap();
                if log.install_blocked() {
                    None
                } else {
                    log.delivery(branch, true)?
                }
            };
            if let Some(delivery) = pending {
                timing.enter(Stage::Resume);
                let (parent, source) = (delivery.parent.clone(), delivery.source.clone());
                match self.install(local, delivery, true, timing).await {
                    Ok(updated) => installed |= updated,
                    Err(error) => {
                        if matches!(
                            error.kind(),
                            io::ErrorKind::Other | io::ErrorKind::InvalidData
                        ) {
                            timing.enter(Stage::Archive);
                            tokio::task::block_in_place(|| {
                                self.retain_divergence(local, &parent, &source)
                            })
                            .inspect_err(|_| *phase = UpdatePhase::Archive)?;
                        }
                        return Err(error);
                    }
                }
                observed = None;
                local.wake.notify_one();
            }
        }
        *phase = UpdatePhase::Capture;
        if observed == Some(&self.stamps) {
            // Same early return as capture_observed. Do not copy a whole
            // file map or queue a second scan just to compare stamps.
            local.verify_document(&self.document)?;
        } else {
            timing.enter(Stage::Queue);
            let _slot = relay::SCANS.acquire().await.unwrap();
            timing.enter(Stage::Capture);
            if tokio::task::block_in_place(|| {
                self.capture_observed(local, None, observed.cloned())
            })? {
                local.wake.notify_one();
            }
        }
        *phase = UpdatePhase::Install;
        timing.enter(Stage::Select);
        Ok(self.deliver_timed(local, None, timing).await? || installed)
    }

    #[cfg(any(test, target_os = "linux"))]
    pub(super) async fn deliver(
        &mut self,
        local: Local<'_>,
        expected: Option<&str>,
    ) -> io::Result<bool> {
        let mut timing = Attempt::new(Operation::StockUpdate, Stage::Select);
        let result = self.deliver_timed(local, expected, &mut timing).await;
        timing.finish(&result);
        result
    }

    async fn deliver_timed(
        &mut self,
        local: Local<'_>,
        expected: Option<&str>,
        timing: &mut Attempt,
    ) -> io::Result<bool> {
        if let Some(branch) = local.writer.filter(|_| local.deliver) {
            let next = {
                let log = self.journal.lock().unwrap();
                if log.install_blocked() {
                    return Ok(false);
                }
                // Avoid reconstructing a confirmed projection during a
                // burst of pen saves. The local capture above is durable.
                if log.fully_confirmed() && log.needs_install(branch) {
                    local.state.store.check_quiet(&self.document)?;
                }
                let next = log.delivery(branch, false)?;
                if local.stock.is_some()
                    && (next.as_ref().is_some_and(|d| {
                        !log.is_confirmed(&d.source) || expected.is_some_and(|id| id != d.source)
                    }) || next.is_none()
                        && log.needs_install(branch)
                        && !log.fully_confirmed()
                        && !log.unpublished(branch))
                {
                    // No install has started. Preserve the observed files locally
                    // while this particular delivery waits for the relay.
                    return Err(io::ErrorKind::WouldBlock.into());
                }
                next
            };
            if let Some(delivery) = next {
                let installed = self.install(local, delivery, false, timing).await?;
                local.wake.notify_one();
                return Ok(installed);
            }
        }
        Ok(false)
    }

    async fn install(
        &mut self,
        local: Local<'_>,
        delivery: Delivery,
        resume: bool,
        timing: &mut Attempt,
    ) -> io::Result<bool> {
        let state = local.state;
        let store = &state.store;
        let doc = &self.document;
        store.check_quiet(doc)?;
        #[cfg(target_os = "linux")]
        store.check_editor_lock(doc)?;
        timing.enter(Stage::Replay);
        let replay = crate::timing::REPLAY.start();
        let Prepared {
            mut changes,
            pages,
            mut files,
        } = tokio::task::block_in_place(|| self.prepare(store, &delivery, resume))?;
        local.verify_document(&self.document)?;
        if delivery.committed {
            timing.enter(Stage::Receipt);
            return self
                .finish(local, &delivery, &changes, Vec::new())
                .map(|_| !changes.is_empty());
        }
        if !resume {
            for change in &changes {
                if let Target::Metadata(parent) = &change.target_file {
                    restore::check_destination(store, doc, parent)?;
                }
            }
        }
        let (cancel, originals) = if resume {
            self.resume_edits(&delivery, &mut changes, local.stock.is_some())?
        } else {
            (false, Vec::new())
        };
        drop(replay);
        timing.enter(Stage::Validate);
        let install = crate::timing::INSTALL.start();
        let check = |changes: &[Change<'_>], ack_only| {
            if self.kind.is_some() && store.hidden(doc)? {
                return Err(invalid());
            }
            self.check(store, changes, &delivery, &pages, ack_only)
        };
        if changes.is_empty() {
            timing.enter(Stage::Receipt);
            if !resume && inventory(store, doc)? != self.stamps {
                return Err(io::Error::other("Notebook changed before acknowledgement"));
            }
            let mut log = self.journal.lock().unwrap();
            local.verify_document(&self.document)?;
            if !resume {
                log.stage_delivery(&delivery)?;
            }
            local.verify_document(&self.document)?;
            if delivery.committed {
                log.finish_delivery(&delivery, || Ok(()))?;
            } else {
                log.finish_without_cleanup(&delivery)?;
            }
            return Ok(false);
        }
        let affected = changes
            .iter()
            .filter_map(Change::page)
            .chain(pages.retired.iter().map(String::as_str))
            .collect::<BTreeSet<_>>();
        let mut photos = Vec::new();
        if !resume && local.stock.is_some() {
            // An earlier capture can include files stock is still fetching.
            // Require the original backing files and affected sheets before
            // staging, without waiting on unrelated or retired sheets.
            let log = self.journal.lock().unwrap();
            for key in log.keys(&delivery.parent).into_iter().filter(|&key| {
                key != "document"
                    && !private_file(key)
                    && !opaque::opaque(key)
                    && !self.stamps.contains_key(key)
                    && key
                        .split_once('/')
                        .is_none_or(|(page, _)| affected.contains(page))
            }) {
                if !unreferenced_photo(&log, &delivery.parent, key, &self.stamps)? {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
                // Changed assets already have their own delivery.
                if !changes.iter().any(|change| change.key == key)
                    && references_photo(&log, &delivery.source, key)?
                {
                    photos.push(key.to_owned());
                }
            }
        }
        let handoff = local.stock.is_some() && !resume;
        let mut outputs = Files::new();
        // Undo and image alias materialization can write files outside the
        // delivery delta. Include the exact files we verified in the handoff.
        let mut record_image = |key: String, path: PathBuf, bytes: &[u8]| -> io::Result<()> {
            add(&mut outputs, key.clone(), path)?;
            let (path, stamp) = &outputs[&key];
            if read_stamped(path, stamp)? != bytes {
                return Err(invalid());
            }
            Ok(())
        };
        timing.enter(Stage::PageLock);
        let mut guards = Vec::new();
        for page in affected {
            guards.push(store.page_lock(doc, page).await.lock_owned().await);
        }
        timing.enter(Stage::Validate);
        let recoverable = resume
            && !cancel
            && originals.is_empty()
            && changes.iter().all(|part| {
                part.continued.is_none()
                    && matches!(part.target_file, Target::Ink(_) | Target::Metadata(_))
            });
        // Bound open descriptors even during a large catch-up. Late events
        // from earlier page folders take the normal writer quiet period.
        let mut new_document = None;
        let mut new_page_folder = None;
        let (catalogue, complete, completed_pages) = tokio::task::block_in_place(|| {
            #[cfg(target_os = "linux")]
            let locks = store.lock_editor_page(doc)?;
            store.check_quiet(doc)?;
            let verify_session = || {
                local.verify_document(&self.document)?;
                #[cfg(target_os = "linux")]
                if let Some(lock) = &locks {
                    lock.verify()?;
                }
                Ok::<_, io::Error>(())
            };
            // A verified cancellation pins the editor's exact newer file.
            // Never enter the remote write path if that file changed again.
            // Pin all the candidate pages before checking their bytes. A
            // partial install can legitimately have missing files, so only
            // require these stamps if the whole group was already installed.
            let pending = recoverable.then(|| group_pages(&changes));
            let complete = resume && changes.iter().all(|c| matches!(c.installed(), Ok(true)));
            if cancel && !complete {
                return Err(invalid());
            }
            // A page turn may follow an install or an independent pen save.
            // The next capture records it after the read-only receipt check.
            let ack_only = complete && (!cancel || delivery.keys == [changes[0].key]);
            let mut catalogue = check(&changes, ack_only)?;
            if complete {
                verify_session()?;
                for c in &changes {
                    sync_directory(c.path.parent().ok_or_else(invalid)?)?;
                }
                return Ok::<_, io::Error>((catalogue, ack_only, pending.transpose()?));
            }
            // Two filenames can share an image. Give the link its own bytes
            // before replacing or removing either name, even across a restart.
            let images: BTreeSet<_> = changes
                .iter()
                .filter(|c| matches!(c.target_file, Target::Asset(..) | Target::RetireAsset(..)))
                .map(|c| &c.path)
                .collect();
            let mut links = BTreeMap::new();
            if !images.is_empty() {
                let root = &store.xochitl_dir;
                for (key, (path, stamp)) in inventory(&local.state.store, doc)? {
                    if !key
                        .split_once('/')
                        .is_some_and(|(_, name)| valid_asset_filename(name))
                    {
                        continue;
                    }
                    let link = root.join(doc).join(&key);
                    if link == path || !(images.contains(&link) || images.contains(&path)) {
                        continue;
                    }
                    let bytes = read_stamped(&path, &stamp)?;
                    if !self
                        .journal
                        .lock()
                        .unwrap()
                        .verify_entry(&delivery.parent, &key, &bytes)?
                    {
                        return Err(invalid());
                    }
                    links.insert(link, (key, path, stamp));
                }
            }
            // A fresh blank notebook can have a catalogue but no page directory.
            if changes
                .iter()
                .any(|c| matches!(c.target_file, Target::Ink(_)) && c.prior.is_none())
            {
                let folder = store.xochitl_dir.join(doc);
                if restore::absent(&folder)? {
                    verify_session()?;
                    new_document = store.publish_directory(&folder)?;
                }
                sync_directory(&store.xochitl_dir)?;
            }
            // The existing page can be checked while the *private* replacement
            // is written. Nothing may publish or record an intent until all
            // predecessors and the editor session have been verified.
            // A group still has one recovery record. While checking it we
            // can write one private page, even when a new image or another
            // page must publish first. Keep one worker and one open temp.
            let temporary = if resume || !photos.is_empty() || !links.is_empty() {
                None
            } else {
                changes
                    .iter()
                    .filter(|c| c.prior.is_some() && matches!(c.target_file, Target::Ink(_)))
                    .filter_map(|c| files.get(c.key).map(|p| (c, p.bytes())))
                    .max_by_key(|(_, bytes)| bytes.len())
            };
            let mut predecessors = BTreeMap::new();
            let stage = || {
                for change in &changes {
                    if !resume && matches!(change.target_file, Target::Source) {
                        let slot = change.source_slot(&delivery.source);
                        if !restore::absent(&store.xochitl_dir.join(&slot))?
                            || !restore::absent(&store.xochitl_dir.join(format!("{slot}.part")))?
                        {
                            return Err(invalid());
                        }
                    }
                    if let Target::RetireAsset(_, staged) = &change.target_file {
                        // Once the image moved, the new scene was already on
                        // disk. Even a return to the original bytes is a later edit.
                        if resume && restore::absent(&change.path)? {
                            change.check_scene(store, doc)?;
                        }
                        if !resume && !restore::absent(staged)? {
                            return Err(invalid());
                        }
                    }
                    if !links.contains_key(&change.path) {
                        let (installed, prior) = change.check_current(!resume)?;
                        if installed && !resume {
                            return Err(invalid());
                        }
                        if let Some(proof) = prior {
                            predecessors.insert(change.key, proof);
                        }
                    }
                }
                verify_session()?;
                if resume {
                    return Ok(());
                }
                // Undo can reuse an image without changing its bytes, so it
                // need not appear in the delta. Complete the verified parent
                // before staging. A restart then sees a normal full copy.
                if !photos.is_empty() {
                    let mut expected = inventory(store, doc)?;
                    if expected != self.stamps {
                        return Err(invalid());
                    }
                    let root = store.xochitl_dir.join(doc);
                    for key in photos {
                        let log = self.journal.lock().unwrap();
                        let bytes = log.read(&delivery.parent, &key)?.ok_or_else(invalid)?;
                        if !log.verify_entry(&delivery.source, &key, &bytes)? {
                            return Err(invalid());
                        }
                        let path = root.join(&key);
                        let dir = path.parent().ok_or_else(invalid)?;
                        if restore::absent(dir)? {
                            new_page_folder = store.publish_directory(dir)?;
                            sync_directory(&root)?;
                        }
                        store.publish_file(&path, &bytes, true, || {
                            verify_session()?;
                            if inventory(store, doc)? != expected {
                                return Err(invalid());
                            }
                            Ok(())
                        })?;
                        add(&mut expected, key.clone(), path.clone())?;
                        record_image(key, path, &bytes)?;
                    }
                    verify_session()?;
                }
                timing.enter(Stage::StageFiles);
                self.journal.lock().unwrap().stage_delivery(&delivery)
            };
            let mut prepared_page = if let Some((change, bytes)) = temporary {
                verify_session()?;
                #[cfg(test)]
                if INSTALL_EXIT.get().is_some_and(|at| at == "private-temp") {
                    crate::store::EXIT_AFTER_PRIVATE_TEMP.with(|v| v.set(true));
                }
                stage_with_page_temp(&change.path, bytes, stage)?.map(|file| (change.key, file))
            } else {
                stage()?;
                None
            };
            #[cfg(test)]
            if !resume {
                exit_after("stage");
            }
            timing.enter(Stage::Publish);
            for (link, (key, path, stamp)) in links {
                let bytes = read_stamped(&path, &stamp)?;
                atomic_write_checked(&link, &bytes, || {
                    verify_session()?;
                    let (target, meta) = linked_image(&store.xochitl_dir, &link)?;
                    if target != path || FileStamp::from_metadata(&meta) != Some(stamp) {
                        return Err(invalid());
                    }
                    Ok(())
                })?;
                if handoff && !images.contains(&link) {
                    record_image(key, link, &bytes)?;
                }
            }
            // Replay a partially installed group in dependency order.
            for c in &changes {
                let prepared = files.remove(c.key);
                // Fresh ink already passed the predecessor check. Decide
                // once more after the temporary file is durable.
                let fresh_ink = !resume && matches!(c.target_file, Target::Ink(_));
                if !fresh_ink && c.installed()? {
                    if resume {
                        sync_directory(c.path.parent().ok_or_else(invalid)?)?;
                    }
                    continue;
                }
                let mut keep_target = false;
                let mut verify = || {
                    if matches!(c.target_file, Target::Catalogue) {
                        if check(&changes, false)? != catalogue {
                            return Err(invalid());
                        }
                        for part in &changes {
                            part.check_scene(store, doc)?;
                            if !matches!(part.target_file, Target::Catalogue)
                                && !part.installed()?
                            {
                                return Err(invalid());
                            }
                        }
                    }
                    verify_session()?;
                    c.check_destination(store, doc)?;
                    if document_files(&store.xochitl_dir, doc)? != catalogue {
                        return Err(invalid());
                    }
                    if c.ready_for_publish(predecessors.remove(c.key))? {
                        // An independent writer installed the exact target.
                        // Verify that file is durable before preserving it;
                        // a failed sync must leave the delivery pending.
                        if fresh_ink {
                            let dir = c.path.parent().ok_or_else(invalid)?;
                            let parent = directory(dir)?;
                            let file = regular_file(
                                &parent,
                                c.path.file_name().ok_or_else(invalid)?,
                                MAX_PAGE_BYTES,
                            )?;
                            file.sync_all()?;
                            sync_directory(dir)?;
                            keep_target = true;
                        }
                        return Err(invalid());
                    }
                    Ok(())
                };
                if let Target::RetireAsset(page, staged) = &c.target_file {
                    verify()?;
                    c.retire(store, doc, page, staged, resume)?;
                    continue;
                }
                if matches!(c.target_file, Target::Source) {
                    c.install_source(self, &delivery.source, resume, verify)?;
                    add(&mut catalogue, c.key.into(), c.path.clone())?;
                    if !c.installed()? {
                        return Err(invalid());
                    }
                    continue;
                }
                let bytes = match &prepared {
                    Some(p) => std::borrow::Cow::Borrowed(p.bytes()),
                    None => std::borrow::Cow::Owned(
                        self.journal
                            .lock()
                            .unwrap()
                            .read(&delivery.source, c.key)?
                            .ok_or_else(invalid)?,
                    ),
                };
                if let Target::Asset(page, file) = c.target_file {
                    if let Some(folder) =
                        store.write_asset_if(doc, page, file, &bytes, c.prior.is_none(), verify)?
                    {
                        new_page_folder = Some(folder);
                    }
                } else {
                    // A title or catalogue rename wakes the same watcher as ink.
                    // Only the exact installed file can bypass the editor quiet gate.
                    // Preserve the pre-stage rejection of a non-directory
                    // even when the first file hash now happens later.
                    if fresh_ink {
                        let dir = c.path.parent().ok_or_else(invalid)?;
                        if !dir.symlink_metadata()?.is_dir() {
                            return Err(invalid());
                        }
                    }
                    let result = if let Some((_, prepared)) =
                        prepared_page.take_if(|(key, _)| *key == c.key)
                    {
                        store.publish_prepared_page(&c.path, prepared, verify)
                    } else {
                        store.publish_file(&c.path, &bytes, c.prior.is_none(), verify)
                    };
                    if keep_target {
                        continue;
                    }
                    result?;
                }
                if matches!(
                    c.target_file,
                    Target::Catalogue | Target::Metadata(_) | Target::PageData
                ) {
                    add(&mut catalogue, c.key.into(), c.path.clone())?;
                }
                #[cfg(test)]
                exit_after(c.key);
            }
            Ok((catalogue, false, None))
        })?;
        drop(guards);
        drop(files);
        timing.enter(Stage::Certify);
        // A proof can outlive the editor's quiet window. The checked
        // rename and reload must still refer to the same *whole* install.
        let verify_group = || {
            if let Some(pages) = &completed_pages {
                local.verify_document(doc)?;
                if group_pages(&changes)? != *pages
                    || document_files(&store.xochitl_dir, doc)? != catalogue
                {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
            }
            Ok(())
        };
        let mut paths = Vec::new();
        let mut certified = Vec::new();
        for c in &changes {
            match c.target_file {
                Target::Ink(page) => {
                    // A crash can leave the index on either side of the
                    // rename. Compare every verified predecessor under one
                    // tree lock, without retrying a failed lock or file check.
                    let prior = match originals.iter().find(|p| p.key() == c.key) {
                        Some(proof) => proof.index_hashes(),
                        None => c.prior.iter().chain(&c.continued).cloned().collect(),
                    };
                    #[cfg(test)]
                    exit_after("before-index");
                    let stamp = store
                        .certify_page_for_refresh(
                            doc,
                            page,
                            &prior,
                            &c.target,
                            |digest, size| {
                                // This exception certifies only a completed install.
                                // Never authorize a page write, cancellation or
                                // acknowledgement of a later pen from index data.
                                completed_pages.is_some()
                                    && tokio::task::block_in_place(|| {
                                        #[cfg(test)]
                                        exit_after("older-index-proof");
                                        self.journal.lock().unwrap().matches_earlier_index(
                                            &delivery, doc, c.key, digest, size,
                                        )
                                    })
                            },
                            verify_group,
                        )
                        .await?;
                    if state.dbus.is_some() {
                        certified.push((&c.path, stamp));
                    }
                    #[cfg(test)]
                    exit_after("after-index");
                }
                Target::Asset(page, _) => store.certify_initial_asset(doc, page, &c.path)?,
                Target::RetireAsset(..)
                | Target::Metadata(_)
                | Target::Catalogue
                | Target::PageData
                | Target::Source => (),
            }
            if c.continued.is_some() {
                continue;
            }
            paths.push(
                c.path
                    .strip_prefix(&store.xochitl_dir)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        #[cfg(test)]
        exit_after("before-reload");
        verify_group()?;
        if document_files(&store.xochitl_dir, doc)? != catalogue {
            return Err(invalid());
        }
        drop(install);
        if let Some(bus) = state.dbus.as_ref().filter(|_| !paths.is_empty()) {
            // A pen save after the guarded rename must also prevent a
            // reload. Retain the receipt and re-check every file on resume.
            store.check_quiet(doc)?;
            verify_group()?;
            // A completed native pen rename can precede its watcher event.
            // Check the exact files certified above before asking for reload.
            // The receipt still requires the full post-signal byte checks.
            for (path, stamp) in &certified {
                crate::store::verify_installed_page_path(path, stamp)?;
            }
            timing.enter(Stage::Notify);
            if !crate::dbus::trigger_reload(bus, doc, &paths).await {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "Editor reload pending",
                ));
            }
            #[cfg(test)]
            exit_after("reload");
        }
        timing.enter(Stage::Confirm);
        drop((new_document, new_page_folder));
        let signalled = state.dbus.is_some() && !paths.is_empty();
        // The installed page is already durable. Let the reader take
        // the notebook lock before we reacquire it to prove the receipt.
        #[cfg(target_os = "linux")]
        if signalled {
            store.yield_to_editor().await;
        }
        let _lock = confirm_reload(signalled, || {
            local.verify_document(doc)?;
            #[cfg(target_os = "linux")]
            let lock = store.lock_editor_page(doc)?;
            #[cfg(not(target_os = "linux"))]
            let lock = ();
            if check(&changes, complete)? != catalogue {
                return Err(invalid());
            }
            local.verify_document(doc)?;
            Ok(lock)
        })
        .await?;
        // The stopped library needs an exact inventory for handoff. Take
        // each output stamp before checking its bytes. A resumed delivery
        // goes through capture again before the library can be released.
        for c in &changes {
            if handoff && !matches!(c.target_file, Target::RetireAsset(..)) {
                add(&mut outputs, c.key.into(), c.path.clone())?;
            }
            c.check_scene(store, doc)?;
            if !c.confirm_target()? {
                return Err(invalid());
            }
        }
        timing.enter(Stage::Receipt);
        if cancel {
            let [c] = changes.as_slice() else {
                return Err(invalid());
            };
            let stamp =
                FileStamp::from_metadata(&c.path.symlink_metadata()?).ok_or_else(invalid)?;
            let bytes = read_stamped(&c.path, &stamp)?;
            if sha256_hex(&bytes) != c.target.digest() {
                return Err(invalid());
            }
            let mut log = self.journal.lock().unwrap();
            local.verify_document(&self.document)?;
            log.cancel_continued_ink(&delivery, c.key, &bytes)?;
            return Ok(false);
        }
        self.finish(local, &delivery, &changes, originals)?;
        if signalled {
            crate::timing::reload_receipt();
        }
        if handoff {
            for change in &changes {
                if matches!(change.target_file, Target::RetireAsset(..)) {
                    self.stamps.remove(change.key);
                }
            }
            self.stamps.extend(outputs);
        }
        Ok(!paths.is_empty())
    }

    // A pen save can land after any file in a delivery. Prove each continuation
    // separately and pin its hash for the ordinary group checks. Never install
    // over a later save. The next capture records it against the sealed receipt.
    fn resume_edits(
        &self,
        delivery: &Delivery,
        changes: &mut [Change],
        stock: bool,
    ) -> io::Result<(bool, Vec<OriginalInk>)> {
        let mut originals = Vec::new();
        let single = changes.len() == 1;
        let mut cancel = false;
        let mut ink = BTreeMap::new();
        for c in &mut *changes {
            if !matches!(
                c.target_file,
                Target::Ink(_) | Target::Metadata(_) | Target::Catalogue
            ) || c.installed().is_ok()
            {
                continue;
            }
            let stamp =
                FileStamp::from_metadata(&c.path.symlink_metadata()?).ok_or_else(invalid)?;
            let bytes = read_stamped(&c.path, &stamp)?;
            let hash = sha256_hex(&bytes);
            if Some(&hash) == c.prior.as_ref() || hash == c.target.digest() {
                return Err(invalid());
            }
            let log = self.journal.lock().unwrap();
            if stock {
                // A stopped stock worker cannot create an intervening pen
                // edit. Only acknowledge the exact old file reconstructed
                // from the signed selection, never an extension or undo.
                if !matches!(c.target_file, Target::Ink(_)) {
                    return Err(invalid());
                }
                originals.push(log.original_ink(delivery, c.key, &bytes)?);
            } else if let Target::Ink(page) = c.target_file {
                match log.continued_ink(delivery, c.key, &bytes) {
                    Ok(true) => (),
                    // Only a single-page delivery can be withdrawn as a unit.
                    Ok(false) if single => cancel = true,
                    Ok(false) => return Err(invalid()),
                    Err(e) if e.kind() == io::ErrorKind::InvalidData => {
                        originals.push(log.original_ink(delivery, c.key, &bytes)?);
                    }
                    Err(e) => return Err(e),
                }
                ink.insert(page, hash.clone());
            } else if !log.independent_file(&delivery.source, c.key, &bytes)? {
                return Err(invalid());
            }
            c.continued =
                Some(std::mem::replace(&mut c.target, FileTarget::from_digest(hash)).into_digest());
        }
        // A historical spelling proves only that file's exact install.
        // Never use it to bless an intervening change to another page.
        if !originals.is_empty()
            && changes.iter().filter(|c| c.continued.is_some()).count() != originals.len()
        {
            return Err(invalid());
        }
        for c in changes {
            if let Target::RetireAsset(page, _) = c.target_file {
                if let Some(hash) = ink.get(page) {
                    c.target = FileTarget::from_digest(hash.clone());
                }
            }
        }
        Ok((cancel, originals))
    }

    fn finish(
        &self,
        local: Local<'_>,
        delivery: &Delivery,
        changes: &[Change],
        originals: Vec<OriginalInk>,
    ) -> io::Result<()> {
        let mut displaced = Vec::new();
        let mut cleanup_dirs = BTreeSet::new();
        for c in changes {
            if matches!(c.target_file, Target::Source) {
                let previous = c.verify_source(&delivery.source)?;
                // A previous unlink may have succeeded before its directory
                // sync failed. On replay, an absent slot does not prove that
                // the deletion is durable; certify its parent again.
                if delivery.committed || previous.is_some() {
                    cleanup_dirs.insert(c.path.parent().ok_or_else(invalid)?);
                }
                displaced.extend(previous);
            }
        }
        let mut log = self.journal.lock().unwrap();
        local.verify_document(&self.document)?;
        if displaced.is_empty() && originals.is_empty() && !delivery.committed {
            log.finish_without_cleanup(delivery)?;
            #[cfg(test)]
            exit_after("committed");
            return Ok(());
        }
        log.finish_installs(delivery, originals, || {
            #[cfg(test)]
            exit_after("committed");
            for file in displaced {
                local.verify_document(&self.document)?;
                fs::remove_file(&file)?;
            }
            for dir in cleanup_dirs {
                local.verify_document(&self.document)?;
                sync_directory(dir)?;
            }
            Ok(())
        })
    }

    fn check(
        &self,
        store: &Store,
        changes: &[Change],
        delivery: &Delivery,
        pages: &PageChanges,
        ack_only: bool,
    ) -> io::Result<Files> {
        // A completed rename has no page or background dependency. Check
        // the installed metadata and destination, then let the next capture
        // journal any catalogue edits made before the acknowledgement.
        if let [change] = changes {
            if ack_only && matches!(change.target_file, Target::Metadata(_)) {
                change.check_destination(store, &self.document)?;
                return document_files(&store.xochitl_dir, &self.document);
            }
        }
        let mut files = inventory(store, &self.document)?;
        let (path, stamp) = files.get("content").ok_or_else(invalid)?;
        let bytes = read_stamped(path, stamp)?;
        let content: serde_json::Value = serde_json::from_slice(&bytes)?;
        let order = document_order(&content).ok_or_else(invalid)?;
        let source = weft_revisions::catalogue::document_kind(&content).ok_or_else(invalid)?;
        // A pending receipt can outlive the process. A matching page ID
        // alone doesn't prove the annotation belongs on this background.
        if !changes.iter().any(|change| change.key == "content")
            && self
                .stamps
                .get("content")
                .is_none_or(|(_, saved)| saved != stamp)
        {
            let log = self.journal.lock().unwrap();
            let prior = log.read(&delivery.parent, "content")?.ok_or_else(invalid)?;
            if prior != bytes
                && !(ack_only
                    && weft_revisions::catalogue::same_page_structure(&prior, &bytes) == Ok(true))
            {
                return Err(invalid());
            }
        }
        if matches!(source, "pdf" | "epub") {
            let log = self.journal.lock().unwrap();
            let expected = log.keys(&delivery.parent);
            for key in ["pdf", "epub"] {
                if changes.iter().any(|c| c.key == key) {
                    continue; // The swap checks its own before and after.
                }
                let current = files.get(key);
                if (source == key && current.is_none())
                    || current.is_some() != expected.contains(key)
                {
                    return Err(invalid());
                }
                if let Some((path, stamp)) = current.filter(|_| current != self.stamps.get(key)) {
                    verify_capture(&log, &delivery.parent, &store.xochitl_dir, key, path, stamp)?;
                }
            }
        }
        // A pen save after capture must not disappear behind a tombstone.
        // Changed files in this delivery have their own before/after checks.
        if !pages.retired.is_empty() || !pages.added.is_empty() {
            let log = self.journal.lock().unwrap();
            let changed: BTreeSet<_> = changes.iter().map(|change| change.key).collect();
            let affected = |key: &&str| {
                key.split_once('/').is_some_and(|(page, name)| {
                    name != "overlay"
                        && (pages.retired.contains(page) || pages.added.contains(page))
                        && !changed.contains(key)
                })
            };
            let mut expected = log.keys(&delivery.parent);
            expected.retain(affected);
            for key in files.keys().map(String::as_str).filter(affected) {
                let (path, stamp) = &files[key];
                if !expected.remove(key)
                    || log.read(&delivery.parent, key)?.as_deref()
                        != Some(&read_stamped(path, stamp)?)
                {
                    return Err(invalid());
                }
            }
            for key in expected {
                if !store.stock_owns_index
                    || !(unreferenced_photo(&log, &delivery.parent, key, &files)?
                        || unreferenced_photo(&log, &delivery.source, key, &files)?)
                {
                    return Err(invalid());
                }
            }
        }
        for c in changes {
            c.check_destination(store, &self.document)?;
            if matches!(c.target_file, Target::Source)
                && !(source == c.key || source == "epub" && c.key == "pdf")
            {
                return Err(invalid());
            }
            if let Some(page) = c.page() {
                if pages.added.contains(page) {
                    continue;
                }
                // A first annotation creates the native page. Its catalogue
                // entry and background already exist.
                let first = source != "notebook"
                    && changes.iter().any(|v| {
                        matches!(v.target_file, Target::Ink(id) if id == page) && v.prior.is_none()
                    });
                if !(order.iter().any(|p| p == page) || pages.retired.contains(page))
                    || !first && !files.contains_key(&format!("{page}/ink"))
                {
                    return Err(invalid());
                }
            }
        }
        files.retain(|key, _| !key.contains('/'));
        Ok(files)
    }

    fn prepare<'a>(
        &self,
        store: &Store,
        delivery: &'a Delivery,
        resume: bool,
    ) -> io::Result<Prepared<'a>> {
        let mut pages = PageChanges::default();
        let mut changes = Vec::new();
        let mut prepared = BTreeMap::new();
        let mut scratch = None;
        let log = self.journal.lock().unwrap();
        // A stock writer's authenticated parent can retain an unused photo
        // absent from its native files. Derive the physical predecessor from
        // that exact scene, including after a restart before the first write.
        let scanned = (store.stock_owns_index
            && resume
            && !delivery.committed
            && delivery.keys.iter().any(|k| {
                k.split_once('/')
                    .is_some_and(|(_, name)| valid_asset_filename(name))
            }))
        .then(|| inventory(store, &self.document))
        .transpose()?;
        let files = scanned.as_ref().unwrap_or(&self.stamps);
        let omitted = |key: &str, path: &Path| -> io::Result<bool> {
            Ok(store.stock_owns_index
                && !delivery.committed
                && !files.contains_key(key)
                && restore::absent(path)?
                // A restart can see either side of the ink write. The
                // installed scene must match one of them exactly, and the
                // omission must already have been safe in the predecessor.
                && (unreferenced_photo(&log, &delivery.parent, key, files)?
                    || resume
                        && !references_photo(&log, &delivery.parent, key)?
                        && unreferenced_photo(&log, &delivery.source, key, files)?))
        };
        for key in native_keys(
            &log,
            &delivery.source,
            delivery.keys.iter().map(String::as_str),
        )? {
            if matches!(key, "pdf" | "epub") {
                let digest = |tip: &str| -> io::Result<_> {
                    let mut hash = Sha256::new();
                    Ok(log
                        .copy_file(tip, key, &mut hash)?
                        .then(|| hex::encode(hash.finalize())))
                };
                let prior = digest(&delivery.parent)?;
                let target = digest(&delivery.source)?
                    .filter(|h| h != &sha256_hex(&[]))
                    .ok_or_else(invalid)?;
                if prior.as_ref() != Some(&target) {
                    changes.push(Change {
                        continued: None,
                        key,
                        target_file: Target::Source,
                        path: store.xochitl_dir.join(format!("{}.{key}", self.document)),
                        prior,
                        target: FileTarget::from_digest(target),
                    });
                }
                continue;
            }
            let mut previous = None;
            let mut prior = if key.ends_with("/ink") {
                log.prior_ink_digest(&delivery.parent, key)?
            } else {
                let before = log.read(&delivery.parent, key)?;
                let digest = before.as_deref().map(sha256_hex);
                if matches!(key, "metadata" | "content") {
                    previous = before;
                }
                digest
            };
            let Some((file, target)) = log.delivery_file(&delivery.source, key, !resume)? else {
                if prior.is_none() {
                    continue;
                }
                let (Target::Asset(page, name), path) = native_file(
                    store,
                    &self.document,
                    key,
                    &log.read(&delivery.parent, key)?.ok_or_else(invalid)?,
                )?
                else {
                    return Err(invalid());
                };
                let scene = log
                    .read(&delivery.source, &format!("{page}/ink"))?
                    .ok_or_else(invalid)?;
                if !framed(&scene)
                    || scene
                        .windows(name.len())
                        .any(|w| w.eq_ignore_ascii_case(name.as_bytes()))
                {
                    return Err(invalid());
                }
                let staged =
                    path.with_file_name(format!(".weft-retire-{}-{name}", delivery.source));
                // On replay the new ink may be installed already. An
                // omitted original never created an asset directory.
                let replayed = resume
                    && store.stock_owns_index
                    && restore::absent(path.parent().ok_or_else(invalid)?)?
                    && !references_photo(&log, &delivery.parent, key)?
                    && Change::current(&store.page_path(&self.document, page), MAX_PAGE_BYTES)?
                        == Some(sha256_hex(&scene));
                if (omitted(key, &path)? || replayed) && restore::absent(&staged)? {
                    continue;
                }
                changes.push(Change {
                    continued: None,
                    key,
                    path,
                    prior,
                    target_file: Target::RetireAsset(page, staged),
                    target: FileTarget::from_digest(sha256_hex(&scene)),
                });
                continue;
            };
            let bytes = file.bytes();
            // The full confirmed selection includes echoes of local saves.
            // Acknowledge their exact installed bytes without a rewrite or
            // reload, even when an unrelated peer page needs installation.
            // Stock may omit an unused photo, so check that case first.
            let photo = key
                .split_once('/')
                .is_some_and(|(_, file)| valid_asset_filename(file));
            if prior.as_deref() == Some(target.digest()) && !(store.stock_owns_index && photo) {
                continue;
            }
            let (target_file, path) = if key == "content" {
                let old = previous.as_deref().ok_or_else(invalid)?;
                pages = log
                    .installation_pages(delivery, old, bytes)
                    .ok_or_else(|| io::Error::other("Invalid installed catalogue"))?;
                (
                    Target::Catalogue,
                    store.xochitl_dir.join(format!("{}.content", self.document)),
                )
            } else if key == "pagedata" {
                (
                    Target::PageData,
                    store
                        .xochitl_dir
                        .join(format!("{}.pagedata", self.document)),
                )
            } else if key == "metadata" {
                let parent = metadata_parent(previous.as_deref().ok_or_else(invalid)?, bytes)
                    .ok_or_else(invalid)?;
                (
                    Target::Metadata(parent),
                    store
                        .xochitl_dir
                        .join(format!("{}.metadata", self.document)),
                )
            } else {
                native_file(store, &self.document, key, bytes)?
            };
            if matches!(target_file, Target::Asset(..)) && prior.is_some() && omitted(key, &path)? {
                if !references_photo(&log, &delivery.source, key)? {
                    continue;
                }
                prior = None;
            }
            if prior.as_deref() == Some(target.digest()) {
                continue;
            }
            // A historical export or an external object has no resident
            // bytes to borrow. Reuse the current export without retaining
            // a whole batch of decrypted attachments in memory.
            if matches!(file, DeliveryFile::Materialized(_)) {
                if let Some(previous) = scratch.replace(key) {
                    prepared.remove(previous);
                }
            }
            prepared.insert(key, file);
            changes.push(Change {
                continued: None,
                key,
                target_file,
                path,
                prior,
                target,
            });
        }
        changes.sort_by_key(|c| match c.target_file {
            Target::Asset(..) | Target::Source => 0,
            Target::Ink(_) => 1,
            Target::RetireAsset(..) => 2,
            Target::Metadata(_) | Target::PageData => 3,
            // Updating the catalogue invalidates the guard on all other files.
            Target::Catalogue => 4,
        });
        let added: std::collections::HashSet<_> = changes
            .iter()
            .filter_map(|c| match c.target_file {
                Target::Ink(page) if c.prior.is_none() => Some(page.to_owned()),
                _ => None,
            })
            .collect();
        if !pages.added.is_subset(&added) {
            return Err(invalid());
        }
        Ok(Prepared {
            changes,
            pages,
            files: prepared,
        })
    }
}
