//! Publish an exact Weft ink revision to a notebook that stock already has.

use super::editor_saves::{Batch, EditorSaves};
use super::*;
use crate::native_capture::{free_bytes, STOCK_FREE_RESERVE};
use crate::stock_broker::{EditorProcess, PageNotifications, StockInstallPermit};
use crate::stock_observer::{paired_asset_free_page, paired_ink_scope};
use crate::store::{atomic_write_durable, sha256_hex, FileStamp, StockIndexedPage};
use std::{
    fs::{File, OpenOptions},
    os::unix::fs::OpenOptionsExt,
};

#[derive(Deserialize, Serialize)]
struct Publication {
    scope: String,
    base: NativeBasis,
    preimage: FileStamp,
    target: NativeBasis,
    pending_install: bool,
    editor_notified: bool,
    stock_requested: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stock_indexed: Option<StockIndexedPage>,
}

struct ArmedSave {
    scope: String,
    publication: NativeBasis,
    directory: PathBuf,
}

#[derive(Serialize)]
struct RetainedSave<'a> {
    // The publication that armed this watch. A later close event does not
    // prove that the editor based its save on those bytes.
    paired_revision: &'a NativeBasis,
    sha256: &'a str,
    named_generation: Option<&'a FileStamp>,
}

pub(super) struct Publisher<'a> {
    config_path: &'a Path,
    config_bytes: &'a [u8],
    previous: Option<CloudState>,
    notifications: &'a PageNotifications,
    done: HashMap<String, (String, String)>,
    // Only observe transitions from writes made in this broker session.
    index_before_write: HashMap<String, (NativeBasis, StockIndexedPage)>,
    saves: Option<EditorSaves>,
    armed: HashMap<String, ArmedSave>,
    editor: Option<EditorProcess>,
    after: Option<String>,
}

impl<'a> Publisher<'a> {
    pub(super) fn new(
        config_path: &'a Path,
        config_bytes: &'a [u8],
        previous_identity: String,
        notifications: &'a PageNotifications,
    ) -> Self {
        let previous = read_json::<CloudState>(
            &config_path.with_file_name("cloud-state.json"),
            RECOVERY_RESPONSE_LIMIT,
        )
        .ok()
        .flatten()
        .filter(|state| state.cloud_identity == previous_identity);
        Self {
            config_path,
            config_bytes,
            previous,
            notifications,
            done: HashMap::new(),
            index_before_write: HashMap::new(),
            saves: EditorSaves::new().ok(),
            armed: HashMap::new(),
            editor: None,
            after: None,
        }
    }

    pub(super) async fn advance(
        &mut self,
        store: &Store,
        client: &reqwest::Client,
        config: &CloudConfig,
        cloud: &mut CloudState,
    ) {
        let Some(ready) = self.notifications.ready().await else {
            return;
        };
        self.editor = Some(ready.editor);
        let mut pages = cloud
            .protected
            .keys()
            .filter(|key| self.done.get(*key) != cloud.protected.get(*key))
            .cloned()
            .collect::<Vec<_>>();
        pages.sort_unstable();
        let start = self.after.as_ref().map_or(0, |after| {
            pages.partition_point(|key| key <= after) % pages.len().max(1)
        });
        let deadline = tokio::time::Instant::now() + RECOVERY_TIMEOUT;
        for key in pages.iter().cycle().skip(start).take(pages.len()).take(8) {
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            self.after = Some(key.clone());
            let Some((doc, page)) = key.split_once('/') else {
                continue;
            };
            let Some(dir) = recovery_dir(cloud, doc, page) else {
                continue;
            };
            let Some(marker) = cloud.protected.get(key) else {
                continue;
            };
            let Some(checkpoint) = recovery::load(&dir).filter(|saved| {
                saved.head.revision == marker.0 && saved.asset_revision == marker.1
            }) else {
                continue;
            };
            let Some(budget) = cloud.recovery_budget.as_mut() else {
                continue;
            };
            match self
                .publish(
                    store,
                    client,
                    config,
                    &cloud.exclusions,
                    key,
                    doc,
                    page,
                    &dir,
                    checkpoint,
                    budget,
                    deadline,
                    ready.install.as_ref(),
                )
                .await
            {
                Ok(true) => {
                    self.done.insert(key.clone(), marker.clone());
                }
                Ok(false) => (),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => (),
                Err(error) => eprintln!("paired publication {key}: {error}"),
            }
        }
    }

