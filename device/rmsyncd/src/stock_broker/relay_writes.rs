//! Persist and apply exact Weft page revisions at an exclusive writer boundary.

use super::Isolation;
use crate::{
    cloud::{CloudConfig, NativeBasis},
    native_capture::{
        check_directory_path, free_bytes, migration::install_stock_file, open_at, regular_file,
        rename_new_between, require_same_mount, STOCK_FREE_RESERVE,
    },
    recovery::is_digest,
    stock_intake::uuid,
    stock_observer::{paired_asset_free_page, paired_ink_scope, private_directory},
    store::{atomic_write_durable, sha256_hex, FileStamp},
};
use serde::{Deserialize, Serialize};
use std::{
    ffi::OsStr,
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Read},
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    sync::Mutex,
    time::Instant,
};

const MAX_PAGE: usize = 32 << 20;
const MAX_RECORD: usize = 32 << 10;
const MAX_QUEUE: u64 = 256 << 20;

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct Scope {
    pub(crate) parents: String,
    ordered: Vec<String>,
}

impl Scope {
    pub(crate) fn ancestry(&self) -> String {
        crate::stock_observer::ancestry_header(&self.ordered)
    }
}

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct Anchor {
    pub(crate) basis: NativeBasis,
    pub(crate) scope: Scope,
    pub(crate) authority: String,
}

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct Job {
    pub(crate) base: Anchor,
    pub(crate) target: NativeBasis,
    pub(crate) authority: String,
}

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct CaptureBasis {
    pub(crate) anchor: Anchor,
    pub(crate) invocation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) stock_epoch: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct AnchorFile {
    anchor: Anchor,
    echoes: Vec<(String, String)>,
    #[serde(
        default,
        alias = "editor_base",
        skip_serializing_if = "Option::is_none"
    )]
    capture_base: Option<CaptureBasis>,
}

pub(crate) struct RelayWrites {
    startup: Option<String>,
    stock_epoch: Option<String>,
    anchors: Mutex<()>,
    library: PathBuf,
    root: File,
    config: PathBuf,
    pairing: Vec<u8>,
    path: PathBuf,
    directory: File,
}

impl RelayWrites {
    pub(super) fn open(
        isolation: &Isolation,
        state: &Path,
        config: &Path,
        pairing: &[u8],
        epoch: Option<&str>,
    ) -> io::Result<Self> {
        let mut writes = Self::open_queue(
            isolation.library.path(),
            isolation.library.directory().try_clone()?,
            state.join(format!("relay-writes-{}", sha256_hex(pairing))),
            config,
            pairing,
        )?;
        writes.stock_epoch = epoch.map(str::to_owned);
        Ok(writes)
    }

    pub(crate) fn editor(library: &Path, config: &Path, pairing: &[u8]) -> io::Result<Self> {
        let root = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
            .open(library)?;
        let info = root.metadata()?;
        let parent = config
            .parent()
            .ok_or_else(|| invalid("missing Weft config directory"))?;
        let key = format!("{}:{}:{}", info.dev(), info.ino(), sha256_hex(pairing));
        Self::open_queue(
            library,
            root,
            parent.join(format!("editor-writes-{}", sha256_hex(key.as_bytes()))),
            config,
            pairing,
        )
    }

    #[cfg(test)]
    pub(crate) fn stock_fixture(library: &Path, config: &Path, pairing: &[u8]) -> io::Result<Self> {
        let mut writes = Self::editor(library, config, pairing)?;
        writes.stock_epoch = Some("fixture-migration".into());
        Ok(writes)
    }

    fn open_queue(
        library: &Path,
        root: File,
        path: PathBuf,
        config: &Path,
        pairing: &[u8],
    ) -> io::Result<Self> {
        private_directory(&path)?;
        let directory = crate::native_capture::open_separate_capture_directory(&path, library)?;
        require_same_mount(&directory, &root)?;
        check_directory_path(&root, library)?;
        Ok(Self {
            startup: None,
            stock_epoch: None,
            anchors: Mutex::new(()),
            library: library.to_owned(),
            root,
            config: config.to_owned(),
            pairing: pairing.to_vec(),
            path,
            directory,
        })
    }

