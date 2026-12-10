//! Opt-in publication of an existing, asset-free notebook page. The observer
//! remains responsible for retaining native versions that do not match the relay.
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use zbus::Connection;

use crate::{
    cloud::CloudConfig,
    native_capture::open_separate_capture_directory,
    native_lock::EntryGuard,
    stock_intake::{uuid, PairedHead, StockIntake},
    stock_observer::{observe_page, ordinary_discovery_page, ObservedPage},
    store::{atomic_write_durable, sha256_hex, sync_directory, FileStamp},
};

type Error = Box<dyn std::error::Error + Send + Sync>;
const MAX_PAGE: u64 = 32 << 20;
const MAX_RETAINED: u64 = 128 << 20;

#[derive(Serialize, Deserialize)]
struct Pending {
    authority: String,
    revision: String,
    parents: String,
    before: String,
    before_generation: String,
    after: String,
}

impl Pending {
    fn matches_scope(&self, native: &ObservedPage, head: &PairedHead) -> bool {
        self.parents == native.parents && self.authority == head.authority
    }

    fn allows_retry(&self, native: &ObservedPage, digest: &str, head: &PairedHead) -> bool {
        self.matches_scope(native, head)
            && (self.revision != head.revision || self.after == sha256_hex(&head.bytes))
            // The native branch may have reached these exact bytes either by
            // our rename or by another writer. Both provide the same base;
            // neither proves that the editor has loaded it.
            && ((digest == self.before && native.stamp.lock_token() == self.before_generation)
                || digest == self.after)
    }
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
struct Basis {
    authority: String,
    revision: String,
    parents: String,
    digest: String,
    generation: String,
}

pub(crate) struct PageWriter {
    library: PathBuf,
    library_handle: File,
    doc: String,
    page: String,
    config: PathBuf,
    pairing: Vec<u8>,
    helper: PathBuf,
    root: PathBuf,
    root_handle: File,
    _owner: File,
    reloaded: Option<FileStamp>,
}

impl PageWriter {
    fn open_with_helper(
        library: &Path,
        config: &Path,
        doc: &str,
        page: &str,
        helper: &Path,
    ) -> Result<Self, Error> {
        if !uuid(doc) || !uuid(page) {
            return Err("invalid paired page IDs".into());
        }
        let helper_meta = fs::symlink_metadata(helper)?;
        if !helper_meta.is_file() || helper_meta.uid() != 0 || helper_meta.mode() & 0o022 != 0 {
            return Err("untrusted native lock helper".into());
        }
        let parent = config.parent().ok_or("missing pairing directory")?;
        let _parent = open_separate_capture_directory(parent, library)?;
        let library_handle = File::open(library)?;
        let meta = library_handle.metadata()?;
        let pairing = fs::read(config)?;
        let relay = reqwest::Url::parse(&serde_json::from_slice::<CloudConfig>(&pairing)?.url)?;
        if !matches!(relay.host_str(), Some("127.0.0.1" | "[::1]")) {
            return Err("paired writer requires a disposable loopback relay".into());
        }
        let scope = sha256_hex(&serde_json::to_vec(&[
            &pairing,
            &doc.as_bytes().to_vec(),
            &page.as_bytes().to_vec(),
        ])?);
        let root = parent.join(format!("paired-page-{scope}-{}-{}", meta.dev(), meta.ino()));
        match fs::DirBuilder::new().mode(0o700).create(&root) {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
            Err(error) => return Err(error.into()),
        }
        sync_directory(parent)?;
        let root_handle = open_separate_capture_directory(&root, library)?;
        let root_meta = root_handle.metadata()?;
        if root_meta.uid() != 0 || root_meta.mode() & 0o077 != 0 {
            return Err("paired recovery state must be private".into());
        }
        let owner = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(root.join("owner"))?;
        if !owner.metadata()?.is_file()
            || unsafe {
                libc::flock(
                    std::os::fd::AsRawFd::as_raw_fd(&owner),
                    libc::LOCK_EX | libc::LOCK_NB,
                )
            } != 0
        {
            return Err("paired page already has a writer".into());
        }
        Ok(Self {
            library: library.to_owned(),
            library_handle,
            doc: doc.to_owned(),
            page: page.to_owned(),
            config: config.to_owned(),
            pairing,
            helper: helper.to_owned(),
            root,
            root_handle,
            _owner: owner,
            reloaded: None,
        })
    }

