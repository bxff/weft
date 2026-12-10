//! Retain independent first-creation bundles for the isolated stock writer.

use super::Isolation;
use crate::{
    native_capture::{
        check_directory_path, open_at, open_separate_capture_directory, regular_file,
        rename_new_between, require_same_mount,
    },
    stock_intake::uuid,
    stock_observer::private_directory,
    store::{atomic_write_durable, sha256_hex, StagedCreation, Store},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    ffi::OsStr,
    fs::{self, File},
    io::{self, Read},
    os::fd::AsRawFd,
    path::{Path, PathBuf},
    sync::Arc,
    time::Instant,
};

#[derive(Deserialize, Serialize)]
struct Job {
    etag: String,
    parent: String,
    ancestors: Vec<String>,
    pages: BTreeMap<String, String>,
    files: StagedCreation,
    #[serde(default)]
    started: bool,
}

#[derive(Deserialize, Serialize)]
enum Receipt {
    Installed {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        etag: Option<String>,
        ancestors: Vec<String>,
        pages: BTreeMap<String, String>,
    },
    Occupied,
}

pub(crate) struct StockCreations {
    isolated: Arc<Isolation>,
    config: PathBuf,
    pairing: Vec<u8>,
    state: PathBuf,
    directory: File,
    stock: Store,
}

pub(crate) enum CreationProof {
    Current {
        etag: String,
        excluded: HashSet<String>,
        expires: Instant,
    },
    Gone(String),
    Waiting,
}

impl StockCreations {
    pub(super) fn open(
        isolated: Arc<Isolation>,
        root: &Path,
        config: &Path,
        pairing: &[u8],
    ) -> io::Result<Self> {
        private_directory(root)?;
        let state = root.join(format!("pairing-{}", sha256_hex(pairing)));
        private_directory(&state)?;
        Self::at(isolated, state, config, pairing)
    }

    fn at(
        isolated: Arc<Isolation>,
        state: PathBuf,
        config: &Path,
        pairing: &[u8],
    ) -> io::Result<Self> {
        let stock = Store::new(isolated.library.path().to_owned());
        let directory = open_separate_capture_directory(&state, &stock.xochitl_dir)?;
        require_same_mount(&directory, isolated.library.directory())?;
        Ok(Self {
            isolated,
            config: config.to_owned(),
            pairing: pairing.to_vec(),
            state,
            directory,
            stock,
        })
    }