    pub(crate) fn check(&self) -> io::Result<()> {
        check_directory_path(&self.directory, &self.path)?;
        check_directory_path(&self.root, &self.library)?;
        if fs::read(&self.config)? != self.pairing {
            return Err(invalid("Weft pairing changed"));
        }
        Ok(())
    }

    pub(crate) fn move_store(&self) -> io::Result<crate::store::Store> {
        self.check()?;
        Ok(crate::store::Store::new(self.library.clone()))
    }

    pub(crate) fn pairing(&self) -> io::Result<CloudConfig> {
        self.check()?;
        let mut config: CloudConfig = serde_json::from_slice(&self.pairing)?;
        config.url = crate::stock_intake::relay_url(&config)
            .map_err(|error| io::Error::other(error.to_string()))?;
        Ok(config)
    }

    fn files(&self) -> PathBuf {
        PathBuf::from(format!("/proc/self/fd/{}", self.directory.as_raw_fd()))
    }

    pub(crate) fn scope(&self, doc: &str, page: &str, excluded: &[String]) -> Option<Scope> {
        let store = &self.library;
        let (parents, ordered) = paired_ink_scope(store, doc, page, excluded)?;
        Some(Scope { parents, ordered })
    }

    fn document(&self, doc: &str, page: &str) -> io::Result<File> {
        key(doc, page)?;
        let root = &self.root;
        let parent = open_at(root, OsStr::new(doc), libc::O_RDONLY | libc::O_DIRECTORY)?;
        require_same_mount(root, &parent)?;
        Ok(parent)
    }

    pub(crate) fn matches(&self, doc: &str, page: &str, digest: &str) -> io::Result<bool> {
        self.matching_page(doc, page, digest).map(|stamp| stamp.is_some())
    }

    pub(crate) fn matching_page(&self, doc: &str, page: &str, digest: &str) -> io::Result<Option<FileStamp>> {
        let parent = self.document(doc, page)?;
        let filename = format!("{page}.rm");
        let (stamp, bytes) = read_stamped(&parent, &filename, MAX_PAGE)?;
        check_directory_path(&parent, &self.library.join(doc))?;
        Ok((paired_asset_free_page(&bytes) && sha256_hex(&bytes) == digest).then_some(stamp))
    }

    pub(crate) fn anchor(&self, doc: &str, page: &str) -> io::Result<Option<Anchor>> {
        Ok(self.anchor_file(doc, page)?.map(|saved| saved.anchor))
    }

    pub(crate) fn check_library(&self, root: &File) -> io::Result<()> {
        check_directory_path(root, &self.library)
    }

    pub(super) fn for_editor_startup(mut self, invocation: String) -> Self {
        self.startup = Some(invocation);
        self
    }

    pub(crate) fn capture_base(&self, doc: &str, page: &str) -> io::Result<Option<CaptureBasis>> {
        Ok(self
            .anchor_file(doc, page)?
            .and_then(|saved| saved.capture_base)
            .filter(|base| self.matches_capture_epoch(base)))
    }

    pub(crate) fn stock_epoch(&self) -> Option<&str> {
        self.stock_epoch.as_deref()
    }

    pub(crate) fn matches_capture_epoch(&self, base: &CaptureBasis) -> bool {
        self.stock_epoch == base.stock_epoch
    }

    pub(crate) fn advance_capture(
        &self,
        doc: &str,
        page: &str,
        previous: &CaptureBasis,
        accepted: &Anchor,
    ) -> io::Result<()> {
        let _guard = self
            .anchors
            .lock()
            .map_err(|_| invalid("relay anchor lock poisoned"))?;
        self.check()?;
        let Some(mut saved) = self.anchor_file(doc, page)? else {
            return Ok(());
        };
        if !self.matches_capture_epoch(previous)
            || saved.capture_base.as_ref() != Some(previous)
            || self.scope(doc, page, &[]).as_ref() != Some(&accepted.scope)
            || !self.matches(doc, page, &accepted.basis.sha256)?
        {
            return Ok(());
        }
        if saved.anchor == previous.anchor {
            if let Some(job) = self
                .job_header(doc, page)?
                .filter(|job| job.base == previous.anchor)
            {
                let page_key = key(doc, page)?;
                let identity = sha256_hex(&serde_json::to_vec(&job)?);
                rename_new_between(
                    &self.directory,
                    OsStr::new(&format!("{page_key}.job")),
                    &self.directory,
                    OsStr::new(&format!("{page_key}.{identity}.retained")),
                )?;
                self.directory.sync_all()?;
            }
            saved.anchor = accepted.clone();
        }
        saved.capture_base = Some(CaptureBasis {
            anchor: accepted.clone(),
            invocation: previous.invocation.clone(),
            stock_epoch: previous.stock_epoch.clone(),
        });
        let path = self.files().join(format!("{}.base", key(doc, page)?));
        atomic_write_durable(&path, &serde_json::to_vec(&saved)?)
    }