    fn same_pairing(&self) -> bool {
        let still_attached = |handle: &File, path: &Path| {
            handle
                .metadata()
                .ok()
                .zip(fs::symlink_metadata(path).ok())
                .is_some_and(|(a, b)| b.is_dir() && (a.dev(), a.ino()) == (b.dev(), b.ino()))
        };
        fs::read(&self.config).is_ok_and(|bytes| bytes == self.pairing)
            && still_attached(&self.library_handle, &self.library)
            && still_attached(&self.root_handle, &self.root)
    }

    fn record<T: serde::de::DeserializeOwned>(&self, name: &str) -> Result<Option<T>, Error> {
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(self.root.join(name))
        {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let meta = file.metadata()?;
        if !meta.is_file() || meta.len() > 4096 {
            return Err("invalid pending paired page".into());
        }
        Ok(Some(serde_json::from_reader(file.take(4097))?))
    }

    fn pending(&self) -> Result<Option<Pending>, Error> {
        let Some(pending) = self.record::<Pending>("pending.json")? else {
            return Ok(None);
        };
        if !crate::recovery::is_digest(&pending.before)
            || !crate::recovery::is_digest(&pending.after)
        {
            return Err("invalid pending paired page digests".into());
        }
        Ok(Some(pending))
    }

    fn remember_basis(
        &self,
        native: &ObservedPage,
        head: &PairedHead,
        digest: String,
    ) -> Result<(), Error> {
        let entry = Basis {
            authority: head.authority.clone(),
            revision: head.revision.clone(),
            parents: native.parents.clone(),
            digest,
            generation: native.stamp.lock_token(),
        };
        if self.record::<Basis>("basis.json")?.as_ref() != Some(&entry) {
            atomic_write_durable(&self.root.join("basis.json"), &serde_json::to_vec(&entry)?)?;
        }
        Ok(())
    }

    fn retain(&self, digest: &str, bytes: &[u8]) -> Result<(), Error> {
        let final_path = self.root.join(format!("{digest}.rm"));
        match fs::symlink_metadata(&final_path) {
            Ok(meta) if meta.is_file() && meta.len() <= MAX_PAGE => {
                return if fs::read(final_path)? == bytes {
                    Ok(())
                } else {
                    Err("retained page digest collision".into())
                }
            }
            Ok(_) => return Err("invalid retained page".into()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.into()),
        }
        let mut used = bytes.len() as u64;
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            if entry.path().extension().is_some_and(|ext| ext == "rm") {
                used = used.saturating_add(entry.metadata()?.len());
            }
        }
        if used > MAX_RETAINED {
            return Err("paired page recovery storage is full".into());
        }
        atomic_write_durable(&final_path, bytes)?;
        Ok(())
    }

    fn observe(&self) -> io::Result<Option<ObservedPage>> {
        observe_page(&self.library, &self.doc, &self.page)
    }

