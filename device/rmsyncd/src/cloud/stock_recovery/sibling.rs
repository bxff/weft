use super::{capture_stock_recovery_bytes, publish_stock_bundle, read_exact_local, StockPayload};
use crate::{
    cloud::{
        bounded_bytes, bounded_json, legacy_asset_matches, send_paced, stock_observation_approved,
        valid_ops_revision, AppState, CloudConfig, CloudState, NativeBasis, PageUploadAck,
        CLIENT_ID, NATIVE_SCENE_MERGE, NATIVE_SYNC_PROOF,
    },
    native_capture::{uuid, MAX_ASSET_BYTES, MAX_PAGE_BYTES},
    recovery::is_digest,
    store::{sha256_hex, valid_asset_filename},
};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs, future::Future, io, path::Path, time::Duration};

const CAPTURE_ID: &str = "x-weft-stock-capture-id";
pub(in crate::cloud) const ASSET_DIGESTS: &str = "x-weft-stock-asset-digests";
const MAX_ASSET_DIGESTS_BYTES: usize = 8 * 1024;

pub(in crate::cloud) fn encode_asset_proof(assets: &BTreeMap<String, String>) -> Option<String> {
    if assets.is_empty() || assets.len() > 128 {
        return None;
    }
    let proof = serde_json::to_string(assets).ok()?;
    (proof.len() <= MAX_ASSET_DIGESTS_BYTES).then_some(proof)
}

pub(in crate::cloud) fn live_asset_digests(
    store: &crate::store::Store,
    cloud: &CloudState,
    doc: &str,
    page: &str,
) -> Option<BTreeMap<String, String>> {
    use super::super::{linked_live_asset, read_live_asset, stock_asset_stamps};
    use crate::store::FileStamp;
    let assets = stock_asset_stamps(store, doc, page)?;
    if assets.len() > 128 {
        return None;
    }
    let directory = store.xochitl_dir.join(doc).join(page);
    let mut digests = BTreeMap::new();
    for (name, stamp) in assets {
        let key = format!("{doc}/{page}/{name}");
        if cloud.asset_file_stamps.get(&key) == Some(&stamp) {
            if let Some(digest) = cloud
                .asset_digests
                .get(&key)
                .filter(|digest| is_digest(digest))
            {
                digests.insert(name, digest.clone());
                continue;
            }
        }
        let path = directory.join(&name);
        let (target, _) = linked_live_asset(&path)?;
        let bytes = read_live_asset(&target)?;
        let (current, metadata) = linked_live_asset(&path)?;
        if current != target || FileStamp::from_metadata(&metadata) != Some(stamp) {
            return None;
        }
        digests.insert(name, sha256_hex(&bytes));
    }
    Some(digests)
}

#[derive(Deserialize)]
struct Source {
    version: u8,
    doc: String,
    page: String,
    sha256: BTreeMap<String, String>,
}

#[derive(Deserialize, Serialize)]
pub(in crate::cloud) struct Pending {
    archive: String,
    page_key: String,
    basis: NativeBasis,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    previous_assets: BTreeMap<String, String>,
    #[serde(default)]
    sequence: u64,
}

struct FrozenSibling {
    id: String,
    digest: String,
    bytes: Vec<u8>,
    assets: BTreeMap<String, String>,
}

// The archive contains the canonical page for recovery as well. Its digest
// must never make the same conflict sibling look like another observation.
fn load(directory: &Path, archive: &str, doc: &str, page: &str) -> io::Result<FrozenSibling> {
    let invalid = || io::Error::other("invalid archived stock sibling");
    if !is_digest(archive) || !uuid(doc) || !uuid(page) {
        return Err(invalid());
    }
    let manifest = read_exact_local(directory, "source.json", 1024 * 1024)?;
    if sha256_hex(&manifest) != archive {
        return Err(invalid());
    }
    let Source {
        version,
        doc: frozen_doc,
        page: frozen_page,
        mut sha256,
    } = serde_json::from_slice(&manifest)?;
    if version != 1 || frozen_doc != doc || frozen_page != page {
        return Err(invalid());
    }
    let name = format!("{page}.rm.remote");
    let digest = sha256
        .remove(&name)
        .filter(|digest| is_digest(digest))
        .ok_or_else(invalid)?;
    let bytes = read_exact_local(directory, &name, MAX_PAGE_BYTES)?;
    if sha256_hex(&bytes) != digest {
        return Err(invalid());
    }
    sha256.remove(&format!("{page}.rm"));
    if sha256
        .iter()
        .any(|(name, digest)| !valid_asset_filename(name) || !is_digest(digest))
    {
        return Err(invalid());
    }
    let id = sha256_hex(&serde_json::to_vec(&(doc, page, &digest, &sha256))?);
    Ok(FrozenSibling {
        id,
        digest,
        bytes,
        assets: sha256,
    })
}