    fn anchor_file(&self, doc: &str, page: &str) -> io::Result<Option<AnchorFile>> {
        let name = format!("{}.base", key(doc, page)?);
        self.optional(&name, MAX_RECORD)?
            .map(|bytes| serde_json::from_slice(&bytes).map_err(Into::into))
            .transpose()
    }

    pub(crate) fn adopt(&self, doc: &str, page: &str, anchor: &Anchor) -> io::Result<()> {
        let _guard = self
            .anchors
            .lock()
            .map_err(|_| invalid("relay anchor lock poisoned"))?;
        self.check()?;
        if self.scope(doc, page, &[]).as_ref() != Some(&anchor.scope)
            || !self.matches(doc, page, &anchor.basis.sha256)?
        {
            return Ok(());
        }
        self.save_anchor(doc, page, anchor, false)
    }

    pub(crate) fn needs_stock_basis(&self, doc: &str, page: &str) -> bool {
        self.stock_epoch.is_some()
            && self
                .capture_base(doc, page)
                .is_ok_and(|base| base.is_none())
    }

    // A matching current relay head can arm the private stock copy. Imported
    // precedence from an old companion state can only queue a replacement.
    pub(crate) fn adopt_current(&self, doc: &str, page: &str, anchor: &Anchor) -> io::Result<()> {
        let _guard = self
            .anchors
            .lock()
            .map_err(|_| invalid("relay anchor lock poisoned"))?;
        self.check()?;
        if self.scope(doc, page, &[]).as_ref() != Some(&anchor.scope)
            || !self.matches(doc, page, &anchor.basis.sha256)?
        {
            return Ok(());
        }
        self.save_anchor(doc, page, anchor, self.stock_epoch.is_some())
    }

    fn save_anchor(
        &self,
        doc: &str,
        page: &str,
        anchor: &Anchor,
        certified: bool,
    ) -> io::Result<()> {
        let path = self.files().join(format!("{}.base", key(doc, page)?));
        let saved = self.anchor_file(doc, page)?;
        let (mut echoes, capture_base) = saved.map_or_else(
            || (Vec::new(), None),
            |saved| (saved.echoes, saved.capture_base),
        );
        let echo = (
            sha256_hex(anchor.scope.parents.as_bytes()),
            anchor.basis.sha256.clone(),
        );
        echoes.retain(|previous| previous != &echo);
        echoes.insert(0, echo);
        echoes.truncate(16);
        atomic_write_durable(
            &path,
            &serde_json::to_vec(&AnchorFile {
                anchor: anchor.clone(),
                echoes,
                capture_base: certified
                    .then(|| CaptureBasis {
                        anchor: anchor.clone(),
                        invocation: self.startup.clone(),
                        stock_epoch: self.stock_epoch.clone(),
                    })
                    .or(capture_base),
            })?,
        )
    }

    pub(crate) fn pending(&self) -> io::Result<Vec<(String, String)>> {
        let mut pages = Vec::new();
        for entry in fs::read_dir(self.files())? {
            let name = entry?.file_name();
            let Some(ids) = name.to_str().and_then(|name| name.strip_suffix(".job")) else {
                continue;
            };
            let Some((doc, page)) = ids.split_once('.') else {
                continue;
            };
            if uuid(doc) && uuid(page) {
                pages.push((doc.to_owned(), page.to_owned()));
            }
        }
        pages.sort_unstable();
        Ok(pages)
    }

