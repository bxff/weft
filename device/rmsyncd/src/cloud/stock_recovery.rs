use super::{
    bounded_json, linked_live_asset, read_live_asset, recovery, send_paced, CloudConfig, Store,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::OpenOptions,
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::Duration,
};

const MAX_STOCK_RECOVERY: usize = 16 * 1024 * 1024;
const MAX_PENDING: usize = 1024 * 1024;

#[cfg(target_os = "linux")]
pub(super) mod detached;
#[cfg(target_os = "linux")]
pub(super) mod editor;
#[cfg(target_os = "linux")]
pub(super) mod editor_outbox;
#[cfg(target_os = "linux")]
pub(super) mod install;
#[cfg(target_os = "linux")]
pub(super) mod sibling;

/// Persist the exact observed generation before asking the relay to handle it.
/// Restart must leave the private library parked until these pages are safe.
pub(super) struct ObservationJournal {
    path: PathBuf,
    record: PendingStock,
    needs_sync: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct PendingStock {
    scope: String,
    pages: BTreeMap<String, String>,
}

impl ObservationJournal {
    pub(super) fn open(path: PathBuf, scope: String) -> io::Result<Self> {
        let invalid = || {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid stock observation journal",
            )
        };
        let record = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)
        {
            Ok(file) => {
                let metadata = file.metadata()?;
                if !metadata.is_file()
                    || metadata.nlink() != 1
                    || metadata.uid() != unsafe { libc::geteuid() }
                    || metadata.len() > MAX_PENDING as u64
                {
                    return Err(invalid());
                }
                let mut bytes = Vec::new();
                file.take(MAX_PENDING as u64 + 1).read_to_end(&mut bytes)?;
                let mut pending: PendingStock =
                    serde_json::from_slice(&bytes).map_err(|_| invalid())?;
                if bytes.len() > MAX_PENDING
                    || pending
                        .pages
                        .iter()
                        .any(|(key, digest)| !valid_observation(key, digest))
                {
                    return Err(invalid());
                }
                if pending.scope != scope {
                    if !pending.pages.is_empty() {
                        return Err(io::Error::other(
                            "unresolved stock pages belong to a different pairing or library",
                        ));
                    }
                    pending.scope = scope;
                }
                pending
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => PendingStock {
                scope,
                pages: BTreeMap::new(),
            },
            Err(error) => return Err(error),
        };
        Ok(Self {
            path,
            record,
            needs_sync: false,
        })
    }

    pub(super) fn keys(&self) -> impl Iterator<Item = &String> {
        self.record.pages.keys()
    }

    #[cfg(target_os = "linux")]
    pub(super) fn scope(&self) -> &str {
        &self.record.scope
    }

    pub(super) fn is_empty(&self) -> bool {
        self.record.pages.is_empty()
    }

    pub(super) fn contains(&self, key: &str) -> bool {
        self.record.pages.contains_key(key)
    }

    pub(super) fn check(&self, key: &str, digest: &str) -> io::Result<()> {
        if self
            .record
            .pages
            .get(key)
            .is_some_and(|previous| previous != digest)
        {
            return Err(io::Error::other(
                "pending stock page changed before it was retained",
            ));
        }
        Ok(())
    }

    pub(super) fn begin(&mut self, key: &str, digest: &str) -> io::Result<()> {
        self.check(key, digest)?;
        if !valid_observation(key, digest) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid stock observation",
            ));
        }
        if !self.record.pages.contains_key(key) {
            self.record.pages.insert(key.to_owned(), digest.to_owned());
            self.needs_sync = true;
        }
        if self.needs_sync {
            self.save()?;
        }
        Ok(())
    }

    pub(super) fn settle(&mut self, key: &str) -> io::Result<()> {
        let Some(digest) = self.record.pages.remove(key) else {
            return Ok(());
        };
        if let Err(error) = self.save() {
            self.record.pages.insert(key.to_owned(), digest);
            self.needs_sync = true;
            return Err(error);
        }
        Ok(())
    }

    fn save(&mut self) -> io::Result<()> {
        let bytes = serde_json::to_vec(&self.record)?;
        if bytes.len() > MAX_PENDING {
            return Err(io::Error::other(
                "stock observation journal exceeds its limit",
            ));
        }
        crate::store::atomic_write_durable(&self.path, &bytes)?;
        self.needs_sync = false;
        Ok(())
    }
}