// Legacy archives also hashed the canonical page, so its replacement can
// produce a fresh directory for the same already archived unknown sibling.
fn was_archived(directory: &Path, doc: &str, page: &str, digest: &str) -> io::Result<bool> {
    let root = directory
        .parent()
        .ok_or_else(|| io::Error::other("missing detached archive root"))?;
    let name = format!("{page}.rm.remote");
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if entry.path() == directory || !entry.file_name().to_str().is_some_and(is_digest) {
            continue;
        }
        let manifest = read_exact_local(&entry.path(), "source.json", 1024 * 1024)?;
        let source: serde_json::Value = serde_json::from_slice(&manifest)?;
        if source["doc"] == doc && source["page"] == page && source["sha256"][&name] == digest {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(in crate::cloud) fn previous_assets(
    cloud: &CloudState,
    key: &str,
    assets: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    assets
        .keys()
        .filter_map(|name| {
            let sha = cloud.asset_digests.get(&format!("{key}/{name}"))?;
            Some((name.clone(), sha.clone()))
        })
        .collect()
}

pub(in crate::cloud) async fn queue(
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    state_path: &Path,
    doc: &str,
    page: &str,
    directory: &Path,
    fresh: bool,
) -> io::Result<()> {
    queue_with_head(cloud, state_path, doc, page, directory, fresh, || {
        observed_head(client, config, doc, page)
    })
    .await
}

pub(in crate::cloud) async fn observed_head(
    client: &reqwest::Client,
    config: &CloudConfig,
    doc: &str,
    page: &str,
) -> io::Result<Option<NativeBasis>> {
    let url = format!(
        "{}/api/documents/{doc}/pages/{page}/rm-editor-result",
        config.url
    );
    let response = send_paced(
        client
            .get(url)
            .header("x-device-token", &config.token)
            .timeout(Duration::from_secs(8)),
    )
    .await
    .map_err(io::Error::other)?;
    let status = response.status().as_u16();
    let compatible = response
        .headers()
        .get("x-weft-editor-native-result")
        .is_some_and(|value| value == "1");
    if matches!(status, 404 | 405)
        || (status == 200 && !compatible)
    {
        return Ok(None);
    }
    if status != 200 {
        return Err(io::Error::other(format!(
            "could not establish first observed native head (HTTP {status})"
        )));
    }
    let header = |name| {
        response
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned)
    };
    let revision =
        header("x-rm-revision").filter(|value| valid_ops_revision(value) || is_digest(value));
    let sha256 = header("x-weft-native-sha256").filter(|value| is_digest(value));
    let (Some(revision), Some(sha256)) = (revision, sha256) else {
        return Err(io::Error::other("invalid first observed native head"));
    };
    let bytes = bounded_bytes(response, MAX_PAGE_BYTES as usize)
        .await
        .ok_or_else(|| io::Error::other("could not read first observed native head"))?;
    if sha256_hex(&bytes) != sha256 {
        return Err(io::Error::other(
            "first observed native head digest mismatch",
        ));
    }
    Ok(Some(NativeBasis { revision, sha256 }))
}

async fn queue_with_head<F: Future<Output = io::Result<Option<NativeBasis>>>>(
    cloud: &mut CloudState,
    state_path: &Path,
    doc: &str,
    page: &str,
    directory: &Path,
    fresh: bool,
    get_head: impl FnOnce() -> F,
) -> io::Result<()> {
    let key = format!("{doc}/{page}");
    let archive = directory
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| io::Error::other("missing stock sibling archive ID"))?;
    let sibling = load(directory, archive, doc, page)?;
    let branch_key = format!("{key}/{}", sibling.digest);
    if cloud.stock_siblings_unbased.contains(&branch_key)
        || cloud.stock_siblings_seen.get(&key) == Some(&sibling.id)
        || cloud.stock_siblings_pending.contains_key(&sibling.id)
        || cloud.stock_siblings_observed.contains_key(&sibling.id)
    {
        return Ok(());
    }
    let basis = cloud.revisions.get(&key).and_then(|revision| {
        cloud
            .accepted_native_sha(&key, revision)
            .map(|sha256| NativeBasis {
                revision: revision.clone(),
                sha256: sha256.to_owned(),
            })
    });
    let first_observed = basis.is_none();
    let fresh = fresh
        && (!first_observed
            || was_archived(directory, doc, page, &sibling.digest).is_ok_and(|archived| !archived));
    let basis = if !fresh {
        // There is no durable queue provenance for this older archive.
        None
    } else if first_observed {
        if !stock_observation_approved(cloud) {
            return Err(io::Error::other("stock observation authorization changed"));
        }
        let head = get_head().await;
        if !stock_observation_approved(cloud) {
            return Err(io::Error::other("stock observation authorization changed"));
        }
        match head {
            Ok(head) => head,
            Err(error) => {
                eprintln!("cloud: keeping first stock sidecar {key} as recovery ({error})");
                None
            }
        }
    } else {
        basis.filter(|basis| basis.sha256 != sibling.digest)
    };
    let Some(basis) = basis else {
        // Without an observed head, the frozen capture remains recovery-only.
        // A later canonical publication cannot retroactively bind this fork.
        retain_non_head(cloud, directory, doc, page, "", &sibling);
        cloud.stock_siblings_unbased.insert(branch_key.clone());
        if !super::super::save_inner(state_path, cloud, true) {
            cloud.stock_siblings_unbased.remove(&branch_key);
            return Err(io::Error::other("could not persist unbased stock sibling"));
        }
        return Ok(());
    };
    let sequence = cloud
        .stock_siblings_pending
        .values()
        .chain(cloud.stock_siblings_observed.values())
        .filter(|pending| pending.page_key == key)
        .map(|pending| pending.sequence)
        .max()
        .unwrap_or(0)
        .checked_add(1)
        .ok_or_else(|| io::Error::other("stock sibling sequence exhausted"))?;
    let proving_assets = if first_observed {
        BTreeMap::new()
    } else {
        previous_assets(cloud, &key, &sibling.assets)
    };
    let pending = Pending {
        archive: archive.to_owned(),
        page_key: key,
        basis,
        previous_assets: proving_assets,
        sequence,
    };
    if first_observed {
        // Older clients ignore the observed queue and see only the recovery-only fence.
        cloud.stock_siblings_unbased.insert(branch_key.clone());
        cloud
            .stock_siblings_observed
            .insert(sibling.id.clone(), pending);
    } else {
        cloud
            .stock_siblings_pending
            .insert(sibling.id.clone(), pending);
    }
    if !super::super::save_inner(state_path, cloud, true) {
        if first_observed {
            cloud.stock_siblings_observed.remove(&sibling.id);
            cloud.stock_siblings_unbased.remove(&branch_key);
        } else {
            cloud.stock_siblings_pending.remove(&sibling.id);
        }
        return Err(io::Error::other("could not persist stock sibling"));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Refusal {
    recovery_id: Option<String>,
    #[serde(default)]
    recovery_assets: Vec<String>,
    #[serde(default)]
    recovery_unavailable: bool,
}

fn retain_non_head(
    cloud: &CloudState,
    directory: &Path,
    doc: &str,
    page: &str,
    revision: &str,
    sibling: &FrozenSibling,
) {
    // The detached archive is already durable. When it also contains image
    // bytes the recovery uploader can retain the bundle without editing head.
    let Some(root) = cloud.stock_recovery_dir.as_deref() else {
        return;
    };
    let names = sibling.assets.keys().cloned().collect::<Vec<_>>();
    if !names.is_empty()
        && capture_assets(directory, doc, page, revision, sibling, &names)
            .and_then(|bundle| bundle.stage(root))
            .is_err()
    {
        eprintln!("cloud: keeping stock sidecar {doc}/{page} in its detached archive");
    }
}

fn capture_assets(
    directory: &Path,
    doc: &str,
    page: &str,
    basis: &str,
    sibling: &FrozenSibling,
    names: &[String],
) -> io::Result<StockPayload> {
    capture_stock_recovery_bytes(
        doc,
        page,
        basis,
        &sibling.bytes,
        &sibling.digest,
        names,
        |name, remaining| {
            let bytes = read_exact_local(directory, name, MAX_ASSET_BYTES.min(remaining as u64))?;
            if sibling
                .assets
                .get(name)
                .is_some_and(|digest| sha256_hex(&bytes) == *digest)
            {
                return Ok(bytes);
            }
            Err(io::Error::other("archived stock sibling asset changed"))
        },
    )
}

pub(in crate::cloud) fn pending(cloud: &CloudState, key: &str) -> bool {
    cloud
        .stock_siblings_pending
        .values()
        .chain(cloud.stock_siblings_observed.values())
        .any(|pending| pending.page_key == key)
}

pub(in crate::cloud) async fn replay(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    state_path: &Path,
    doc: &str,
    page: &str,
) -> bool {
    let key = format!("{doc}/{page}");
    let mut captures = cloud
        .stock_siblings_pending
        .iter()
        .chain(&cloud.stock_siblings_observed)
        .filter_map(|(id, pending)| {
            (pending.page_key == key).then(|| (pending.sequence, id.clone()))
        })
        .collect::<Vec<_>>();
    captures.sort_unstable();
    for (_, id) in captures {
        if !replay_capture(
            state, client, config, cloud, state_path, doc, page, &key, &id,
        )
        .await
        {
            return false;
        }
        if cloud.stock_siblings_pending.contains_key(&id)
            || cloud.stock_siblings_observed.contains_key(&id)
        {
            // The oldest unfinished capture keeps its position after retry or restart.
            break;
        }
    }
    true
}

async fn replay_capture(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    state_path: &Path,
    doc: &str,
    page: &str,
    key: &str,
    id: &str,
) -> bool {
    let first_observed = cloud.stock_siblings_observed.contains_key(id);
    let pending = if first_observed {
        &cloud.stock_siblings_observed[id]
    } else {
        &cloud.stock_siblings_pending[id]
    };
    let Some(root) = cloud.stock_recovery_dir.as_deref() else {
        return false;
    };
    if !stock_observation_approved(cloud) || super::super::stock_install_pending(cloud) {
        return false;
    }
    let directory = root.join("detached").join(&pending.archive);
    let sibling = match load(&directory, &pending.archive, doc, page) {
        Ok(sibling) if sibling.id == id => sibling,
        _ => return false,
    };
    let mut request = client
        .put(format!(
            "{}/api/documents/{doc}/pages/{page}/rm-scene",
            config.url
        ))
        .header("x-device-token", &config.token)
        .header("x-base-revision", &pending.basis.revision)
        .header("x-weft-native-base-sha256", &pending.basis.sha256)
        .header("x-client-id", CLIENT_ID)
        .header(NATIVE_SCENE_MERGE, "1")
        .header(CAPTURE_ID, id);
    // An oversized or unavailable claim leaves the branch eligible for
    // detached recovery while the relay refuses to merge its images.
    if let Some(proof) = encode_asset_proof(&sibling.assets) {
        request = request.header(ASSET_DIGESTS, proof);
    }
    let input = super::editor::Input {
        doc,
        page,
        basis: (&pending.basis.revision, &pending.basis.sha256),
        bytes: &sibling.bytes,
        sha: &sibling.digest,
        capture: id,
        assets: &sibling.assets,
        previous_assets: Some(&pending.previous_assets),
    };
    let response = match super::editor::publish(client, config, cloud, input, false, || {
        Some(directory.clone())
    })
    .await
    {
        super::editor::Publication::Accepted(response) => Ok(response),
        super::editor::Publication::ReconcileAtRelay if first_observed => {
            // A first-observed revision is a Weft restore/CAS anchor only. It
            // cannot authorize a legacy causal merge of this stock payload.
            retain_non_head(
                cloud,
                &directory,
                doc,
                page,
                &pending.basis.revision,
                &sibling,
            );
            return settle(cloud, state_path, key, id);
        }
        super::editor::Publication::ReconcileAtRelay => {
            send_paced(request.body(sibling.bytes.clone())).await
        }
        super::editor::Publication::Retry => return true,
    };
    if !stock_observation_approved(cloud) {
        return false;
    }
    // The verified archive and queued request survive another stock batch.
    // A failed upload can retry from that archive even if stock replaces the file.
    let Ok(response) = response else { return true };
    if response
        .headers()
        .get(CAPTURE_ID)
        .and_then(|value| value.to_str().ok())
        != Some(id)
    {
        return true;
    }
    let (mut accepted, names) = match response.status().as_u16() {
        200 if response
            .headers()
            .get(NATIVE_SYNC_PROOF)
            .is_some_and(|value| value == "1") =>
        {
            let Some(ack) = bounded_json::<PageUploadAck>(response, 12 * 1024).await else {
                return true;
            };
            if !ack.is_valid_for(&sibling.digest) || ack.verified_native_sha().is_none() {
                return true;
            }
            let Some(names) = ack.observed_assets else {
                return true;
            };
            (true, names)
        }
        422 => {
            let Some(refusal) = bounded_json::<Refusal>(response, 12 * 1024).await else {
                return true;
            };
            if refusal.recovery_assets.is_empty()
                && !refusal.recovery_id.as_deref().is_some_and(uuid)
                && !refusal.recovery_unavailable
            {
                return true;
            }
            (false, refusal.recovery_assets)
        }
        _ => return true,
    };
    let mut payload = None;
    if !accepted && !names.is_empty() && names.iter().all(|name| sibling.assets.contains_key(name))
    {
        let Ok(bundle) = capture_assets(
            &directory,
            doc,
            page,
            &pending.basis.revision,
            &sibling,
            &names,
        ) else {
            return true;
        };
        let response = publish_stock_bundle(
            client,
            config,
            bundle.body.clone(),
            doc,
            page,
            (&pending.basis.revision, &pending.basis.sha256),
            Some(id),
            None,
        )
        .await;
        if !stock_observation_approved(cloud) {
            return false;
        }
        let Some(response) = response else {
            return true;
        };
        match response.status().as_u16() {
            200 if response
                .headers()
                .get(CAPTURE_ID)
                .and_then(|value| value.to_str().ok())
                == Some(id)
                && response
                    .headers()
                    .get(NATIVE_SYNC_PROOF)
                    .is_some_and(|value| value == "1") =>
            {
                let Some(ack) = bounded_json::<PageUploadAck>(response, 12 * 1024).await else {
                    return true;
                };
                if !ack.is_valid_for(&sibling.digest)
                    || ack.verified_native_sha().is_none()
                    || ack.observed_assets.as_ref() != Some(&names)
                {
                    return true;
                }
                accepted = true;
            }
            // A definite refusal leaves the same bytes eligible for ordinary
            // recovery. An ambiguous reply leaves the frozen capture queued.
            400 | 404 | 405 | 413 | 422 => {}
            _ => return true,
        }
        payload = Some(bundle);
    }
    if names.iter().all(|name| sibling.assets.contains_key(name)) {
        let mut needs_recovery = !accepted && !names.is_empty();
        for name in names.iter().filter(|_| accepted) {
            let url = format!(
                "{}/api/documents/{doc}/pages/{page}/assets/{name}",
                config.url
            );
            if !tokio::time::timeout(
                std::time::Duration::from_secs(10),
                legacy_asset_matches(client, config, &url, &sibling.assets[name]),
            )
            .await
            .unwrap_or(false)
            {
                needs_recovery = true;
            }
        }
        if needs_recovery
            && payload
                .map_or_else(
                    || {
                        capture_assets(
                            &directory,
                            doc,
                            page,
                            &pending.basis.revision,
                            &sibling,
                            &names,
                        )
                    },
                    Ok,
                )
                .and_then(|bundle| bundle.stage(root))
                .is_err()
        {
            return true;
        }
    }
    // Incomplete generations stay in the detached archive. A later capture
    // with the missing images has a different ID and can be replayed.
    if !stock_observation_approved(cloud) {
        return false;
    }
    if accepted && !names.is_empty() {
        super::super::suppress_stale_stock_thumbnail(&state.store, cloud, doc, page);
    }
    if !settle(cloud, state_path, key, id) {
        return false;
    }
    if accepted {
        // Only the ordinary download/install path may advance the native
        // basis, after it has checked the canonical page and assets.
        cloud.pages_needing_revision_check.insert(key.to_owned());
        cloud.live_assets_pending = true;
        // Preserve normal compare-and-swap behavior if this fetch races a
        // local writer or the relay is interrupted after publication.
        let _ = Box::pin(super::super::pull_page_inner(
            state,
            client,
            config,
            cloud,
            doc,
            page,
            super::super::PullMode::AfterUpload,
        ))
        .await;
    }
    true
}

fn settle(cloud: &mut CloudState, state_path: &Path, key: &str, id: &str) -> bool {
    if !stock_observation_approved(cloud) {
        return false;
    }
    let first_observed = cloud.stock_siblings_observed.contains_key(id);
    let pending = if first_observed {
        cloud.stock_siblings_observed.remove(id)
    } else {
        cloud.stock_siblings_pending.remove(id)
    }
    .expect("replayed stock sibling");
    let prior = cloud
        .stock_siblings_seen
        .insert(key.to_owned(), id.to_owned());
    if !super::super::save_inner(state_path, cloud, true) {
        if first_observed {
            cloud.stock_siblings_observed.insert(id.to_owned(), pending);
        } else {
            cloud.stock_siblings_pending.insert(id.to_owned(), pending);
        }
        if let Some(prior) = prior {
            cloud.stock_siblings_seen.insert(key.to_owned(), prior);
        } else {
            cloud.stock_siblings_seen.remove(key);
        }
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use axum::{
        body::Bytes,
        http::{HeaderMap, StatusCode},
        response::IntoResponse,
        routing::{get, put},
        Json, Router,
    };
    use std::sync::{Arc, Mutex};

    const DOC: &str = "12345678-1234-4234-a123-123456789abc";
    const PAGE: &str = "87654321-4321-4321-a321-cba987654321";
    const BRANCH: &[u8] = b"stock sibling scene";

    #[tokio::test]
    async fn first_observed_siblings_pin_head_and_do_not_overtake_or_fall_back() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("stock-recovery");
        let state_path = tmp.path().join("state.json");
        let state = AppState {
            store: Store::new(tmp.path().join("library")),
            dbus: None,
            events: tokio::sync::broadcast::channel(8).0,
            firmware: String::new(),
            model: String::new(),
            templates_dir: Default::default(),
        };
        let native = state.store.page_path(DOC, PAGE);
        std::fs::create_dir_all(native.parent().unwrap()).unwrap();
        std::fs::write(&native, b"stock canonical").unwrap();
        let remote = native.with_extension("rm.remote");
        let archive = || {
            super::super::detached::archive_with_freshness(
                &state.store,
                &root,
                DOC,
                PAGE,
                true,
                true,
                &[],
            )
            .unwrap()
        };
        let fetches = Arc::new(AtomicUsize::new(0));
        let router = Router::new()
            .route("/api/documents/{doc}/pages/{page}/rm-editor-result", {
                let fetches = fetches.clone();
                get(move || {
                    let request = fetches.fetch_add(1, Ordering::Relaxed) + 1;
                    async move {
                        if request > 3 {
                            return StatusCode::NOT_FOUND.into_response();
                        }
                        (
                            [
                                ("x-weft-editor-native-result", "1".to_owned()),
                                ("x-rm-revision", format!("ops:{request}+1")),
                                ("x-weft-native-sha256", sha256_hex(b"exact relay head")),
                            ],
                            "exact relay head",
                        )
                            .into_response()
                    }
                })
            })
            .route(
                "/api/documents/{doc}/pages/{page}/rm-scene",
                put(|| async { StatusCode::INTERNAL_SERVER_ERROR }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", listener.local_addr().unwrap()),
            token: "device".into(),
        };
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let mut cloud = CloudState {
            stock_recovery_dir: Some(root.clone()),
            ..Default::default()
        };
        let client = reqwest::Client::new();
        let key = format!("{DOC}/{PAGE}");

        // Re-archiving an old unknown sibling after a canonical rewrite
        // does not create an observation even if the cloud state was lost.
        std::fs::write(&remote, b"older archived sibling").unwrap();
        archive();
        assert!(!archive().1);
        std::fs::write(&native, b"rewritten stock canonical").unwrap();
        let (older, fresh) = archive();
        assert!(fresh);
        queue(
            &client,
            &config,
            &mut cloud,
            &state_path,
            DOC,
            PAGE,
            &older,
            fresh,
        )
        .await
        .unwrap();
        assert!(cloud.stock_siblings_observed.is_empty());
        assert_eq!(fetches.load(Ordering::Relaxed), 0);

        let mut ids = Vec::new();
        for (index, bytes) in [b"observed sibling 1", b"observed sibling 2"]
            .into_iter()
            .enumerate()
        {
            std::fs::write(&remote, bytes).unwrap();
            let (path, fresh) = archive();
            queue(
                &client,
                &config,
                &mut cloud,
                &state_path,
                DOC,
                PAGE,
                &path,
                fresh,
            )
            .await
            .unwrap();
            let capture = load(
                &path,
                path.file_name().unwrap().to_str().unwrap(),
                DOC,
                PAGE,
            )
            .unwrap();
            let pending = &cloud.stock_siblings_observed[&capture.id];
            assert_eq!(pending.sequence, (index + 1) as u64);
            assert_eq!(pending.basis.revision, format!("ops:{}+1", index + 1));
            assert_eq!(pending.basis.sha256, sha256_hex(b"exact relay head"));
            assert!(cloud
                .stock_siblings_unbased
                .contains(&format!("{key}/{}", capture.digest)));
            ids.push(capture.id);
        }
        assert!(cloud.revisions.is_empty());
        assert!(cloud.stock_siblings_pending.is_empty());
        assert_eq!(fetches.load(Ordering::Relaxed), 2);

        let mut restarted: CloudState =
            serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
        restarted.stock_recovery_dir = Some(root);
        let first = replay(
            &state,
            &client,
            &config,
            &mut restarted,
            &state_path,
            DOC,
            PAGE,
        )
        .await;
        assert!(first);
        assert_eq!(fetches.load(Ordering::Relaxed), 3);
        assert_eq!(restarted.stock_siblings_observed.len(), 2);
        let second = replay(
            &state,
            &client,
            &config,
            &mut restarted,
            &state_path,
            DOC,
            PAGE,
        )
        .await;
        assert!(second);
        assert!(restarted.stock_siblings_observed.is_empty());
        assert_eq!(restarted.stock_siblings_seen[&key], ids[1]);
        server.abort();
    }

    #[tokio::test]
    async fn lost_sibling_receipt_replays_frozen_branch_without_confirming_canonical() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::new(temp.path().join("library"));
        let native = store.page_path(DOC, PAGE);
        std::fs::create_dir_all(native.parent().unwrap()).unwrap();
        let remote = native.with_extension("rm.remote");
        std::fs::write(&native, b"canonical scene").unwrap();
        std::fs::write(&remote, b"unbased stock conflict").unwrap();
        let root = temp.path().join("stock-recovery");
        let archive =
            super::super::detached::archive(&store, &root, DOC, PAGE, true, true, &[]).unwrap();
        let state_path = temp.path().join("state.json");
        let key = format!("{DOC}/{PAGE}");
        let revision = "ops:1+1";
        let sha = sha256_hex(b"canonical scene");
        let state = AppState {
            store,
            dbus: None,
            events: tokio::sync::broadcast::channel(8).0,
            firmware: String::new(),
            model: String::new(),
            templates_dir: Default::default(),
        };
        let mut cloud = CloudState {
            stock_recovery_dir: Some(root.clone()),
            ..Default::default()
        };
        queue_with_head(
            &mut cloud,
            &state_path,
            DOC,
            PAGE,
            &archive,
            true,
            || async { Ok(None) },
        )
        .await
        .unwrap();
        assert!(
            cloud.stock_siblings_pending.is_empty(),
            "a sibling cannot seed an absent page"
        );
        cloud.remember_native(&key, revision.to_owned(), Some(sha.clone()));
        cloud.pushed.insert(key.clone(), sha.clone());
        queue_with_head(
            &mut cloud,
            &state_path,
            DOC,
            PAGE,
            &archive,
            true,
            || async { Ok(None) },
        )
        .await
        .unwrap();
        assert!(
            cloud.stock_siblings_pending.is_empty(),
            "a later basis cannot authorize the old sibling"
        );

        std::fs::write(&remote, BRANCH).unwrap();
        state
            .store
            .write_asset(DOC, PAGE, "image.png", b"captured asset")
            .unwrap();
        let archive = super::super::detached::archive(
            &state.store,
            &root,
            DOC,
            PAGE,
            true,
            true,
            &["image.png"],
        )
        .unwrap();
        queue_with_head(
            &mut cloud,
            &state_path,
            DOC,
            PAGE,
            &archive,
            true,
            || async { Ok(None) },
        )
        .await
        .unwrap();
        let attempts = Arc::new(Mutex::new(Vec::new()));
        let received = attempts.clone();
        let router = Router::new()
            .route(
                "/api/documents/{doc}/pages/{page}/rm-scene",
                put(move |headers: HeaderMap, bytes: Bytes| {
                    let received = received.clone();
                    async move {
                        let capture_id = headers[CAPTURE_ID].to_str().unwrap().to_owned();
                        let mut received = received.lock().unwrap();
                        received.push((
                            capture_id.clone(),
                            headers["x-base-revision"].clone(),
                            headers["x-weft-native-base-sha256"].clone(),
                            bytes.to_vec(),
                            headers[ASSET_DIGESTS].clone(),
                        ));
                        if received.len() == 1 {
                            return StatusCode::BAD_GATEWAY.into_response();
                        }
                        (
                            StatusCode::UNPROCESSABLE_ENTITY,
                            [(CAPTURE_ID, capture_id)],
                            Json(serde_json::json!({ "recoveryAssets": ["image.png"] })),
                        )
                            .into_response()
                    }
                }),
            )
            .route(
                "/api/documents/{doc}/pages/{page}/rm-scene-bundle",
                put(
                    move |headers: HeaderMap, Json(bundle): Json<serde_json::Value>| async move {
                        let capture_id = headers[CAPTURE_ID].to_str().unwrap().to_owned();
                        assert_eq!(headers["x-base-revision"], "ops:1+1");
                        assert_eq!(bundle["pages"][0]["nativeSha256"], sha256_hex(BRANCH));
                        assert_eq!(
                            bundle["pages"][0]["assets"][0]["sha256"],
                            sha256_hex(b"captured asset")
                        );
                        (
                            [
                                (CAPTURE_ID, capture_id),
                                (NATIVE_SYNC_PROOF, "1".to_owned()),
                            ],
                            Json(serde_json::json!({
                                "revision": "ops:2+2", "nativeSha256": sha256_hex(b"merged scene"),
                                "observedAssets": ["image.png"], "merged": true,
                            })),
                        )
                            .into_response()
                    },
                ),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", listener.local_addr().unwrap()),
            token: "device".into(),
        };
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::new();
        assert!(replay(&state, &client, &config, &mut cloud, &state_path, DOC, PAGE).await);
        assert_eq!(cloud.stock_siblings_pending.len(), 1);

        // A replaced live conflict file cannot change the frozen request.
        std::fs::write(&remote, b"another stock conflict").unwrap();
        state
            .store
            .write_asset(DOC, PAGE, "image.png", b"new live asset")
            .unwrap();
        let mut cloud: CloudState =
            serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
        cloud.stock_recovery_dir = Some(root.clone());
        assert!(replay(&state, &client, &config, &mut cloud, &state_path, DOC, PAGE).await);
        assert_eq!(cloud.revisions[&key], revision);
        assert_eq!(cloud.pushed[&key], sha);
        assert_eq!(std::fs::read(native).unwrap(), b"canonical scene");
        assert!(cloud.stock_siblings_pending.is_empty());
        queue_with_head(
            &mut cloud,
            &state_path,
            DOC,
            PAGE,
            &archive,
            true,
            || async { Ok(None) },
        )
        .await
        .unwrap();
        assert!(cloud.stock_siblings_pending.is_empty());
        let attempts = attempts.lock().unwrap();
        assert_eq!(attempts.len(), 2);
        assert_eq!(attempts[0], attempts[1]);
        assert_eq!(attempts[0].3, BRANCH);
        let proof: BTreeMap<String, String> =
            serde_json::from_slice(attempts[0].4.as_bytes()).unwrap();
        assert_eq!(
            proof,
            BTreeMap::from([("image.png".to_owned(), sha256_hex(b"captured asset"))])
        );

        // If an asset is unavailable by the time the ACK arrives, the
        // recovery copy still uses the archived file and never the live slot.
        let bundle = std::fs::read_dir(root)
            .unwrap()
            .flatten()
            .map(|entry| entry.path())
            .find(|path| {
                path.extension()
                    .is_some_and(|extension| extension == "json")
            })
            .unwrap();
        let bundle: serde_json::Value =
            serde_json::from_slice(&std::fs::read(bundle).unwrap()).unwrap();
        assert_eq!(
            bundle["pages"][0]["assets"][0]["sha256"],
            sha256_hex(b"captured asset")
        );
        server.abort();
    }
}