    pub(super) fn startup_batch(&self) -> io::Result<Vec<(String, String)>> {
        let after = self
            .optional("startup-cursor", MAX_RECORD)?
            .map(|bytes| serde_json::from_slice::<(String, String)>(&bytes))
            .transpose()?;
        let mut pages = self.pending()?;
        let split = after.map_or(0, |after| pages.partition_point(|key| key <= &after));
        pages.rotate_left(split);
        pages.truncate(8);
        Ok(pages)
    }

    pub(super) fn set_startup_cursor(&self, doc: &str, page: &str) -> io::Result<()> {
        atomic_write_durable(
            &self.files().join("startup-cursor"),
            &serde_json::to_vec(&(doc, page))?,
        )
    }

    pub(crate) fn job_header(&self, doc: &str, page: &str) -> io::Result<Option<Job>> {
        let name = format!("{}.job", key(doc, page)?);
        let file = match regular_file(
            &self.directory,
            OsStr::new(&name),
            (MAX_PAGE + MAX_RECORD + 1) as u64,
        ) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        let mut header = Vec::new();
        BufReader::new(file.take((MAX_RECORD + 1) as u64)).read_until(b'\n', &mut header)?;
        if header.pop() != Some(b'\n') {
            return Err(invalid("missing stock write record"));
        }
        Ok(Some(serde_json::from_slice(&header)?))
    }

    pub(crate) fn job(&self, doc: &str, page: &str) -> io::Result<Option<(Job, Vec<u8>)>> {
        let name = format!("{}.job", key(doc, page)?);
        self.job_frame(&name)
    }

    fn job_frame(&self, name: &str) -> io::Result<Option<(Job, Vec<u8>)>> {
        let Some(bytes) = self.optional(name, MAX_PAGE + MAX_RECORD + 1)? else {
            return Ok(None);
        };
        let (header, body) = bytes.split_at(
            bytes
                .iter()
                .take(MAX_RECORD + 1)
                .position(|byte| *byte == b'\n')
                .ok_or_else(|| invalid("missing stock write record"))?,
        );
        let job: Job = serde_json::from_slice(header)?;
        let body = &body[1..];
        if body.len() > MAX_PAGE
            || !paired_asset_free_page(body)
            || sha256_hex(body) != job.target.sha256
            || !is_digest(&job.base.basis.sha256)
            || !uuid(&job.authority)
        {
            return Err(invalid("stock write payload changed"));
        }
        Ok(Some((job, body.to_vec())))
    }

    pub(crate) fn rebind(
        &self, doc: &str, page: &str, prior: &Anchor, next: &Anchor,
        stamp: &FileStamp, excluded: &[String], deadline: Instant,
    ) -> io::Result<bool> {
        let _guard = self.anchors.lock().map_err(|_| invalid("relay anchor lock poisoned"))?;
        let current = || -> io::Result<bool> {
            self.check()?;
            Ok(Instant::now() < deadline
                && self.anchor(doc, page)?.as_ref() == Some(prior)
                && self.scope(doc, page, excluded).as_ref() == Some(&next.scope)
                && self.matching_page(doc, page, &prior.basis.sha256)?.as_ref() == Some(stamp))
        };
        if prior.basis != next.basis || prior.scope == next.scope || !current()? {
            return Ok(false);
        }
        let key = key(doc, page)?;
        let root = self.files();
        for extension in ["job", "held"] {
            let name = format!("{key}.{extension}");
            let Some((job, _)) = self.job_frame(&name)? else { continue };
            if job.base != *prior || !current()? {
                return Ok(false);
            }
            let hash = sha256_hex(&serde_json::to_vec(&job)?);
            let archived = format!("{key}.{hash}.retained");
            if self.job_frame(&archived)?.is_some_and(|(saved, _)| saved == job) {
                fs::remove_file(root.join(&name))?;
                self.directory.sync_all()?;
            } else {
                self.hold(&root.join(name), &root.join(archived))?;
            }
        }
        if !current()? {
            return Ok(false);
        }
        let certified = self.stock_epoch.is_some()
            && self.capture_base(doc, page)?.is_some_and(|base| base.anchor == *prior);
        self.save_anchor(doc, page, next, certified)?;
        Ok(true)
    }