    fn same_pairing(&self) -> bool {
        self.notifications.is_live()
            && fs::read(self.config_path).is_ok_and(|bytes| bytes == self.config_bytes)
    }

    fn imported_base(&self, key: &str, local: &str) -> Option<NativeBasis> {
        let state = self.previous.as_ref()?;
        let basis = state.accepted_native.get(key)?;
        if basis.sha256 != local
            || state.revisions.get(key) != Some(&basis.revision)
            || state.pushed.get(key) != Some(&basis.sha256)
            || asset_install::Intents::has_saved_page_intent(
                &self.config_path.with_file_name("cloud-state.json"),
                &state.cloud_identity,
                key,
            )
            .ok()?
        {
            return None;
        }
        Some(basis.clone())
    }

    async fn publish(
        &mut self,
        store: &Store,
        client: &reqwest::Client,
        config: &CloudConfig,
        excluded: &[String],
        key: &str,
        doc: &str,
        page: &str,
        dir: &Path,
        checkpoint: recovery::Checkpoint,
        budget: &mut recovery::Budget,
        deadline: tokio::time::Instant,
        permit: Option<&StockInstallPermit>,
    ) -> io::Result<bool> {
        let supported = asset_free(&checkpoint.head, &checkpoint.asset_revision);
        let journal = dir.join("paired-publication.json");
        let mut saved = read_json::<Publication>(&journal, 4096)?;
        if !supported && !saved.as_ref().is_some_and(|record| record.pending_install) {
            return Ok(true);
        }
        let scope = || paired_ink_scope(&store.xochitl_dir, doc, page, excluded);
        let Some(parents) = scope() else {
            return Ok(false);
        };
        let (before, generation) = store.read_paired_page(doc, page)?;
        let local = sha256_hex(&before);
        let target = NativeBasis {
            revision: checkpoint.head.revision.clone(),
            sha256: checkpoint.head.native_sha256.clone(),
        };
        if saved.as_ref().is_some_and(|record| record.scope != parents) {
            return Ok(false);
        }
        if let Some(record) = saved.as_mut().filter(|record| record.pending_install) {
            if let Some((written, previous)) = self.index_before_write.get(key) {
                if written == &record.target && local == record.target.sha256 && self.same_pairing()
                {
                    if let Ok(Some(indexed)) =
                        store.observe_stock_index(doc, page, &local, previous).await
                    {
                        if self.same_pairing() && scope().as_ref() == Some(&record.scope) {
                            // This proves only that the native page and stock index agree.
                            record.stock_indexed = Some(indexed);
                            save_record(&journal, record)?;
                            self.index_before_write.remove(key);
                        }
                    }
                } else {
                    self.index_before_write.remove(key);
                }
            }
        }
        if let Some(record) = saved.as_ref().filter(|record| record.pending_install) {
            if local == record.target.sha256 {
                if !paired_asset_free_page(&before) {
                    return Ok(false);
                }
                let target_is_current = record.target == target;
                let notified = self
                    .notify(store, doc, page, &journal, saved.unwrap(), scope)
                    .await?;
                return Ok(notified
                    && (target_is_current || !supported)
                    && !self.index_before_write.contains_key(key));
            }
            // A journal can reach disk even if the final rename never happened.
            // Reuse its retained base only while the original inode is unchanged.
            if record.base.sha256 != local
                || record.preimage != generation
                || record.editor_notified
                || record.stock_requested
                || record.stock_indexed.is_some()
            {
                return Ok(false);
            }
        }
        if !supported {
            return Ok(true);
        }
        if local == target.sha256 {
            // A byte-identical relay checkpoint supplies a common base. This
            // records no local install and sends no notification.
            let record = Publication {
                scope: parents,
                base: target.clone(),
                preimage: generation,
                target,
                pending_install: false,
                editor_notified: true,
                stock_requested: true,
                stock_indexed: None,
            };
            if self.same_pairing() {
                save_record(&journal, &record)?;
            }
            return Ok(true);
        }
        let Some(permit) = permit.filter(|permit| permit.is_current()) else {
            return Ok(false);
        };
        let base = match saved {
            Some(record) if !record.pending_install && record.target.sha256 == local => {
                Some(record.target)
            }
            Some(record) if record.base.sha256 == local && record.preimage == generation => {
                Some(record.base)
            }
            None => self.imported_base(key, &local),
            _ => None, // A native save or stock transfer produced different bytes.
        };
        let Some(base) = base else { return Ok(false) };
        if target.revision == base.revision
            || regressed_revision(Some(&base.revision), &target.revision)
        {
            return Ok(false);
        }
        let Some(incoming) = recovery::read_verified_native(dir, &checkpoint) else {
            return Ok(false);
        };
        if !paired_asset_free_page(&before) || !paired_asset_free_page(&incoming) {
            return Ok(true);
        }
        let confirmation = deadline.checked_duration_since(tokio::time::Instant::now());
        let Some(timeout) = confirmation else {
            return Ok(false);
        };
        if !confirm_target(client, config, doc, page, &base, &target, timeout).await {
            return Ok(false);
        }
        let mut index_before = store
            .stock_index_page(doc, page)
            .ok()
            .flatten()
            .filter(|indexed| hex::encode(indexed.sha256) == local);
        let record = Publication {
            scope: parents,
            base,
            preimage: generation,
            target,
            pending_install: true,
            editor_notified: false,
            stock_requested: false,
            stock_indexed: None,
        };
        let native_directory = store.xochitl_dir.join(doc);
        let watched = match &mut self.saves {
            Some(saves) => match saves.watch(&native_directory) {
                Ok(()) => true,
                Err(error) => {
                    eprintln!("paired editor saves: {error}");
                    false
                }
            },
            None => false,
        };
        let authorize = || {
            if scope().as_ref() == Some(&record.scope) && self.same_pairing() && permit.is_current()
            {
                Ok(())
            } else {
                Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "paired scope changed before publication",
                ))
            }
        };
        let result = store
            .write_paired_page(
                doc,
                page,
                &local,
                &incoming,
                |stamp| {
                    authorize()?;
                    if *stamp != record.preimage {
                        return Err(io::Error::new(
                            io::ErrorKind::WouldBlock,
                            "paired page changed before publication",
                        ));
                    }
                    budget.write(dir, (before.len() + incoming.len() + 4096) as u64, || {
                        retain(dir, &record.base.sha256, &before)?;
                        retain(dir, &record.target.sha256, &incoming)?;
                        save_record(&journal, &record)
                    })?;
                    index_before = index_before
                        .take()
                        .filter(|indexed| store.stock_index_still_named(indexed));
                    Ok(())
                },
                authorize,
            )
            .await
            .map_err(|error| match error {
                WriteError::Io(error) => error,
                WriteError::StaleRevision { .. } => io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "paired page changed before write",
                ),
            });
        if watched {
            if result.is_ok() {
                self.armed.insert(
                    key.to_owned(),
                    ArmedSave {
                        scope: record.scope.clone(),
                        publication: record.target.clone(),
                        directory: dir.to_owned(),
                    },
                );
            } else if !self
                .armed
                .keys()
                .any(|key| key.split_once('/').is_some_and(|(id, _)| id == doc))
            {
                if let Some(saves) = &mut self.saves {
                    let _ = saves.unwatch(&native_directory);
                }
            }
        }
        result?;
        if let Some(index_before) = index_before {
            self.index_before_write
                .insert(key.to_owned(), (record.target.clone(), index_before));
        }
        let notified = self
            .notify(store, doc, page, &journal, record, scope)
            .await?;
        Ok(notified && !self.index_before_write.contains_key(key))
    }

    async fn notify(
        &self,
        store: &Store,
        doc: &str,
        page: &str,
        journal: &Path,
        mut record: Publication,
        scope: impl Fn() -> Option<String>,
    ) -> io::Result<bool> {
        if record.editor_notified && record.stock_requested {
            return Ok(true);
        }
        let current = || {
            self.same_pairing()
                && scope().as_ref() == Some(&record.scope)
                && store
                    .read_paired_page(doc, page)
                    .is_ok_and(|(bytes, _)| sha256_hex(&bytes) == record.target.sha256)
        };
        if !current()
            || self.notifications.ready().await.is_none()
            || store
                .certify_paired_page(doc, page, &record.target.sha256)
                .await
                .is_err()
            || !current()
        {
            return Ok(false);
        }
        if !record.editor_notified {
            if !matches!(
                tokio::time::timeout(Duration::from_secs(2), self.notifications.editor(doc, page))
                    .await,
                Ok(Ok(()))
            ) {
                return Ok(false);
            }
            record.editor_notified = true;
            save_record(journal, &record)?;
        }
        if !record.stock_requested
            && current()
            && matches!(
                tokio::time::timeout(Duration::from_secs(3), self.notifications.stock(doc)).await,
                Ok(Ok(()))
            )
        {
            record.stock_requested = true;
            save_record(journal, &record)?;
        }
        Ok(record.stock_requested)
    }

    pub(super) fn retain_editor_saves(
        &mut self,
        store: &Store,
        boundary: &File,
        cloud: &mut CloudState,
        batch: io::Result<Batch>,
    ) {
        let Some(mut saves) = self.saves.take() else {
            return;
        };
        let Some(editor) = self.editor else {
            self.saves = Some(saves);
            return;
        };
        let Some(budget) = cloud.recovery_budget.as_mut() else {
            self.saves = Some(saves);
            return;
        };
        let mut completed = Vec::new();
        let result = batch.map(|batch| {
            saves.captures(
                batch,
                |pid| editor.wrote_event(pid),
                |doc, page| self.armed.contains_key(&format!("{doc}/{page}")),
                |save| {
                    let key = format!("{}/{}", save.doc, save.page);
                    let Some(armed) = self.armed.get(&key) else {
                        return Ok(());
                    };
                    if !self.same_pairing() {
                        return Ok(());
                    }
                    let digest = sha256_hex(&save.bytes);
                    if digest == armed.publication.sha256 {
                        return Ok(());
                    }
                    let journal = armed.directory.join(format!("editor-save-{digest}.json"));
                    if journal.try_exists()? {
                        let retained = armed.directory.join(format!("paired-{digest}.rm"));
                        return match retained_page_present(&retained, &save.bytes)? {
                            true => Ok(()),
                            false => {
                                Err(io::Error::other("editor save journal has no retained page"))
                            }
                        };
                    }
                    let named_generation = save.named_generation.as_ref().filter(|_| {
                        paired_ink_scope(
                            &store.xochitl_dir,
                            &save.doc,
                            &save.page,
                            &cloud.exclusions,
                        )
                        .as_ref()
                            == Some(&armed.scope)
                            && paired_asset_free_page(&save.bytes)
                    });
                    let saved = serde_json::to_vec(&RetainedSave {
                        paired_revision: &armed.publication,
                        sha256: &digest,
                        named_generation,
                    })?;
                    let bytes = (save.bytes.len() + 4096) as u64;
                    if free_bytes(boundary)? <= STOCK_FREE_RESERVE.saturating_add(bytes) {
                        return Err(io::Error::other(
                            "insufficient space for retained editor save",
                        ));
                    }
                    budget.write(&armed.directory, bytes, || {
                        retain(&armed.directory, &digest, &save.bytes)?;
                        atomic_write_durable(&journal, &saved)
                    })?;
                    if named_generation.is_some() {
                        completed.push((key, save.doc));
                    }
                    Ok(())
                },
            )
        });
        match result {
            Ok(gap) => {
                if gap {
                    eprintln!("paired editor saves: capture gap");
                }
                for (key, doc) in completed {
                    self.armed.remove(&key);
                    if !self
                        .armed
                        .keys()
                        .any(|key| key.split_once('/').is_some_and(|(id, _)| id == doc))
                    {
                        let _ = saves.unwatch(&store.xochitl_dir.join(doc));
                    }
                }
                self.saves = Some(saves);
            }
            Err(error) => {
                self.armed.clear();
                self.saves = EditorSaves::new().ok();
                eprintln!("paired editor saves: {error}");
            }
        }
    }
}