    async fn install(
        &self,
        client: &StockIntake,
        before: &ObservedPage,
        head: &PairedHead,
        before_sha: &str,
        next_sha: &str,
    ) -> Result<bool, Error> {
        let directory = self.library.join(&self.doc);
        let mut guard =
            EntryGuard::acquire_for_write(&self.helper, &self.doc, Some((&directory, &self.page)))
                .await?;
        let Some(under_lock) = self.observe()? else {
            return Ok(false);
        };
        if under_lock.scope != before.scope
            || under_lock.stamp != before.stamp
            || under_lock.bytes != before.bytes
            || !self.same_pairing()
        {
            return Ok(false);
        }
        let confirmed = client
            .paired_head(&self.doc, &self.page, &under_lock.parents)
            .await?;
        if confirmed.authority != head.authority
            || confirmed.revision != head.revision
            || confirmed.bytes != head.bytes
        {
            return Ok(false);
        }
        self.retain(before_sha, &before.bytes)?;
        self.retain(next_sha, &head.bytes)?;
        let mut stage = tempfile::Builder::new()
            .prefix(".weft-page-")
            .rand_bytes(12)
            .tempfile_in(&directory)?;
        let original = fs::symlink_metadata(directory.join(format!("{}.rm", self.page)))?;
        if FileStamp::from_metadata(&original).as_ref() != Some(&before.stamp) {
            return Ok(false);
        }
        stage.as_file().set_permissions(original.permissions())?;
        stage.write_all(&head.bytes)?;
        stage.as_file().sync_all()?;
        let stamp = FileStamp::from_metadata(&stage.as_file().metadata()?)
            .ok_or("missing staged generation")?;
        let intent = Pending {
            authority: head.authority.clone(),
            revision: head.revision.clone(),
            parents: before.parents.clone(),
            before: before_sha.to_owned(),
            before_generation: before.stamp.lock_token(),
            after: next_sha.to_owned(),
        };
        atomic_write_durable(
            &self.root.join("pending.json"),
            &serde_json::to_vec(&intent)?,
        )?;
        if !self.same_pairing()
            || self.observe()?.is_none_or(|current| {
                current.stamp != before.stamp
                    || current.scope != before.scope
                    || current.bytes != before.bytes
            })
        {
            return Ok(false);
        }
        let name = stage
            .path()
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("invalid staged filename")?;
        guard
            .publish(name, &before.stamp.lock_token(), &stamp.lock_token())
            .await?;
        guard.release().await;
        Ok(true)
    }