fn valid_observation(key: &str, digest: &str) -> bool {
    key.split_once('/').is_some_and(|(doc, page)| {
        crate::native_capture::uuid(doc) && crate::native_capture::uuid(page)
    }) && recovery::is_digest(digest)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StockRecoverySource {
    source_doc: String,
    source_page: String,
    base_revision: String,
}

pub(super) struct StockBundle {
    pub(super) path: PathBuf,
    pub(super) assets: Vec<(String, String)>,
}

struct StockPayload {
    body: Vec<u8>,
    assets: Vec<(String, String)>,
}

impl StockPayload {
    fn stage(self, root: &Path) -> io::Result<StockBundle> {
        prepare_archive_directory(root)?;
        let path = root.join(format!("{}.json", crate::store::sha256_hex(&self.body)));
        crate::store::atomic_write_durable(&path, &self.body)?;
        Ok(StockBundle { path, assets: self.assets })
    }
}

#[cfg(target_os = "linux")]
pub(super) fn capture_stock_scene_bundle(
    store: &Store, doc: &str, page: &str, base: &str, revision: &str, names: &[String],
) -> io::Result<Vec<u8>> {
    Ok(capture_stock_recovery(store, doc, page, base, revision, names)?.body)
}

pub(super) fn stage_stock_recovery(
    store: &Store,
    root: &Path,
    doc: &str,
    page: &str,
    base: &str,
    revision: &str,
    names: &[String],
) -> std::io::Result<StockBundle> {
    capture_stock_recovery(store, doc, page, base, revision, names)?.stage(root)
}

fn capture_stock_recovery(
    store: &Store, doc: &str, page: &str, base: &str, revision: &str, names: &[String],
) -> io::Result<StockPayload> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "invalid stock recovery files");
    let (native, digest) = store.read_page(doc, page).ok_or_else(invalid)?;
    if digest != revision || names.is_empty() {
        return Err(invalid());
    }
    let directory = store.xochitl_dir.join(doc).join(page);
    if directory.canonicalize()? != store.xochitl_dir.canonicalize()?.join(doc).join(page) {
        return Err(invalid());
    }
    capture_stock_recovery_bytes(doc, page, base, &native, revision, names, |name, remaining| {
        let (path, info) = linked_live_asset(&directory.join(name)).ok_or_else(invalid)?;
        if info.len() == 0 || info.len() > remaining as u64 {
            return Err(invalid());
        }
        let bytes = read_live_asset(&path).ok_or_else(invalid)?;
        (bytes.len() as u64 == info.len()).then_some(bytes).ok_or_else(invalid)
    })
}

fn capture_stock_recovery_bytes(
    doc: &str,
    page: &str,
    base: &str,
    native: &[u8],
    digest: &str,
    names: &[String],
    read_asset: impl Fn(&str, usize) -> io::Result<Vec<u8>>,
) -> io::Result<StockPayload> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "invalid stock recovery files");
    if !crate::native_capture::uuid(doc) || !crate::native_capture::uuid(page) || names.len() > 128 {
        return Err(invalid());
    }
    let mut paths = names.iter().collect::<Vec<_>>();
    paths.sort();
    paths.dedup();
    let mut raw_size = native.len();
    let limit = (MAX_STOCK_RECOVERY / 4) * 3;
    let mut fingerprint = String::from(doc);
    fingerprint.push_str(page);
    fingerprint.push_str(digest);
    let mut assets = Vec::new();
    let mut digests = Vec::new();
    for name in paths {
        if !crate::store::valid_asset_filename(name) {
            return Err(invalid());
        }
        let bytes = read_asset(name, limit.saturating_sub(raw_size))?;
        if bytes.is_empty() || bytes.len() > limit.saturating_sub(raw_size) {
            return Err(invalid());
        }
        raw_size += bytes.len();
        let sha = crate::store::sha256_hex(&bytes);
        fingerprint.push_str(name);
        fingerprint.push_str(&sha);
        assets.push(
            serde_json::json!({ "name": name, "sha256": sha, "base64": STANDARD.encode(bytes) }),
        );
        digests.push((name.clone(), sha));
    }
    let key = crate::store::sha256_hex(fingerprint.as_bytes());
    let id = format!(
        "{}-{}-{}-{}-{}",
        &key[..8],
        &key[8..12],
        &key[12..16],
        &key[16..20],
        &key[20..32]
    );
    let body = serde_json::to_vec(&serde_json::json!({
        "sourceDoc": doc, "sourcePage": page, "baseRevision": base,
        "version": 1,
        "notebook": { "id": id, "type": "notebook", "name": "Recovered stock page", "parent": "",
            "pages": [{ "id": page, "template": "Blank" }] },
        "pages": [{ "id": page, "overlay": { "shapes": [] }, "nativeBase64": STANDARD.encode(native),
            "nativeSha256": digest, "assets": assets }],
    }))?;
    if body.len() > MAX_STOCK_RECOVERY {
        return Err(invalid());
    }
    Ok(StockPayload { body, assets: digests })
}