pub(super) async fn next_editor_saves(publisher: Option<&Publisher<'_>>) -> io::Result<Batch> {
    match publisher.and_then(|publisher| publisher.saves.as_ref()) {
        Some(saves) => saves.next().await,
        None => std::future::pending().await,
    }
}

fn asset_free(head: &recovery::Head, asset_revision: &str) -> bool {
    asset_revision.is_empty()
        && head.assets.is_empty()
        && head
            .overlay
            .get("shapes")
            .and_then(|v| v.as_array())
            .is_some_and(Vec::is_empty)
}

async fn confirm_target(
    client: &reqwest::Client,
    config: &CloudConfig,
    doc: &str,
    page: &str,
    base: &NativeBasis,
    target: &NativeBasis,
    timeout: Duration,
) -> bool {
    let request = client
        .get(format!(
            "{}/api/documents/{doc}/pages/{page}/rm",
            config.url
        ))
        .header("x-device-token", &config.token)
        .header(PAIRED_INBOX, "1")
        .header("x-weft-recovery", "1")
        .header("x-weft-native-sha256", &target.sha256)
        .header("x-base-revision", &base.revision)
        .header("x-weft-native-base-sha256", &base.sha256)
        .timeout(timeout);
    let Ok(response) = request.send().await else {
        return false;
    };
    if !response.status().is_success()
        || ![PAIRED_INBOX, NATIVE_BASE_VERIFIED].iter().all(|key| {
            response
                .headers()
                .get(*key)
                .is_some_and(|value| value == "1")
        })
    {
        return false;
    }
    bounded_json::<recovery::Response>(response, RECOVERY_RESPONSE_LIMIT)
        .await
        .is_some_and(|head| {
            head.head.revision == target.revision
                && head.head.native_sha256 == target.sha256
                && head.missing_assets.is_empty()
                && asset_free(&head.head, &head.asset_revision)
        })
}

