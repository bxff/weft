//! Publish an exact Weft ink revision to a notebook that stock already has.

use super::*;
use crate::stock_broker::PageNotifications;
use crate::stock_observer::{paired_asset_free_page, paired_ink_scope};
use crate::store::{atomic_write_durable, sha256_hex, FileStamp, StockIndexedPage};
use std::{fs::OpenOptions, os::unix::fs::OpenOptionsExt};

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

pub(super) struct Publisher<'a> {
    config_path: &'a Path,
    config_bytes: &'a [u8],
    previous: Option<CloudState>,
    notifications: &'a PageNotifications,
    done: HashMap<String, (String, String)>,
    // Only observe transitions from writes made in this broker session.
    index_before_write: HashMap<String, (NativeBasis, StockIndexedPage)>,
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
        if !self.notifications.ready().await {
            return;
        }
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
    ) -> io::Result<bool> {
        let supported = asset_free(&checkpoint.head, &checkpoint.asset_revision);
        if !supported && !self.index_before_write.contains_key(key) {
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
        let journal = dir.join("paired-publication.json");
        let mut saved = read_json::<Publication>(&journal, 4096)?;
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
            if supported && record.target != target {
                return Ok(false);
            }
        }
        if !supported {
            return Ok(!self.index_before_write.contains_key(key));
        }
        if local == target.sha256 {
            if let Some(record) = saved.filter(|record| record.target == target) {
                let notified = self
                    .notify(store, doc, page, &journal, record, scope)
                    .await?;
                return Ok(notified && !self.index_before_write.contains_key(key));
            }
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
        store
            .write_paired_page(doc, page, &local, &incoming, |stamp| {
                if !self.same_pairing()
                    || *stamp != record.preimage
                    || scope().as_ref() != Some(&record.scope)
                {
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
                if !self.same_pairing() || scope().as_ref() != Some(&record.scope) {
                    return Err(io::Error::new(
                        io::ErrorKind::WouldBlock,
                        "paired scope changed before publication",
                    ));
                }
                index_before = index_before
                    .take()
                    .filter(|indexed| store.stock_index_still_named(indexed));
                Ok(())
            })
            .await
            .map_err(|error| match error {
                WriteError::Io(error) => error,
                WriteError::StaleRevision { .. } => io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "paired page changed before write",
                ),
            })?;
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
            || !self.notifications.ready().await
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
        if current()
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
    match fs::symlink_metadata(&file) {
        Ok(meta)
            if meta.is_file() && meta.len() == bytes.len() as u64 && fs::read(&file)? == bytes =>
        {
            Ok(())
        }
        Ok(_) => Err(io::Error::other("retained paired page differs")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => atomic_write_durable(&file, bytes),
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
    doc: &str,
    page: &str,
    before: &[u8],
    target: &[u8],
) {
    use axum::{http::HeaderMap, routing::get, Json, Router};
    use std::sync::atomic::{AtomicBool, Ordering};

    let old = sha256_hex(before);
    let new = sha256_hex(target);
    let base_sha = old.clone();
    let target_sha = new.clone();
    let current = Arc::new(AtomicBool::new(false));
    let correct = current.clone();
    let relay = Router::new().route("/api/documents/{doc}/pages/{page}/rm", get(move |headers: HeaderMap| async move {
        assert_eq!(headers["x-base-revision"], "ops:1+1");
        assert_eq!(headers["x-weft-native-base-sha256"], base_sha);
        assert_eq!(headers["x-weft-native-sha256"], target_sha);
        let revision = if correct.load(Ordering::Relaxed) { "ops:2+1" } else { "ops:3+1" };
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
    for apply in [false, true] {
        current.store(apply, Ordering::Relaxed);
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
                checkpoint(),
                &mut budget,
                tokio::time::Instant::now() + RECOVERY_TIMEOUT
            )
            .await
            .unwrap());
        assert_eq!(
            store.read_paired_page(doc, page).unwrap().0,
            if apply { target } else { before }
        );
    }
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
    for index_updated in [false, true] {
        if index_updated {
            store.write_stock_index_fixture(doc, page, target);
        }
        assert_eq!(
            publisher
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
                    tokio::time::Instant::now() + RECOVERY_TIMEOUT
                )
                .await
                .unwrap(),
            index_updated
        );
    }
    assert_eq!(store.read_paired_page(doc, page).unwrap().0, target);
    let pending = read_json::<Publication>(&dir.join("paired-publication.json"), 4096)
        .unwrap()
        .unwrap();
    assert_eq!(pending.target.sha256, new);
    assert!(pending.pending_install);
    assert!(!pending.editor_notified && !pending.stock_requested);
    assert_eq!(hex::encode(pending.stock_indexed.unwrap().sha256), new);
    println!("Paired publication rejected stale proof, retained both versions, and kept the unfinished install when a new head arrived");
    server.abort();
}