fn prepare_archive_directory(root: &Path) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    match std::fs::DirBuilder::new().mode(0o700).create(root) {
        Ok(()) => (),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(error) => return Err(error),
    }
    let info = root.symlink_metadata()?;
    if !info.is_dir() || info.mode() & 0o077 != 0 || info.uid() != unsafe { libc::geteuid() } {
        return Err(io::Error::other("stock archive is not private"));
    }
    crate::store::sync_directory(root.parent().ok_or_else(|| io::Error::other("missing stock archive parent"))?)
}

#[cfg(target_os = "linux")]
pub(super) fn read_exact_local(dir: &Path, name: &str, limit: u64) -> io::Result<Vec<u8>> {
    use std::{ffi::OsStr, fs::File};
    let dir = File::open(dir)?;
    let mut bytes = Vec::new();
    crate::native_capture::regular_file(&dir, OsStr::new(name), limit)?
        .take(limit + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(io::Error::other("stock install file is too large"));
    }
    Ok(bytes)
}

fn read_stock_bundle(path: &Path) -> Option<Vec<u8>> {
    let metadata = path.symlink_metadata().ok()?;
    if !metadata.is_file() || metadata.len() > MAX_STOCK_RECOVERY as u64 {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    if path.file_stem()?.to_str()? != crate::store::sha256_hex(&bytes) {
        return None;
    }
    Some(bytes)
}

#[cfg(target_os = "linux")]
pub(super) async fn publish_stock_bundle(
    client: &reqwest::Client,
    config: &CloudConfig,
    bytes: Vec<u8>,
    doc: &str,
    page: &str,
    basis: (&str, &str),
    capture_id: Option<&str>, editor_capture: Option<&str>,
) -> Option<reqwest::Response> {
    let mut request = client.put(format!("{}/api/documents/{doc}/pages/{page}/rm-scene-bundle", config.url))
        .header("x-device-token", &config.token)
        .header("x-client-id", super::CLIENT_ID)
        .header("x-base-revision", basis.0)
        .header("x-weft-native-base-sha256", basis.1)
        .header("content-type", "application/json")
        .timeout(Duration::from_secs(30));
    if let Some(id) = capture_id {
        request = request.header("x-weft-stock-capture-id", id);
    } else if let Some(id) = editor_capture {
        request = request.header("x-weft-editor-capture-id", id);
    }
    send_paced(request.body(bytes)).await.ok()
}

pub(super) async fn upload_stock_recovery(
    client: &reqwest::Client,
    config: &CloudConfig,
    path: &Path,
) -> Option<()> {
    let bytes = read_stock_bundle(path)?;
    let source: StockRecoverySource = serde_json::from_slice(&bytes).ok()?;
    if !crate::native_capture::uuid(&source.source_doc)
        || !crate::native_capture::uuid(&source.source_page)
    {
        return None;
    }
    let digest = path.file_stem()?.to_str()?;
    let response = send_paced(
        client
            .put(format!(
                "{}/api/documents/{}/pages/{}/rm-observed-recovery",
                config.url, source.source_doc, source.source_page
            ))
            .header("x-device-token", &config.token)
            .header("x-base-revision", &source.base_revision)
            .header("content-type", "application/json")
            .timeout(Duration::from_secs(30))
            .body(bytes),
    )
    .await
    .ok()?;
    if response.status() != reqwest::StatusCode::OK {
        return None;
    }
    let receipt: serde_json::Value = bounded_json(response, 1024).await?;
    if receipt.get("sha256").and_then(|value| value.as_str()) != Some(digest)
        || !receipt
            .get("recoveryId")
            .and_then(|value| value.as_str())
            .is_some_and(crate::native_capture::uuid)
    {
        return None;
    }
    std::fs::remove_file(path).ok()?;
    Some(())
}

pub(super) async fn retry_stock_recovery(
    client: &reqwest::Client,
    config: &CloudConfig,
    root: &Path,
    after: &mut Option<PathBuf>,
) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let mut paths = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension().is_some_and(|ext| ext == "json")
                && path
                    .file_stem()
                    .and_then(|name| name.to_str())
                    .is_some_and(recovery::is_digest)
        })
        .collect::<Vec<_>>();
    paths.sort_unstable();
    let start = after
        .as_ref()
        .map_or(0, |last| paths.partition_point(|path| path <= last));
    for path in paths.iter().cycle().skip(start).take(paths.len().min(4)) {
        let _ = upload_stock_recovery(client, config, path).await;
        *after = Some(path.clone());
    }
}