    pub(crate) fn enqueue(
        &self,
        doc: &str,
        page: &str,
        job: &Job,
        bytes: &[u8],
        replacing: Option<&Job>,
    ) -> io::Result<bool> {
        let _guard = self
            .anchors
            .lock()
            .map_err(|_| invalid("relay anchor lock poisoned"))?;
        self.check()?;
        if self.anchor(doc, page)?.as_ref() != Some(&job.base) {
            return Ok(false);
        }
        let name = key(doc, page)?;
        let root = self.files();
        if root.join(format!("{name}.held")).try_exists()? {
            return Ok(false);
        }
        let pending = format!("{name}.job");
        if let Some(previous) = replacing {
            // A newer verified Weft target can replace an uninstalled target.
            // An applied or locally diverged stock head stays on its own basis.
            if self.job_header(doc, page)?.as_ref() != Some(previous)
                || previous.base != job.base
                || !self.matches(doc, page, &job.base.basis.sha256)?
            {
                return Ok(false);
            }
        } else if root.join(&pending).try_exists()? {
            return Ok(false);
        }
        let mut frame = serde_json::to_vec(job)?;
        if frame.len() > MAX_RECORD
            || bytes.len() > MAX_PAGE
            || sha256_hex(bytes) != job.target.sha256
        {
            return Err(invalid("invalid stock write payload"));
        }
        frame.push(b'\n');
        frame.extend(bytes);
        let extra = frame.len() as u64;
        let mut used = 0_u64;
        for entry in fs::read_dir(&root)? {
            used = used.saturating_add(entry?.metadata()?.len().max(4096));
        }
        if used.saturating_add(extra) > MAX_QUEUE
            || free_bytes(&self.directory)?.saturating_sub(STOCK_FREE_RESERVE) < extra
        {
            return Ok(false);
        }
        atomic_write_durable(&root.join(pending), &frame)?;
        Ok(true)
    }

