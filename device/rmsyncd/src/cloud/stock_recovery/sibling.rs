use super::{capture_stock_recovery_bytes, publish_stock_bundle, read_exact_local, StockPayload};
use crate::{
    cloud::{
        bounded_json, legacy_asset_matches, send_paced, stock_observation_approved, AppState,
        CloudConfig, CloudState, NativeBasis, PageUploadAck, CLIENT_ID, NATIVE_SCENE_MERGE,
        NATIVE_SYNC_PROOF,
    },
    native_capture::{uuid, MAX_ASSET_BYTES, MAX_PAGE_BYTES},
    recovery::is_digest,
    store::{sha256_hex, valid_asset_filename},
};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, io, path::Path};

const CAPTURE_ID: &str = "x-weft-stock-capture-id";
pub(in crate::cloud) const ASSET_DIGESTS: &str = "x-weft-stock-asset-digests";
const MAX_ASSET_DIGESTS_BYTES: usize = 8 * 1024;

fn encode_asset_proof(assets: &BTreeMap<String, String>) -> Option<String> {
    if assets.is_empty() || assets.len() > 128 {
        return None;
    }
    let proof = serde_json::to_string(assets).ok()?;
    (proof.len() <= MAX_ASSET_DIGESTS_BYTES).then_some(proof)
}

pub(in crate::cloud) fn live_asset_proof(
    store: &crate::store::Store,
    cloud: &CloudState,
    doc: &str,
    page: &str,
) -> Option<String> {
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
        let Some((target, _)) = linked_live_asset(&path) else {
            continue;
        };
        let Some(bytes) = read_live_asset(&target) else {
            continue;
        };
        if linked_live_asset(&path).is_some_and(|(path, metadata)| {
            path == target && FileStamp::from_metadata(&metadata) == Some(stamp)
        }) {
            digests.insert(name, sha256_hex(&bytes));
        }
    }
    encode_asset_proof(&digests)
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

pub(in crate::cloud) fn queue(
    cloud: &mut CloudState,
    state_path: &Path,
    doc: &str,
    page: &str,
    directory: &Path,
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
    let Some(basis) = basis.filter(|basis| basis.sha256 != sibling.digest) else {
        // A later canonical publication cannot retroactively provide evidence
        // for this already observed sibling. This includes reorderings of
        // the same files after a restart or changes to their image sidecars.
        cloud.stock_siblings_unbased.insert(branch_key.clone());
        if !super::super::save_inner(state_path, cloud, true) {
            cloud.stock_siblings_unbased.remove(&branch_key);
            return Err(io::Error::other("could not persist unbased stock sibling"));
        }
        return Ok(());
    };
    cloud.stock_siblings_pending.insert(
        sibling.id.clone(),
        Pending {
            archive: archive.to_owned(),
            page_key: key,
            basis,
        },
    );
    if !super::super::save_inner(state_path, cloud, true) {
        cloud.stock_siblings_pending.remove(&sibling.id);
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
        .filter_map(|(id, pending)| (pending.page_key == key).then_some(id.clone()))
        .collect::<Vec<_>>();
    captures.sort_unstable();
    for id in captures {
        if !replay_capture(
            state, client, config, cloud, state_path, doc, page, &key, &id,
        )
        .await
        {
            return false;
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
    let pending = &cloud.stock_siblings_pending[id];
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
    let response = send_paced(request.body(sibling.bytes.clone())).await;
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
    let pending = cloud
        .stock_siblings_pending
        .remove(id)
        .expect("replayed stock sibling");
    let prior = cloud
        .stock_siblings_seen
        .insert(key.to_owned(), id.to_owned());
    if !super::super::save_inner(state_path, cloud, true) {
        cloud.stock_siblings_pending.insert(id.to_owned(), pending);
        if let Some(prior) = prior {
            cloud.stock_siblings_seen.insert(key.to_owned(), prior);
        } else {
            cloud.stock_siblings_seen.remove(key);
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use axum::{
        body::Bytes,
        http::{HeaderMap, StatusCode},
        response::IntoResponse,
        routing::put,
        Json, Router,
    };
    use std::sync::{Arc, Mutex};

    const DOC: &str = "12345678-1234-4234-a123-123456789abc";
    const PAGE: &str = "87654321-4321-4321-a321-cba987654321";
    const BRANCH: &[u8] = b"stock sibling scene";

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
        queue(&mut cloud, &state_path, DOC, PAGE, &archive).unwrap();
        assert!(
            cloud.stock_siblings_pending.is_empty(),
            "a sibling cannot seed an absent page"
        );
        cloud.remember_native(&key, revision.to_owned(), Some(sha.clone()));
        cloud.pushed.insert(key.clone(), sha.clone());
        queue(&mut cloud, &state_path, DOC, PAGE, &archive).unwrap();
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
        queue(&mut cloud, &state_path, DOC, PAGE, &archive).unwrap();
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
        queue(&mut cloud, &state_path, DOC, PAGE, &archive).unwrap();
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