    pub(super) fn recover_before_start(
        isolated: &Arc<Isolation>,
        root: &Path,
        config: &Path,
        pairing: &[u8],
        permit: &impl Fn() -> bool,
    ) -> io::Result<()> {
        let entries = match fs::read_dir(root) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        };
        private_directory(root)?;
        // This root belongs to the stock directory identity. Disabling
        // first delivery or changing relay tokens cannot skip local repair.
        for entry in entries {
            let entry = entry?;
            let name = entry.file_name();
            if name
                .to_str()
                .and_then(|name| name.strip_prefix("pairing-"))
                .is_some_and(crate::recovery::is_digest)
            {
                Self::at(isolated.clone(), entry.path(), config, pairing)?.recover(permit)?;
            }
        }
        Ok(())
    }

    fn check(&self) -> io::Result<()> {
        check_directory_path(&self.directory, &self.state)?;
        check_directory_path(
            self.isolated.library.directory(),
            self.isolated.library.path(),
        )?;
        if fs::read(&self.config)? != self.pairing {
            return Err(invalid("Weft pairing changed"));
        }
        Ok(())
    }

    fn pinned_state(&self) -> PathBuf {
        PathBuf::from(format!("/proc/self/fd/{}", self.directory.as_raw_fd()))
    }

    pub(crate) fn pairing(&self) -> io::Result<crate::cloud::CloudConfig> {
        self.check()?;
        let mut config: crate::cloud::CloudConfig = serde_json::from_slice(&self.pairing)?;
        config.url = crate::stock_intake::relay_url(&config)
            .map_err(|error| io::Error::other(error.to_string()))?;
        Ok(config)
    }

    pub(crate) fn capture(
        &self,
        doc: &str,
        etag: &str,
        parent: &str,
        ancestors: &[String],
        pages: &BTreeMap<String, String>,
        source: &Path,
        files: &StagedCreation,
    ) -> io::Result<bool> {
        self.check()?;
        if !uuid(doc) {
            return Err(invalid("invalid stock creation identity"));
        }
        if self.receipt(doc)?.is_some() {
            return Ok(true);
        }
        let destination = self.state.join(doc);
        if let Some(job) = self.job(doc)? {
            if job.etag == etag {
                return Ok(true);
            }
            if job.started || !job.files.is_private(doc, &destination) {
                return Ok(false);
            }
            self.remove(doc)?;
        }
        if !self.stock.paired_document_paths_absent(doc)? {
            self.record_receipt(doc, &Receipt::Occupied)?;
            return Ok(true);
        }
        let bytes = crate::cloud::paired::creation_bytes(source)?;
        let total = crate::cloud::paired::creation_bytes(&self.state)?;
        if total.saturating_add(bytes) > crate::cloud::paired::CREATION_BUDGET {
            return Ok(false);
        }
        let work = tempfile::Builder::new()
            .prefix(".incoming-")
            .tempdir_in(&self.state)?;
        let copy = files.independent_copy(doc, source, work.path(), &self.stock.xochitl_dir)?;
        let job = Job {
            etag: etag.into(),
            parent: parent.into(),
            ancestors: ancestors.to_vec(),
            pages: pages.clone(),
            files: copy,
            started: false,
        };
        atomic_write_durable(&work.path().join("stock.json"), &serde_json::to_vec(&job)?)?;
        self.check()?;
        let name = work
            .path()
            .file_name()
            .ok_or_else(|| invalid("missing stock creation stage"))?;
        rename_new_between(&self.directory, name, &self.directory, OsStr::new(doc))?;
        self.directory.sync_all()?;
        Ok(true)
    }

    pub(crate) fn defer(&self, doc: &str, source: &Path) -> io::Result<()> {
        self.check()?;
        if !uuid(doc) {
            return Err(invalid("invalid stock creation identity"));
        }
        let bytes = crate::cloud::paired::creation_bytes(source)?;
        atomic_write_durable(
            &self.pinned_state().join(format!("deferred-{doc}")),
            &serde_json::to_vec(&bytes)?,
        )
    }

    pub(crate) fn next_deferred(
        &self,
        eligible: impl Fn(&str) -> bool,
        after: Option<&str>,
    ) -> io::Result<Option<String>> {
        self.check()?;
        let mut space = crate::cloud::paired::CREATION_BUDGET
            .saturating_sub(crate::cloud::paired::creation_bytes(&self.state)?);
        space = space.min(
            crate::native_capture::free_bytes(&self.directory)?
                .saturating_sub(crate::native_capture::STOCK_FREE_RESERVE)
                / 2,
        );
        let mut choices = Vec::new();
        for entry in fs::read_dir(format!("/proc/self/fd/{}", self.directory.as_raw_fd()))? {
            let name = entry?.file_name();
            let Some((name, doc)) = name
                .to_str()
                .and_then(|name| name.strip_prefix("deferred-").map(|doc| (name, doc)))
            else {
                continue;
            };
            if !uuid(doc) || !eligible(doc) {
                continue;
            }
            if self.receipt(doc)?.is_some() {
                self.clear_deferred(doc)?;
                continue;
            }
            let Some(bytes) = read_json::<u64>(&self.directory, name)? else {
                continue;
            };
            if bytes <= space && self.job(doc)?.is_none() {
                choices.push(doc.to_owned());
            }
        }
        Ok(next_after(choices, after))
    }

    pub(crate) fn blocked_parent(
        &self,
        excluded: &HashSet<String>,
        eligible: impl Fn(&str) -> bool,
        after: Option<&str>,
    ) -> io::Result<Option<String>> {
        self.check()?;
        let mut choices = Vec::new();
        for doc in self.ids()? {
            if !eligible(&doc) || self.receipt(&doc)?.is_some() {
                continue;
            }
            if let Some(job) = self.job(&doc)? {
                if !job.started
                    && self
                        .stock
                        .paired_parent_chain(&doc, &job.parent, excluded)
                        .as_ref()
                        != Some(&job.ancestors)
                {
                    choices.push(doc);
                }
            }
        }
        Ok(next_after(choices, after))
    }

    pub(crate) fn defer_stale(&self, doc: &str, etag: &str) -> io::Result<()> {
        self.check()?;
        if let Some(job) = self.job(doc)? {
            let stage = self.state.join(doc);
            // A stale offer is not authority to undo a started installation.
            if job.etag == etag && !job.started && job.files.is_private(doc, &stage) {
                self.defer(doc, &stage)?;
                self.remove(doc)?;
            }
        }
        Ok(())
    }

    pub(crate) fn clear_deferred(&self, doc: &str) -> io::Result<()> {
        self.check()?;
        if !uuid(doc) {
            return Err(invalid("invalid stock creation identity"));
        }
        match fs::remove_file(self.pinned_state().join(format!("deferred-{doc}"))) {
            Ok(()) => self.directory.sync_all(),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }

    pub(crate) fn ready(
        &self,
        excluded: &HashSet<String>,
        eligible: impl Fn(&str) -> bool,
    ) -> io::Result<Vec<String>> {
        self.check()?;
        let mut jobs = Vec::new();
        for doc in self.ids()? {
            let Some(job) = self.job(&doc)? else { continue };
            if eligible(&doc)
                && self.receipt(&doc)?.is_none()
                && !excluded.contains(&doc)
                && !self.conflicted_parent(&job)?
            {
                jobs.push((doc, job));
            }
        }
        jobs.sort_by(|(a, left), (b, right)| {
            (left.ancestors.len(), a).cmp(&(right.ancestors.len(), b))
        });
        let mut folders = BTreeMap::<String, Vec<String>>::new();
        let mut ready = Vec::new();
        for (doc, job) in jobs {
            let live = self.stock.paired_parent_chain(&doc, &job.parent, excluded);
            let parent_in_batch = folders.get(&job.parent).is_some_and(|ancestors| {
                job.ancestors.first() == Some(&job.parent) && job.ancestors[1..] == *ancestors
            });
            if live.as_ref() == Some(&job.ancestors) || parent_in_batch {
                if job.files.is_folder() {
                    folders.insert(doc.clone(), job.ancestors);
                }
                ready.push(doc);
            }
            if ready.len() == 4 {
                break;
            }
        }
        Ok(ready)
    }

    fn conflicted_parent(&self, job: &Job) -> io::Result<bool> {
        for parent in &job.ancestors {
            if matches!(self.receipt(parent)?, Some(Receipt::Occupied)) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub(crate) fn installed_offer(&self, doc: &str) -> io::Result<Option<String>> {
        self.check()?;
        match self.receipt(doc)? {
            Some(Receipt::Installed { etag, .. }) => Ok(etag),
            _ => Ok(None),
        }
    }

    pub(crate) fn offer(&self, doc: &str) -> io::Result<Option<String>> {
        Ok(self.job(doc)?.map(|job| job.etag))
    }

    // Run with the stock worker stopped, including before its first startup.
    pub(super) fn recover(&self, permit: &impl Fn() -> bool) -> io::Result<()> {
        self.check()?;
        crate::cloud::paired::prepare_creation_directory(&self.state)?;
        for doc in self.ids()? {
            let Some(mut job) = self.job(&doc)? else {
                continue;
            };
            if !permit() {
                return Err(invalid("stock creation recovery stopped"));
            }
            if let Some(receipt) = self.receipt(&doc)? {
                if matches!(receipt, Receipt::Installed { .. })
                    || job.files.is_private(&doc, &self.state.join(&doc))
                {
                    self.remove(&doc)?;
                }
            } else if job.started {
                let stage = self.state.join(&doc);
                if job.files.is_published(&self.stock, &doc) {
                    self.finish(&doc, job)?;
                } else {
                    if !job.files.is_private(&doc, &stage) {
                        job.files.withdraw(&self.stock, &doc, &stage, permit)?;
                    }
                    job.started = false;
                    self.save(&doc, &job)?;
                }
            }
        }
        Ok(())
    }

    pub(super) fn apply(
        &self,
        doc: &str,
        proof: CreationProof,
        permit: &impl Fn() -> bool,
    ) -> io::Result<()> {
        self.check()?;
        if !permit() {
            return Ok(());
        }
        let Some(mut job) = self.job(doc)? else {
            return Ok(());
        };
        if self.receipt(doc)?.is_some() || job.started || self.conflicted_parent(&job)? {
            return Ok(());
        }
        let stage = self.state.join(doc);
        if !self.stock.paired_document_paths_absent(doc)? {
            self.record_receipt(doc, &Receipt::Occupied)?;
            return Ok(());
        }
        let (excluded, expires) = match proof {
            CreationProof::Waiting => return Ok(()),
            CreationProof::Gone(etag) => return self.defer_stale(doc, &etag),
            CreationProof::Current {
                etag,
                excluded,
                expires,
            } if etag == job.etag => (excluded, expires),
            _ => return Ok(()),
        };
        let authorized = || {
            self.check().is_ok()
                && self
                    .stock
                    .paired_parent_chain(doc, &job.parent, &excluded)
                    .as_ref()
                    == Some(&job.ancestors)
                && permit()
                && Instant::now() < expires
        };
        if !authorized() {
            return Ok(());
        }
        job.started = true;
        self.save(doc, &job)?;
        job.files
            .publish(&self.stock, doc, &job.parent, &stage, &excluded, authorized)?;
        self.finish(doc, job)
    }

    fn finish(&self, doc: &str, job: Job) -> io::Result<()> {
        if !job
            .files
            .is_fully_published(&self.stock, doc, &self.state.join(doc))
        {
            return Err(invalid("stock creation files changed"));
        }
        self.isolated.library.directory().sync_all()?;
        self.record_receipt(
            doc,
            &Receipt::Installed {
                etag: Some(job.etag),
                ancestors: job.ancestors,
                pages: job.pages,
            },
        )?;
        self.remove(doc)
    }

    pub(crate) fn owns_capture(&self, doc: &str, page: &str, digest: &str, context: &str) -> bool {
        let (ancestors, pages) = match self.receipt(doc).ok().flatten() {
            Some(Receipt::Installed { ancestors, pages, .. }) => (ancestors, pages),
            Some(Receipt::Occupied) => return false,
            None => match self.job(doc).ok().flatten() {
                Some(job) if job.started => (job.ancestors, job.pages),
                _ => return false,
            },
        };
        let mut ancestors = ancestors;
        ancestors.sort_unstable();
        let header = if ancestors.is_empty() {
            "root".into()
        } else {
            ancestors.join(",")
        };
        sha256_hex(header.as_bytes()) == context && pages.get(page).is_some_and(|sha| sha == digest)
    }

    fn ids(&self) -> io::Result<Vec<String>> {
        let mut ids = Vec::new();
        for entry in fs::read_dir(format!("/proc/self/fd/{}", self.directory.as_raw_fd()))? {
            let name = entry?.file_name();
            if let Some(doc) = name.to_str().filter(|doc| uuid(doc)) {
                ids.push(doc.to_owned());
            }
        }
        Ok(ids)
    }

    fn job(&self, doc: &str) -> io::Result<Option<Job>> {
        if !uuid(doc) {
            return Err(invalid("invalid stock creation identity"));
        }
        let directory = match open_at(
            &self.directory,
            OsStr::new(doc),
            libc::O_RDONLY | libc::O_DIRECTORY,
        ) {
            Ok(directory) => directory,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        require_same_mount(&self.directory, &directory)?;
        read_json(&directory, "stock.json")
    }

    fn save(&self, doc: &str, job: &Job) -> io::Result<()> {
        atomic_write_durable(
            &self.pinned_state().join(doc).join("stock.json"),
            &serde_json::to_vec(job)?,
        )
    }

    fn receipt(&self, doc: &str) -> io::Result<Option<Receipt>> {
        if !uuid(doc) {
            return Err(invalid("invalid stock creation identity"));
        }
        read_json(&self.directory, &format!("receipt-{doc}"))
    }

    fn record_receipt(&self, doc: &str, receipt: &Receipt) -> io::Result<()> {
        atomic_write_durable(
            &self.pinned_state().join(format!("receipt-{doc}")),
            &serde_json::to_vec(receipt)?,
        )
    }

    fn remove(&self, doc: &str) -> io::Result<()> {
        fs::remove_dir_all(self.pinned_state().join(doc))?;
        self.directory.sync_all()
    }
}

fn next_after(mut ids: Vec<String>, after: Option<&str>) -> Option<String> {
    ids.sort_unstable();
    let index = after.map_or(0, |after| ids.partition_point(|id| id.as_str() <= after));
    ids.get(index).or_else(|| ids.first()).cloned()
}

fn read_json<T: serde::de::DeserializeOwned>(
    directory: &File,
    name: &str,
) -> io::Result<Option<T>> {
    const LIMIT: u64 = 2 << 20;
    match regular_file(directory, OsStr::new(name), LIMIT) {
        Ok(file) => {
            let mut bytes = Vec::new();
            file.take(LIMIT + 1).read_to_end(&mut bytes)?;
            if bytes.len() as u64 > LIMIT {
                return Err(invalid("stock creation record too large"));
            }
            Ok(Some(serde_json::from_slice(&bytes)?))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stock_broker::{library::StockLibrary, Isolation};

    #[test]
    fn stock_first_creation_replays_owned_parts_and_respects_folder_order_and_foreign_ids() {
        const FOLDER: &str = "11111111-1111-4111-a111-111111111111";
        const BOOK: &str = "22222222-2222-4222-a222-222222222222";
        const FOREIGN: &str = "33333333-3333-4333-a333-333333333333";
        const PAGE: &str = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        let stock = root.join("stock");
        let editor = root.join("editor");
        let state = root.join("state");
        for path in [&stock, &editor, &state] {
            private_directory(path).unwrap();
        }
        fs::write(stock.join(".tree"), b"stock index").unwrap();
        let config = root.join("cloud.json");
        fs::write(&config, b"fixture pairing").unwrap();
        let isolation = Arc::new(Isolation {
            library: StockLibrary::open(&stock, &editor).unwrap(),
            editor_wake: Box::new(|_, _| {}),
            cloud: None,
        });
        let queue = StockCreations::open(isolation, &state, &config, b"fixture pairing").unwrap();

        let folder = root.join("folder");
        let book = root.join("book");
        private_directory(&folder).unwrap();
        private_directory(&book).unwrap();
        fs::write(
            folder.join("metadata"),
            br#"{"type":"CollectionType","parent":""}"#,
        )
        .unwrap();
        fs::write(
            book.join("metadata"),
            format!(r#"{{"type":"DocumentType","parent":"{FOLDER}"}}"#),
        )
        .unwrap();
        fs::write(book.join("content"), b"catalogue").unwrap();
        fs::write(book.join("source"), b"PDF source").unwrap();
        fs::create_dir_all(book.join("book").join(PAGE)).unwrap();
        fs::write(book.join("book").join(format!("{PAGE}.rm")), b"native page").unwrap();
        fs::write(book.join("book").join(PAGE).join("image.png"), b"image").unwrap();
        let folder_files = StagedCreation::record(&folder, false, false).unwrap();
        let book_files = StagedCreation::record(&book, true, true).unwrap();
        let pages = BTreeMap::from([(PAGE.into(), sha256_hex(b"native page"))]);
        let ancestors = vec![FOLDER.to_owned()];
        let excluded = HashSet::new();
        let proof = || CreationProof::Current {
            etag: "offer".into(),
            excluded: excluded.clone(),
            expires: Instant::now() + std::time::Duration::from_secs(3),
        };
        assert!(queue
            .capture(
                BOOK,
                "offer",
                FOLDER,
                &ancestors,
                &pages,
                &book,
                &book_files
            )
            .unwrap());
        assert!(queue.ready(&excluded, |_| true).unwrap().is_empty());
        assert!(queue
            .capture(
                FOLDER,
                "offer",
                "",
                &[],
                &BTreeMap::new(),
                &folder,
                &folder_files
            )
            .unwrap());
        assert_eq!(queue.ready(&excluded, |_| true).unwrap(), [FOLDER, BOOK]);
        queue.apply(BOOK, proof(), &|| true).unwrap();
        assert!(!stock.join(BOOK).exists());
        assert_eq!(queue.installed_offer(FOLDER).unwrap(), None);
        queue.apply(FOLDER, proof(), &|| true).unwrap();
        assert_eq!(queue.installed_offer(FOLDER).unwrap().as_deref(), Some("offer"));

        let mut job = queue.job(BOOK).unwrap().unwrap();
        job.started = true;
        queue.save(BOOK, &job).unwrap();
        let content = stock.join(format!("{BOOK}.content"));
        assert!(job
            .files
            .publish(
                &queue.stock,
                BOOK,
                FOLDER,
                &queue.state.join(BOOK),
                &excluded,
                || !content.exists()
            )
            .is_err());
        assert!(stock.join(BOOK).exists());
        let new_config = root.join("moved").join("cloud.json");
        private_directory(new_config.parent().unwrap()).unwrap();
        fs::write(&new_config, b"new pairing").unwrap();
        StockCreations::recover_before_start(
            &queue.isolated,
            &state,
            &new_config,
            b"new pairing",
            &|| true,
        )
        .unwrap();
        assert!(!stock.join(BOOK).exists());

        let foreign = stock.join(format!("{FOREIGN}.metadata"));
        fs::write(&foreign, b"foreign notebook").unwrap();
        assert!(queue
            .capture(
                FOREIGN,
                "offer",
                FOLDER,
                &ancestors,
                &pages,
                &book,
                &book_files
            )
            .unwrap());
        queue.apply(FOREIGN, proof(), &|| true).unwrap();
        queue.recover(&|| true).unwrap();
        assert_eq!(fs::read(foreign).unwrap(), b"foreign notebook");
        assert!(matches!(
            queue.receipt(FOREIGN).unwrap(),
            Some(Receipt::Occupied)
        ));

        queue.apply(BOOK, proof(), &|| true).unwrap();
        assert!(queue.ready(&excluded, |_| true).unwrap().is_empty());
        assert_eq!(
            fs::read(stock.join(BOOK).join(PAGE).join("image.png")).unwrap(),
            b"image"
        );
        assert_eq!(
            fs::read(stock.join(format!("{BOOK}.pdf"))).unwrap(),
            b"PDF source"
        );
        assert!(queue.owns_capture(BOOK, PAGE, &pages[PAGE], &sha256_hex(FOLDER.as_bytes())));
        fs::write(
            book.join("book").join(format!("{PAGE}.rm")),
            b"new editor data",
        )
        .unwrap();
        assert_eq!(
            fs::read(stock.join(BOOK).join(format!("{PAGE}.rm"))).unwrap(),
            b"native page"
        );
        assert_eq!(fs::read(stock.join(".tree")).unwrap(), b"stock index");
    }
}