    fn optional(&self, name: &str, limit: usize) -> io::Result<Option<Vec<u8>>> {
        match read(&self.directory, name, limit) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    // The caller holds the destination's writer boundary through application.
    pub(super) fn apply(
        &self,
        doc: &str,
        page: &str,
        approved: &Job,
        install_scope: Option<(&[String], Instant)>,
        authorized: impl Fn() -> bool,
    ) -> io::Result<bool> {
        let _guard = self
            .anchors
            .lock()
            .map_err(|_| invalid("relay anchor lock poisoned"))?;
        self.check()?;
        if !authorized() {
            return Err(stopping());
        }
        let key = key(doc, page)?;
        let Some((job, body)) = self.job(doc, page)? else {
            return Ok(false);
        };
        if &job != approved {
            return Ok(false);
        }
        let result = Anchor {
            basis: job.target.clone(),
            scope: job.base.scope.clone(),
            authority: job.authority.clone(),
        };
        let root = self.files();
        let pending = root.join(format!("{key}.job"));
        let anchor = self.anchor(doc, page)?;
        if anchor.as_ref() == Some(&result) {
            if self.stock_epoch.is_some() || self.startup.is_some() {
                if self.scope(doc, page, &[]).as_ref() != Some(&result.scope)
                    || !self.matches(doc, page, &result.basis.sha256)?
                {
                    return Ok(false);
                }
                self.save_anchor(doc, page, &result, true)?;
            }
            fs::remove_file(pending)?;
            self.directory.sync_all()?;
            return Ok(true);
        }
        if anchor.as_ref() != Some(&job.base)
            || self.scope(doc, page, &[]).as_ref() != Some(&job.base.scope)
        {
            self.hold(&pending, &root.join(format!("{key}.held")))?;
            return Ok(false);
        }
        let parent = self.document(doc, page)?;
        let filename = format!("{page}.rm");
        let name = OsStr::new(&filename);
        if !self.matches(doc, page, &job.target.sha256)? {
            let Some((excluded, expires)) = install_scope else {
                return Ok(false);
            };
            if self.scope(doc, page, excluded).as_ref() != Some(&job.base.scope) {
                return Ok(false);
            }
            let installed =
                install_stock_file(&self.directory, &root, &parent, name, &body, || {
                    let matching = self.scope(doc, page, excluded).as_ref()
                        == Some(&job.base.scope)
                        && self.matches(doc, page, &job.base.basis.sha256)?;
                    check_directory_path(&parent, &self.library.join(doc))?;
                    self.check()?;
                    if !authorized() {
                        return Err(stopping());
                    }
                    if Instant::now() >= expires {
                        return Err(io::Error::new(
                            io::ErrorKind::WouldBlock,
                            "stock write confirmation expired",
                        ));
                    }
                    Ok(matching)
                })?;
            if !installed {
                self.hold(&pending, &root.join(format!("{key}.held")))?;
                return Ok(false);
            }
        }
        regular_file(&parent, name, MAX_PAGE as u64)?.sync_all()?;
        parent.sync_all()?;
        if !self.matches(doc, page, &job.target.sha256)? {
            return Err(invalid("stock page changed during installation"));
        }
        if !authorized() {
            return Err(stopping());
        }
        self.save_anchor(
            doc,
            page,
            &result,
            self.stock_epoch.is_some() || self.startup.is_some(),
        )?;
        fs::remove_file(pending)?;
        self.directory.sync_all()?;
        Ok(true)
    }

    fn hold(&self, pending: &Path, held: &Path) -> io::Result<()> {
        let name = |path: &Path| {
            path.file_name()
                .map(OsStr::to_os_string)
                .ok_or_else(|| invalid("invalid stock work filename"))
        };
        rename_new_between(
            &self.directory,
            &name(pending)?,
            &self.directory,
            &name(held)?,
        )?;
        self.directory.sync_all()
    }

    pub(crate) fn owns_capture(&self, doc: &str, page: &str, digest: &str, context: &str) -> bool {
        let Some(saved) = self.anchor_file(doc, page).ok().flatten() else {
            return false;
        };
        if saved
            .echoes
            .iter()
            .any(|(scope, sha)| scope == context && sha == digest)
        {
            return true;
        }
        sha256_hex(saved.anchor.scope.parents.as_bytes()) == context
            && self
                .job_header(doc, page)
                .ok()
                .flatten()
                .is_some_and(|job| job.base == saved.anchor && job.target.sha256 == digest)
    }
}

fn read(root: &File, name: &str, limit: usize) -> io::Result<Vec<u8>> {
    read_stamped(root, name, limit).map(|(_, bytes)| bytes)
}

fn read_stamped(root: &File, name: &str, limit: usize) -> io::Result<(FileStamp, Vec<u8>)> {
    let name = OsStr::new(name);
    let file = regular_file(root, name, limit as u64)?;
    let before = FileStamp::from_metadata(&file.metadata()?)
        .ok_or_else(|| invalid("missing stock file generation"))?;
    let mut bytes = Vec::new();
    (&file).take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit
        || FileStamp::from_metadata(&file.metadata()?).as_ref() != Some(&before)
        || FileStamp::from_metadata(&regular_file(root, name, limit as u64)?.metadata()?).as_ref() != Some(&before)
    {
        return Err(io::Error::new(
            io::ErrorKind::WouldBlock,
            "stock file changed during read",
        ));
    }
    Ok((before, bytes))
}

fn key(doc: &str, page: &str) -> io::Result<String> {
    if uuid(doc) && uuid(page) {
        Ok(format!("{doc}.{page}"))
    } else {
        Err(invalid("invalid stock page identity"))
    }
}

fn stopping() -> io::Error {
    io::Error::new(io::ErrorKind::Interrupted, "stock broker is stopping")
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stock_broker::library::StockLibrary;

    #[test]
    fn stock_delivery_preserves_a_newer_file_and_recovers_an_installed_target() {
        const DOC: &str = "11111111-1111-4111-a111-111111111111";
        const PAGE: &str = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
        const BASE: &[u8] = include_bytes!("../../../../fixtures/ferrari-bridge-real-page.rm");
        const TARGET: &[u8] = include_bytes!("../../../../fixtures/ferrari-text-sizes-numbered.rm");
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        let stock = root.join("stock");
        let editor = root.join("editor");
        let journal = root.join("state");
        for path in [&stock, &editor, &journal] {
            private_directory(path).unwrap();
        }
        let page = stock.join(DOC).join(format!("{PAGE}.rm"));
        fs::create_dir(stock.join(DOC)).unwrap();
        fs::write(
            stock.join(format!("{DOC}.metadata")),
            br#"{"type":"DocumentType","parent":""}"#,
        )
        .unwrap();
        fs::write(
            stock.join(format!("{DOC}.content")),
            format!(r#"{{"fileType":"notebook","pages":["{PAGE}"]}}"#),
        )
        .unwrap();
        fs::write(stock.join(".tree"), b"stock index").unwrap();
        fs::write(&page, BASE).unwrap();
        let library = StockLibrary::open(&stock, &editor).unwrap();
        let isolation = Isolation {
            library,
            editor_wake: Box::new(|_, _| {}),
            cloud: None,
        };
        let config = root.join("cloud.json");
        fs::write(&config, b"fixture pairing").unwrap();
        let writes =
            RelayWrites::open(&isolation, &journal, &config, b"fixture pairing", None).unwrap();
        let scope = writes.scope(DOC, PAGE, &[]).unwrap();
        let base = Anchor {
            basis: NativeBasis {
                revision: "ops:1+1".into(),
                sha256: sha256_hex(BASE),
            },
            scope,
            authority: DOC.into(),
        };
        writes.adopt(DOC, PAGE, &base).unwrap();
        let job = Job {
            base: base.clone(),
            target: NativeBasis {
                revision: "ops:2+1".into(),
                sha256: sha256_hex(TARGET),
            },
            authority: DOC.into(),
        };
        let permission = || Some((&[][..], Instant::now() + std::time::Duration::from_secs(3)));
        assert!(writes.enqueue(DOC, PAGE, &job, TARGET, None).unwrap());
        let editor_queue = RelayWrites::editor(&editor, &config, b"fixture pairing").unwrap();
        assert!(editor_queue.startup_batch().unwrap().is_empty());

        assert!(writes.owns_capture(DOC, PAGE, &job.target.sha256, &sha256_hex(b"root")));
        fs::create_dir(editor.join(DOC)).unwrap();
        for suffix in ["metadata", "content"] {
            fs::copy(
                stock.join(format!("{DOC}.{suffix}")),
                editor.join(format!("{DOC}.{suffix}")),
            )
            .unwrap();
        }
        let editor_page = editor.join(DOC).join(format!("{PAGE}.rm"));
        fs::write(&editor_page, BASE).unwrap();
        let editor_queue = editor_queue.for_editor_startup("editor-invocation".into());
        editor_queue.adopt(DOC, PAGE, &base).unwrap();
        assert!(editor_queue.enqueue(DOC, PAGE, &job, TARGET, None).unwrap());
        assert_eq!(
            editor_queue.startup_batch().unwrap(),
            vec![(DOC.into(), PAGE.into())]
        );
        assert!(RelayWrites::editor(&editor, &config, b"new pairing")
            .unwrap()
            .startup_batch()
            .unwrap()
            .is_empty());
        assert!(editor_queue.capture_base(DOC, PAGE).unwrap().is_none());
        assert!(editor_queue
            .apply(DOC, PAGE, &job, permission(), || true)
            .unwrap());
        let proven = editor_queue.capture_base(DOC, PAGE).unwrap().unwrap();
        assert_eq!(proven.invocation.as_deref(), Some("editor-invocation"));
        assert_eq!(proven.anchor.basis.sha256, sha256_hex(TARGET));
        let queued = Job {
            base: proven.anchor.clone(),
            target: NativeBasis {
                revision: "ops:3+2".into(),
                sha256: sha256_hex(TARGET),
            },
            authority: DOC.into(),
        };
        assert!(editor_queue
            .enqueue(DOC, PAGE, &queued, TARGET, None)
            .unwrap());
        let mut acknowledged = proven.anchor.clone();
        acknowledged.basis = NativeBasis {
            revision: "ops:4+2".into(),
            sha256: sha256_hex(BASE),
        };
        fs::write(&editor_page, BASE).unwrap();
        editor_queue
            .advance_capture(DOC, PAGE, &proven, &acknowledged)
            .unwrap();
        assert!(editor_queue.pending().unwrap().is_empty());
        assert!(editor_queue.files().read_dir().unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".retained")));
        assert!(editor_queue.anchor(DOC, PAGE).unwrap().as_ref() == Some(&acknowledged));
        assert!(!editor_queue
            .enqueue(DOC, PAGE, &queued, TARGET, None)
            .unwrap());

        assert_eq!(fs::read(&page).unwrap(), BASE);
        let reauthorized = Job {
            authority: PAGE.into(),
            ..job.clone()
        };
        assert!(writes
            .enqueue(DOC, PAGE, &reauthorized, TARGET, Some(&job))
            .unwrap());
        assert!(!writes
            .apply(DOC, PAGE, &job, permission(), || true)
            .unwrap());
        let job = reauthorized;
        assert!(!writes.apply(DOC, PAGE, &job, None, || true).unwrap());
        assert_eq!(fs::read(&page).unwrap(), BASE);

        assert!(writes
            .apply(DOC, PAGE, &job, permission(), || false)
            .is_err());
        assert_eq!(fs::read(&page).unwrap(), BASE);
        assert!(writes
            .apply(DOC, PAGE, &job, permission(), || true)
            .unwrap());
        assert_eq!(fs::read(&page).unwrap(), TARGET);

        // Recover a durable rename whose queue and anchor were not updated.
        writes.save_anchor(DOC, PAGE, &base, false).unwrap();
        assert!(writes.enqueue(DOC, PAGE, &job, TARGET, None).unwrap());
        assert!(writes.apply(DOC, PAGE, &job, None, || true).unwrap());
        assert!(writes.pending().unwrap().is_empty());
        assert_eq!(fs::read(stock.join(".tree")).unwrap(), b"stock index");

        let job = Job {
            base: writes.anchor(DOC, PAGE).unwrap().unwrap(),
            target: NativeBasis {
                revision: "ops:3+2".into(),
                sha256: sha256_hex(BASE),
            },
            authority: PAGE.into(),
        };
        assert!(writes.enqueue(DOC, PAGE, &job, BASE, None).unwrap());
        let old_stamp = writes.matching_page(DOC, PAGE, &job.base.basis.sha256).unwrap().unwrap();
        fs::write(&page, b"independent stock version").unwrap();
        assert!(!writes
            .apply(DOC, PAGE, &job, permission(), || true)
            .unwrap());
        assert!(writes.files().join(format!("{DOC}.{PAGE}.held")).is_file());
        assert_eq!(fs::read(&page).unwrap(), b"independent stock version");

        let folder = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
        fs::write(stock.join(format!("{folder}.metadata")), br#"{"type":"CollectionType","parent":""}"#).unwrap();
        fs::write(
            stock.join(format!("{DOC}.metadata")),
            format!(r#"{{"type":"DocumentType","parent":"{folder}"}}"#),
        ).unwrap();
        let moved = Anchor { scope: writes.scope(DOC, PAGE, &[]).unwrap(), ..job.base.clone() };
        let deadline = Instant::now() + std::time::Duration::from_secs(3);
        assert!(!writes.rebind(DOC, PAGE, &job.base, &moved, &old_stamp, &[], deadline).unwrap());
        assert!(writes.files().join(format!("{DOC}.{PAGE}.held")).is_file());
        fs::write(&page, TARGET).unwrap();
        let stamp = writes.matching_page(DOC, PAGE, &job.base.basis.sha256).unwrap().unwrap();
        assert!(!writes.rebind(DOC, PAGE, &job.base, &moved, &stamp, &[folder.into()], deadline).unwrap());
        assert!(writes.rebind(DOC, PAGE, &job.base, &moved, &stamp, &[], deadline).unwrap());
        assert_eq!(writes.anchor(DOC, PAGE).unwrap().unwrap().scope.ancestry(), folder);
        let archived = sha256_hex(&serde_json::to_vec(&job).unwrap());
        assert_eq!(writes.job_frame(&format!("{DOC}.{PAGE}.{archived}.retained")).unwrap().unwrap().1, BASE);
        let resumed = Job { base: moved, ..job };
        assert!(writes.enqueue(DOC, PAGE, &resumed, BASE, None).unwrap());
        assert!(writes.apply(DOC, PAGE, &resumed, permission(), || true).unwrap());
        assert_eq!(fs::read(page).unwrap(), BASE);
    }
}