fn retain(dir: &Path, sha: &str, bytes: &[u8]) -> io::Result<()> {
    let file = dir.join(format!("paired-{sha}.rm"));
    if retained_page_present(&file, bytes)? {
        return Ok(());
    }
    atomic_write_durable(&file, bytes)
}

fn retained_page_present(file: &Path, bytes: &[u8]) -> io::Result<bool> {
    match fs::symlink_metadata(file) {
        Ok(meta)
            if meta.is_file() && meta.len() == bytes.len() as u64 && fs::read(file)? == bytes =>
        {
            Ok(true)
        }
        Ok(_) => Err(io::Error::other("retained paired page differs")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn save_record(path: &Path, record: &Publication) -> io::Result<()> {
    atomic_write_durable(path, &serde_json::to_vec(record)?)
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path, limit: usize) -> io::Result<Option<T>> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > limit as u64 {
        return Err(io::Error::other("invalid paired state file"));
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(io::Error::other("paired state exceeds its size limit"));
    }
    Ok(Some(serde_json::from_slice(&bytes)?))
}

#[cfg(test)]
pub(crate) async fn test_publish(
    store: &Store,
    notifications: &PageNotifications,
    editor: &zbus::Connection,
    doc: &str,
    page: &str,
    before: &[u8],
    target: &[u8],
) {
    use axum::{http::HeaderMap, routing::get, Json, Router};
    use futures_util::StreamExt;
    use std::sync::atomic::{AtomicU8, Ordering};

    let old = sha256_hex(before);
    let new = sha256_hex(target);
    let base_sha = old.clone();
    let target_sha = new.clone();
    let current = Arc::new(AtomicU8::new(0));
    let correct = current.clone();
    let (revoked, sign_out) = StockInstallPermit::fixture();
    let sign_out = Arc::new(sign_out);
    let relay = Router::new().route("/api/documents/{doc}/pages/{page}/rm", get(move |headers: HeaderMap| async move {
        assert_eq!(headers["x-base-revision"], "ops:1+1");
        assert_eq!(headers["x-weft-native-base-sha256"], base_sha);
        assert_eq!(headers["x-weft-native-sha256"], target_sha);
        let phase = correct.load(Ordering::Relaxed);
        if phase == 1 { sign_out(); }
        let revision = if phase != 0 { "ops:2+1" } else { "ops:3+1" };
        ([(PAIRED_INBOX, "1"), (NATIVE_BASE_VERIFIED, "1")], Json(serde_json::json!({
            "revision": revision, "snapshotSeq": 1, "opSeq": 2, "assetRevision": "", "assets": [],
            "nativeSha256": target_sha, "nativeBase64": null, "overlay": {"shapes": []},
        })))
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = CloudConfig {
        url: format!("http://{}", listener.local_addr().unwrap()),
        token: "fixture".into(),
    };
    let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
    let scratch = tempfile::tempdir_in("/work").unwrap();
    let config_path = scratch.path().join("cloud.json");
    let config_bytes =
        serde_json::to_vec(&serde_json::json!({"url": config.url, "token": config.token})).unwrap();
    fs::write(&config_path, &config_bytes).unwrap();
    let key = format!("{doc}/{page}");
    let identity = cloud_identity(&config);
    let mut previous = CloudState {
        cloud_identity: identity.clone(),
        ..CloudState::default()
    };
    previous.remember_native(&key, "ops:1+1".into(), Some(old.clone()));
    previous.pushed.insert(key.clone(), old.clone());
    fs::write(
        config_path.with_file_name("cloud-state.json"),
        serde_json::to_vec(&previous).unwrap(),
    )
    .unwrap();
    let mut publisher = Publisher::new(&config_path, &config_bytes, identity, notifications);
    let checkpoint = || recovery::Checkpoint {
        version: 1,
        etag: "fixture".into(),
        asset_revision: String::new(),
        head: recovery::Head {
            revision: "ops:2+1".into(),
            snapshot_seq: 1,
            op_seq: 2,
            native_sha256: new.clone(),
            overlay: serde_json::json!({"shapes": []}),
            assets: Vec::new(),
        },
    };
    let base = scratch.path().join("inbox");
    let dir = base.join(doc).join(page);
    let mut budget = recovery::Budget::open(&base).unwrap();
    recovery::commit(
        &dir,
        scratch.path(),
        checkpoint(),
        target,
        Some(&mut budget),
    )
    .unwrap();
    let client = reqwest::Client::new();
    store.write_stock_index_fixture(doc, page, before);
    // Recover a journal that was persisted before its write reached the page.
    retain(&dir, &old, before).unwrap();
    let interrupted = fs::read("/work/baseline.rm").unwrap();
    let interrupted_sha = sha256_hex(&interrupted);
    assert_ne!(interrupted_sha, new);
    retain(&dir, &interrupted_sha, &interrupted).unwrap();
    save_record(
        &dir.join("paired-publication.json"),
        &Publication {
            scope: "root".into(),
            base: NativeBasis {
                revision: "ops:1+1".into(),
                sha256: old.clone(),
            },
            preimage: store.read_paired_page(doc, page).unwrap().1,
            target: NativeBasis {
                revision: "ops:1+2".into(),
                sha256: interrupted_sha.clone(),
            },
            pending_install: true,
            editor_notified: false,
            stock_requested: false,
            stock_indexed: None,
        },
    )
    .unwrap();
    let (authorized, _keep_authorized) = StockInstallPermit::fixture();
    for phase in [0, 1, 2] {
        current.store(phase, Ordering::Relaxed);
        let permit = if phase == 1 { &revoked } else { &authorized };
        let result = publisher
            .publish(
                store,
                &client,
                &config,
                &[],
                &key,
                doc,
                page,
                &dir,
                checkpoint(),
                &mut budget,
                tokio::time::Instant::now() + RECOVERY_TIMEOUT,
                Some(permit),
            )
            .await;
        if phase == 1 {
            assert!(matches!(result, Err(error) if error.kind() == io::ErrorKind::WouldBlock));
        } else {
            assert!(!result.unwrap());
        }
        assert_eq!(
            store.read_paired_page(doc, page).unwrap().0,
            if phase == 2 { target } else { before }
        );
    }
    assert_eq!(
        fs::read(dir.join(format!("paired-{interrupted_sha}.rm"))).unwrap(),
        interrupted
    );
    let pending = read_json::<Publication>(&dir.join("paired-publication.json"), 4096)
        .unwrap()
        .unwrap();
    assert_eq!(pending.base.sha256, old);
    assert_eq!(pending.target.sha256, new);
    assert!(!pending.editor_notified && !pending.stock_requested);
    assert!(pending.stock_indexed.is_none());
    assert_eq!(
        fs::read(dir.join(format!("paired-{old}.rm"))).unwrap(),
        before
    );
    assert_eq!(
        fs::read(dir.join(format!("paired-{new}.rm"))).unwrap(),
        target
    );
    let mut newer = checkpoint();
    newer.head.revision = "ops:3+1".into();
    newer.head.native_sha256 = old.clone();
    newer.head.overlay = serde_json::json!({"shapes": [{}]});
    recovery::commit(&dir, scratch.path(), newer, before, Some(&mut budget)).unwrap();
    let editor_proxy = zbus::Proxy::new(
        editor,
        "no.remarkable.sync",
        "/Synchronizer",
        "no.remarkable.sync.Synchronizer",
    )
    .await
    .unwrap();
    let mut reloads = editor_proxy
        .receive_signal("documentFinished")
        .await
        .unwrap();
    let logged_out = (false, Vec::<u8>::new(), ((0_i32,), String::new()));
    editor_proxy
        .call::<_, _, ()>("authTokenChanged", &(logged_out,))
        .await
        .unwrap();
    let ready = notifications.ready().await.unwrap();
    assert!(ready.install.is_none());
    publisher.editor = Some(ready.editor);
    for index_updated in [false, true] {
        if index_updated {
            store.write_stock_index_fixture(doc, page, target);
        }
        assert!(!publisher
            .publish(
                store,
                &client,
                &config,
                &[],
                &key,
                doc,
                page,
                &dir,
                recovery::load(&dir).unwrap(),
                &mut budget,
                tokio::time::Instant::now() + RECOVERY_TIMEOUT,
                None,
            )
            .await
            .unwrap());
        let next = tokio::time::timeout(Duration::from_millis(200), reloads.next()).await;
        if index_updated {
            assert!(next.is_err());
        } else {
            type Reload = ((Vec<u8>,), (Vec<Vec<u8>>,), (Vec<Vec<u8>>,));
            let (entry, paths, deleted): Reload =
                next.unwrap().unwrap().body().deserialize().unwrap();
            assert_eq!(entry.0, doc.as_bytes());
            assert_eq!(paths.0, [format!("{doc}/{page}.rm").into_bytes()]);
            assert!(deleted.0.is_empty());
        }
    }
    assert_eq!(store.read_paired_page(doc, page).unwrap().0, target);
    let pending = read_json::<Publication>(&dir.join("paired-publication.json"), 4096)
        .unwrap()
        .unwrap();
    assert_eq!(pending.target.sha256, new);
    assert!(pending.pending_install);
    assert!(pending.editor_notified && !pending.stock_requested);
    assert_eq!(hex::encode(pending.stock_indexed.unwrap().sha256), new);
    println!("Paired publication recovered an interrupted install and retried the installed page reload once after a newer head arrived");
    if std::env::var_os("WEFT_TEST_EDITOR_SAVES").is_some() {
        let native = store.xochitl_dir.join(doc).join(format!("{page}.rm"));
        let temp = native.with_extension("rm.tmp");
        let mut cloud = CloudState {
            recovery_budget: Some(budget),
            ..CloudState::default()
        };
        assert!(
            publisher.armed.contains_key(&key),
            "kernel watch was not armed"
        );
        let foreign = b"foreign fixture write";
        let status = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                "printf '%s' \"$1\" > \"$2\" && mv \"$2\" \"$3\"",
                "sh",
            ])
            .arg(std::str::from_utf8(foreign).unwrap())
            .arg(&temp)
            .arg(&native)
            .status()
            .unwrap();
        assert!(status.success());
        for save in [before, &interrupted] {
            fs::write(&temp, save).unwrap();
            fs::rename(&temp, &native).unwrap();
        }
        for _ in 0..8 {
            let batch = tokio::time::timeout(
                Duration::from_millis(250),
                next_editor_saves(Some(&publisher)),
            )
            .await;
            match batch {
                Ok(batch) => publisher.retain_editor_saves(
                    store,
                    &File::open(&base).unwrap(),
                    &mut cloud,
                    batch,
                ),
                Err(_) => break,
            }
            if dir.join(format!("editor-save-{old}.json")).is_file()
                && dir
                    .join(format!("editor-save-{interrupted_sha}.json"))
                    .is_file()
            {
                break;
            }
        }
        let saved = |sha: &str| {
            serde_json::from_slice::<serde_json::Value>(
                &fs::read(dir.join(format!("editor-save-{sha}.json"))).unwrap(),
            )
            .unwrap()
        };
        assert!(saved(&old)["named_generation"].is_null());
        assert!(saved(&interrupted_sha)["named_generation"].is_object());
        assert!(!dir
            .join(format!("editor-save-{}.json", sha256_hex(foreign)))
            .exists());
        assert_eq!(
            fs::read(dir.join(format!("paired-{old}.rm"))).unwrap(),
            before
        );
        assert_eq!(
            fs::read(dir.join(format!("paired-{interrupted_sha}.rm"))).unwrap(),
            interrupted
        );
        println!("Kernel close-write descriptors preserved both editor saves, including the displaced file");
    }
    server.abort();
}