    async fn step(&mut self, client: &StockIntake, front: &Connection) -> Result<(), Error> {
        if !self.same_pairing() {
            return Err("paired page configuration changed".into());
        }
        let Some(mut native) = self.observe()? else {
            return Ok(());
        };
        let head = client
            .paired_head(&self.doc, &self.page, &native.parents)
            .await?;
        if !self.same_pairing() || !ordinary_discovery_page(&head.bytes) {
            return Ok(());
        }
        let Some(current) = self.observe()? else {
            return Ok(());
        };
        if current.stamp != native.stamp
            || current.scope != native.scope
            || current.bytes != native.bytes
        {
            return Ok(());
        }
        let mut native_sha = sha256_hex(&native.bytes);
        let head_sha = sha256_hex(&head.bytes);
        let mut pending = self.pending()?;
        let basis = self.record::<Basis>("basis.json")?;
        if native_sha != head_sha
            && pending.as_ref().map_or_else(
                || {
                    basis.as_ref().is_some_and(|entry| {
                        entry.authority == head.authority
                            && entry.parents == native.parents
                            && entry.digest == native_sha
                            && entry.generation == native.stamp.lock_token()
                            && entry.revision != head.revision
                    })
                },
                |entry| entry.allows_retry(&native, &native_sha, &head),
            )
        {
            if !self
                .install(client, &native, &head, &native_sha, &head_sha)
                .await?
            {
                return Ok(());
            }
            let Some(after) = self.observe()? else {
                return Ok(());
            };
            if after.scope != native.scope {
                return Ok(());
            }
            native = after;
            native_sha = sha256_hex(&native.bytes);
            pending = self.pending()?;
        }
        if let Some(intent) = pending {
            // The page may have been saved again while the broker was down.
            // Resume only against a matching scoped relay head; keep divergent
            // captures for the ordinary stock observer to archive.
            if native_sha != intent.after
                || native_sha != head_sha
                || !intent.matches_scope(&native, &head)
            {
                return Ok(());
            }
            let confirmed = client
                .paired_head(&self.doc, &self.page, &native.parents)
                .await?;
            if confirmed.authority != head.authority
                || confirmed.revision != head.revision
                || confirmed.bytes != native.bytes
                || !self.same_pairing()
                || self.observe()?.is_none_or(|current| {
                    current.stamp != native.stamp
                        || current.scope != native.scope
                        || current.bytes != native.bytes
                })
            {
                return Ok(());
            }
            crate::stock_broker::refresh_paired_page(
                front,
                &self.doc,
                &self.page,
                self.reloaded.as_ref() != Some(&native.stamp),
            )
            .await?;
            let confirmed = client
                .paired_head(&self.doc, &self.page, &native.parents)
                .await?;
            if confirmed.authority != head.authority
                || confirmed.revision != head.revision
                || confirmed.bytes != native.bytes
                || !self.same_pairing()
                || self.observe()?.is_none_or(|current| {
                    current.stamp != native.stamp
                        || current.scope != native.scope
                        || current.bytes != native.bytes
                })
            {
                return Ok(());
            }
            self.reloaded = Some(native.stamp.clone());
            crate::stock_broker::request_paired_stock(front, &self.doc).await?;
            if !self.same_pairing()
                || self.observe()?.is_none_or(|current| {
                    current.scope != native.scope
                        || current.stamp != native.stamp
                        || current.bytes != native.bytes
                })
            {
                return Ok(());
            }
            self.remember_basis(&native, &head, head_sha)?;
            fs::remove_file(self.root.join("pending.json"))?;
            sync_directory(&self.root)?;
            self.reloaded = None;
        } else if native_sha == head_sha {
            self.remember_basis(&native, &head, head_sha)?;
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) async fn exercise_writer_on_scratch(front: &Connection) {
    use axum::{http::HeaderMap, response::IntoResponse, routing::get, Router};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    let doc = "33333333-3333-4333-a333-333333333333";
    let page = "44444444-4444-4444-a444-444444444444";
    let library = Path::new(crate::native_capture::LIVE_ROOT);
    let page_path = library.join(doc).join(format!("{page}.rm"));
    let base = fs::read(&page_path).unwrap();
    let intermediate = fs::read("/work/change-one.rm").unwrap();
    let latest = fs::read("/work/change-two.rm").unwrap();
    let requests = Arc::new(AtomicUsize::new(0));
    let reply = {
        let requests = requests.clone();
        let intermediate = intermediate.clone();
        let latest = latest.clone();
        move |headers: HeaderMap| {
            let update = requests.fetch_add(1, Ordering::SeqCst) > 1;
            let bytes = if update {
                latest.clone()
            } else {
                intermediate.clone()
            };
            async move {
                assert_eq!(headers["x-device-token"], "fixture");
                assert_eq!(headers["x-weft-stock-parents"], "root");
                (
                    [
                        ("x-weft-stock-scope", "parents-v2"),
                        ("x-weft-snapshot-authority", "fixture-epoch"),
                        ("x-rm-revision", if update { "ops:2+0" } else { "ops:1+0" }),
                    ],
                    bytes,
                )
                    .into_response()
            }
        }
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let relay = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new().route(
                "/api/documents/{doc}/pages/{page}/native-branch-v2",
                get(reply),
            ),
        )
        .await
        .unwrap();
    });
    let state = tempfile::tempdir_in("/work").unwrap();
    let config_path = state.path().join("cloud.json");
    fs::write(
        &config_path,
        serde_json::to_vec(&serde_json::json!({"url":url,"token":"fixture"})).unwrap(),
    )
    .unwrap();
    let client = StockIntake::isolated(&CloudConfig {
        url,
        token: "fixture".into(),
    })
    .unwrap();
    let open = || {
        PageWriter::open_with_helper(
            library,
            &config_path,
            doc,
            page,
            Path::new("/work/native-lock"),
        )
        .unwrap()
    };
    let writer = open();
    let original = writer.observe().unwrap().unwrap();
    let first = Pending {
        authority: "fixture-epoch".into(),
        revision: "ops:1+0".into(),
        parents: original.parents,
        before: sha256_hex(&base),
        before_generation: original.stamp.lock_token(),
        after: sha256_hex(&intermediate),
    };
    atomic_write_durable(
        &writer.root.join("pending.json"),
        &serde_json::to_vec(&first).unwrap(),
    )
    .unwrap();
    drop(writer);

    let mut restarted = open();
    restarted.step(&client, front).await.unwrap();
    assert_eq!(fs::read(&page_path).unwrap(), intermediate);
    assert!(restarted.pending().unwrap().is_some());
    drop(restarted);

    let mut restarted = open();
    restarted.step(&client, front).await.unwrap();
    assert_eq!(fs::read(&page_path).unwrap(), latest);
    assert!(restarted.pending().unwrap().is_none());
    for bytes in [base, intermediate, latest] {
        assert_eq!(
            fs::read(restarted.root.join(format!("{}.rm", sha256_hex(&bytes)))).unwrap(),
            bytes
        );
    }
    relay.abort();
}
