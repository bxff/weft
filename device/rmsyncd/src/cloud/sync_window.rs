//! Device observation and exact byte evidence for an opted-in relay.

use super::*;
use crate::store::DocEntry;
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum Disposition {
    OnTablet,
    Fetching,
}

#[derive(Default, Deserialize)]
struct Policy {
    enabled: bool,
    #[serde(default)]
    documents: HashMap<String, Disposition>,
    #[serde(default)]
    verify: HashSet<String>,
    #[serde(default)]
    sources: HashSet<String>,
}

#[derive(Default)]
pub(super) struct SyncWindow {
    policy: Policy,
    confirmed_at: Option<u64>,
    known_documents: HashSet<String>,
    remote_opens: HashMap<String, u64>,
    opens: HashMap<String, u64>,
}

// A long gap may be caused by sleep or network loss. An open first observed
// after that gap cannot establish when the relay was reachable.
const MAX_OBSERVATION_GAP_MS: u64 = 20_000;
const MAX_OPEN_AGE_MS: u64 = 5 * 60 * 1_000;

impl SyncWindow {
    pub(super) fn holds(&self, doc: &str) -> bool {
        self.policy.enabled && self.policy.documents.get(doc) == Some(&Disposition::OnTablet)
    }

    fn fetching(&self, doc: &str) -> bool {
        self.policy.enabled && self.policy.documents.get(doc) == Some(&Disposition::Fetching)
    }

    pub(super) fn note_remote_open(&mut self, doc: &str, at: u64) {
        let latest = self.remote_opens.entry(doc.to_owned()).or_default();
        *latest = (*latest).max(at);
    }

    fn pending_open(&mut self, doc: &str, now: u64, online_since: &AtomicU64) -> Option<u64> {
        let opened = self.opens.get(doc).copied()?;
        if still_online(online_since, Some(opened))
            && now
                .checked_sub(opened)
                .is_some_and(|age| age <= MAX_OPEN_AGE_MS)
        {
            return Some(opened);
        }
        self.opens.remove(doc);
        None
    }

    fn observe(&mut self, docs: &[DocEntry], now: u64, connected_at: u64) {
        let known_documents = std::mem::replace(
            &mut self.known_documents,
            docs.iter().map(|doc| doc.id.clone()).collect(),
        );
        let previous = self.confirmed_at.replace(now);
        let Some(previous) = previous.filter(|&at| {
            connected_at != 0
                && connected_at <= at
                && now
                    .checked_sub(at)
                    .is_some_and(|gap| gap <= MAX_OBSERVATION_GAP_MS)
        }) else {
            self.opens.clear();
            return;
        };
        for doc in docs.iter().filter(|doc| {
            known_documents.contains(&doc.id) && matches!(doc.kind.as_str(), "notebook" | "pdf")
        }) {
            let Some(at) = doc.last_opened else { continue };
            if at <= previous
                || at > now
                || self
                    .remote_opens
                    .get(&doc.id)
                    .is_some_and(|remote| at <= *remote)
            {
                continue;
            }
            self.opens.insert(doc.id.clone(), at);
        }
    }
}

pub(super) fn now_ms() -> Option<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

pub(super) async fn refresh(
    store: &Store,
    client: &reqwest::Client,
    config: &CloudConfig,
    window: &mut SyncWindow,
    online_since: &AtomicU64,
) -> bool {
    let policy = async {
        let response = client
            .get(format!("{}/api/sync-window", config.url))
            .header("x-device-token", &config.token)
            .send()
            .await
            .ok()?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            // An opted-in pairing may be reaching an old replica during a
            // rollout. Only an explicit disabled response releases its holds.
            return (!window.policy.enabled).then(Policy::default);
        }
        if !response.status().is_success() {
            return None;
        }
        bounded_json(response, 8 * 1024 * 1024).await
    }
    .await;
    let Some(policy) = policy else {
        // Keep known upload holds on failure, but never renew invalid online
        // observations across this interval.
        window.confirmed_at = None;
        window.opens.clear();
        window.policy.sources.clear();
        return false;
    };
    let changed =
        window.policy.enabled != policy.enabled || window.policy.documents != policy.documents;
    window.policy = policy;
    if !window.policy.enabled {
        window.confirmed_at = None;
        window.opens.clear();
    } else if let Some(now) = now_ms() {
        window.observe(
            &store.list_documents(),
            now,
            online_since.load(Ordering::Acquire),
        );
    }
    changed
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum CompletionAvailability {
    Ready,
    OnTablet,
}

#[derive(Deserialize)]
struct Completion {
    availability: CompletionAvailability,
}

#[derive(Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Evidence {
    pages: Vec<PageEvidence>,
    source_sha256: Option<String>,
    opened_at: Option<u64>,
    pending_edits: bool,
}

#[derive(Serialize, PartialEq, Eq)]
struct PageEvidence {
    id: String,
    sha256: Option<String>,
    assets: Vec<AssetEvidence>,
}

#[derive(Serialize, PartialEq, Eq)]
struct AssetEvidence {
    name: String,
    sha256: String,
}

fn sha256_file(path: &Path) -> std::io::Result<Option<(String, crate::store::FileStamp)>> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        _ => return Err(std::io::Error::other("not a regular file")),
    }
    let mut file = std::fs::File::open(path)?;
    let stamp = crate::store::FileStamp::from_metadata(&file.metadata()?)
        .ok_or_else(|| std::io::Error::other("missing file identity"))?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher)?;
    let current = std::fs::symlink_metadata(path)?;
    if !current.is_file()
        || crate::store::FileStamp::from_metadata(&current).as_ref() != Some(&stamp)
    {
        return Err(std::io::Error::other("file changed while reading"));
    }
    Ok(Some((hex::encode(hasher.finalize()), stamp)))
}

fn collect_evidence(
    store: &Store,
    cloud: &CloudState,
    doc: &DocEntry,
    opened_at: Option<u64>,
) -> Option<Evidence> {
    if !crate::watch::is_uuid(&doc.id)
        || cloud.page_install_intents_unavailable
        || cloud.asset_install_intents_unavailable
    {
        return None;
    }
    let mut pages = Vec::new();
    for page in &doc.pages {
        if !crate::watch::is_uuid(&page.id) {
            return None;
        }
        let key = format!("{}/{}", doc.id, page.id);
        if cloud.deferred_pages.contains_key(&key)
            || cloud.pages_needing_revision_check.contains(&key)
            || cloud
                .page_install_intents
                .as_ref()
                .is_some_and(|intents| intents.is_pending(&key))
        {
            return None;
        }
        let sha256 = sha256_file(&store.page_path(&doc.id, &page.id))
            .ok()?
            .map(|(digest, _)| digest);
        if let Some(digest) = &sha256 {
            let basis = cloud
                .revisions
                .get(&key)
                .map(String::as_str)
                .unwrap_or_default();
            if !should_skip_push(basis, cloud.pushed.get(&key).map(String::as_str), digest) {
                return None;
            }
        }
        let directory = store.xochitl_dir.join(&doc.id).join(&page.id);
        let mut assets = Vec::new();
        match std::fs::read_dir(&directory) {
            Ok(entries) => {
                for entry in entries {
                    let entry = entry.ok()?;
                    let name = entry.file_name().into_string().ok()?;
                    if !crate::store::valid_asset_filename(&name) {
                        continue;
                    }
                    let asset_key = format!("{key}/{name}");
                    if cloud
                        .asset_install_intents
                        .as_ref()
                        .is_some_and(|intents| intents.is_pending(&asset_key))
                    {
                        return None;
                    }
                    let path = entry.path();
                    let path = if entry.file_type().ok()?.is_symlink() {
                        linked_live_asset(&path)?.0
                    } else {
                        path
                    };
                    let (digest, _) = sha256_file(&path).ok()??;
                    if cloud.asset_digests.get(&asset_key) != Some(&digest) {
                        return None;
                    }
                    assets.push(AssetEvidence {
                        name,
                        sha256: digest,
                    });
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
        if sha256.is_none() && !assets.is_empty() {
            return None;
        }
        assets.sort_unstable_by(|a, b| a.name.cmp(&b.name));
        pages.push(PageEvidence {
            id: page.id.clone(),
            sha256,
            assets,
        });
    }
    pages.sort_unstable_by(|a, b| a.id.cmp(&b.id));
    let source_sha256 = if doc.kind == "pdf" {
        let source = store.xochitl_dir.join(format!("{}.pdf", doc.id));
        let mtime = mtime_ms(&source)?;
        if cloud.files.get(&doc.id) != Some(&mtime) {
            return None;
        }
        let (digest, _) = sha256_file(&source).ok()??;
        Some(digest)
    } else {
        None
    };
    Some(Evidence {
        pages,
        source_sha256,
        opened_at,
        pending_edits: false,
    })
}

pub(super) async fn process(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    exclusions: &HashSet<String>,
    online_since: &AtomicU64,
) -> bool {
    if !cloud.sync_window.policy.enabled {
        return false;
    }
    let docs = state.store.list_documents();
    let excluded = expand_exclusions(&docs, exclusions);
    let mut candidates: Vec<_> = docs
        .iter()
        .filter(|doc| {
            matches!(doc.kind.as_str(), "notebook" | "pdf")
                && !excluded.contains(&doc.id)
                && (cloud.sync_window.fetching(&doc.id)
                    || cloud.sync_window.opens.contains_key(&doc.id)
                    || cloud.sync_window.policy.verify.contains(&doc.id))
        })
        .collect();
    candidates.sort_unstable_by_key(|doc| !cloud.sync_window.fetching(&doc.id));
    let sources_only: Vec<_> = docs
        .iter()
        .filter(|doc| {
            doc.kind == "pdf"
                && cloud.sync_window.policy.sources.contains(&doc.id)
                && !excluded.contains(&doc.id)
                && !cloud.sync_window.fetching(&doc.id)
                && !cloud.sync_window.holds(&doc.id)
        })
        .collect();
    let mut resident_sources = None;
    if !sources_only.is_empty() {
        let resident = fetch_resident_sources(client, config).await;
        if let Some(resident) = &resident {
            for doc in sources_only {
                if !resident.contains(&doc.id) {
                    // The browser requested only a missing PDF background.
                    // Confirm absence against the live relay before clearing
                    // a good upload receipt or touching the source file.
                    cloud.files.remove(&doc.id);
                    push_file(state, client, config, cloud, &doc.id, &mut None).await;
                }
            }
        }
        resident_sources = Some(resident);
    }
    let mut verified = false;
    for doc in candidates {
        let doc_id = &doc.id;
        let opened_at =
            now_ms().and_then(|now| cloud.sync_window.pending_open(doc_id, now, online_since));
        if cloud.sync_window.holds(doc_id) {
            if opened_at.is_none() || !still_online(online_since, opened_at) {
                continue;
            }
            let response = client
                .post(format!("{}/api/documents/{doc_id}/fetch", config.url))
                .header("x-device-token", &config.token)
                .send()
                .await;
            if !response.is_ok_and(|r| r.status().is_success()) {
                continue;
            }
            cloud
                .sync_window
                .policy
                .documents
                .insert(doc_id.clone(), Disposition::Fetching);
        }
        for page in &doc.pages {
            if push_page(state, client, config, cloud, doc_id, &page.id).await {
                // The relay can canonicalize accepted native bytes at the
                // same revision. Normal dedup correctly suppresses another
                // PUT, but expiry requires the tablet to hold those bytes.
                let key = format!("{doc_id}/{}", page.id);
                let normalized = cloud
                    .revisions
                    .get(&key)
                    .and_then(|revision| cloud.accepted_native_sha(&key, revision))
                    .zip(cloud.pushed.get(&key))
                    .is_some_and(|(accepted, pushed)| accepted != pushed);
                if normalized {
                    pull_page(state, client, config, cloud, doc_id, &page.id).await;
                }
            }
            push_assets(state, client, config, cloud, doc_id, &page.id).await;
            push_thumbnail(state, client, config, cloud, doc_id, &page.id).await;
        }
        if doc.kind == "pdf"
            && cloud.sync_window.fetching(doc_id)
            && cloud.files.contains_key(doc_id)
        {
            // A previously confirmed source may be gone after an eviction.
            // Keep the dedup across transport failures and while a restored
            // source is present.
            let resident = match &resident_sources {
                Some(resident) => resident,
                None => resident_sources.insert(fetch_resident_sources(client, config).await),
            };
            if resident.as_ref().is_some_and(|docs| !docs.contains(doc_id)) {
                cloud.files.remove(doc_id);
            }
        }
        // The relay applies its source budget and any separately verified
        // restore. A pending fetch cannot bypass those admission constraints.
        push_file(state, client, config, cloud, doc_id, &mut None).await;
        let Some(mut evidence) = collect_evidence(&state.store, cloud, doc, opened_at) else {
            continue;
        };
        let Some(current) = state
            .store
            .list_documents()
            .into_iter()
            .find(|d| d.id == *doc_id && d.kind == doc.kind)
        else {
            continue;
        };
        if collect_evidence(&state.store, cloud, &current, opened_at).as_ref() != Some(&evidence) {
            continue;
        }
        if opened_at.is_none()
            || now_ms()
                .and_then(|now| cloud.sync_window.pending_open(doc_id, now, online_since))
                .is_none()
        {
            if !cloud.sync_window.fetching(doc_id)
                && !cloud.sync_window.policy.verify.contains(doc_id)
            {
                continue;
            }
            evidence.opened_at = None;
        }
        let response = client
            .post(format!(
                "{}/api/documents/{doc_id}/sync-complete",
                config.url
            ))
            .header("x-device-token", &config.token)
            .json(&evidence)
            .send()
            .await;
        let Ok(response) = response else { continue };
        if !response.status().is_success() {
            continue;
        }
        let Some(completion) = bounded_json::<Completion>(response, 4096).await else {
            continue;
        };
        cloud.sync_window.opens.remove(doc_id);
        let documents = &mut cloud.sync_window.policy.documents;
        match completion.availability {
            CompletionAvailability::Ready => {
                documents.remove(doc_id);
            }
            CompletionAvailability::OnTablet => {
                documents.insert(doc_id.clone(), Disposition::OnTablet);
            }
        }
        verified |= cloud.sync_window.policy.verify.remove(doc_id);
    }
    verified
}

fn still_online(online_since: &AtomicU64, opened_at: Option<u64>) -> bool {
    let connected_at = online_since.load(Ordering::Acquire);
    connected_at != 0 && opened_at.is_some_and(|at| connected_at <= at)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::State,
        http::StatusCode,
        routing::{get, post},
        Json, Router,
    };
    use std::sync::Mutex;

    const DOC: &str = "11111111-1111-4111-a111-111111111111";
    const PAGE: &str = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";

    fn store(opened_at: u64) -> (tempfile::TempDir, Store) {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(
            root.path().join(format!("{DOC}.metadata")),
            serde_json::json!({
                "type": "DocumentType", "lastOpened": opened_at.to_string(), "visibleName": "Tablet notes",
            }).to_string(),
        ).unwrap();
        std::fs::write(
            root.path().join(format!("{DOC}.content")),
            serde_json::json!({"cPages":{"pages":[{"id":PAGE}]}}).to_string(),
        )
        .unwrap();
        let store = Store::new(root.path().to_path_buf());
        (root, store)
    }

    #[test]
    fn only_observes_new_local_opens_during_a_recent_connected_interval() {
        let (_root, store) = store(90);
        let mut docs = store.list_documents();
        let mut window = SyncWindow::default();
        window.observe(&docs, 100, 50);
        assert!(window.opens.is_empty());

        docs[0].last_opened = Some(105);
        window.note_remote_open(DOC, 105);
        window.observe(&docs, 110, 50);
        assert!(window.opens.is_empty());

        docs[0].last_opened = Some(112);
        window.observe(&docs, 115, 50);
        assert_eq!(window.opens.remove(DOC), Some(112));

        docs[0].last_opened = Some(117);
        window.observe(&docs, 130, 120);
        assert!(window.opens.is_empty());

        docs[0].last_opened = Some(135);
        window.observe(&docs, 130 + MAX_OBSERVATION_GAP_MS + 1, 120);
        assert!(window.opens.is_empty());

        let connected = AtomicU64::new(120);
        assert!(still_online(&connected, Some(135)));
        connected.store(140, Ordering::Release);
        assert!(!still_online(&connected, Some(135)));
    }

    #[tokio::test]
    async fn verified_fetch_transitions_from_held_to_completion_with_exact_evidence() {
        let (_root, store) = store(115);
        let docs = store.list_documents();
        assert_eq!(docs[0].pages[0].id, PAGE);
        let state = AppState {
            store,
            dbus: None,
            events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(),
            model: String::new(),
            templates_dir: PathBuf::new(),
        };

        type Calls = Arc<Mutex<Vec<serde_json::Value>>>;
        let calls: Calls = Arc::new(Mutex::new(Vec::new()));
        let router = Router::new()
            .route(
                "/api/sync-window",
                get(|| async {
                    Json(serde_json::json!({"enabled": true, "documents": {(DOC): "on-tablet"}}))
                }),
            )
            .route(
                "/api/documents/{doc}/fetch",
                post(|State(calls): State<Calls>| async move {
                    calls.lock().unwrap().push(serde_json::json!("fetch"));
                    StatusCode::ACCEPTED
                }),
            )
            .route(
                "/api/documents/{doc}/sync-complete",
                post(
                    |State(calls): State<Calls>, Json(body): Json<serde_json::Value>| async move {
                        let mut calls = calls.lock().unwrap();
                        calls.push(body);
                        let status = if calls.len() == 2 {
                            StatusCode::CONFLICT
                        } else {
                            StatusCode::OK
                        };
                        (status, Json(serde_json::json!({"availability":"ready"})))
                    },
                ),
            )
            .with_state(calls.clone());
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", socket.local_addr().unwrap()),
            token: "device".into(),
        };
        let relay = tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });
        let client = reqwest::Client::new();
        let mut cloud = CloudState::default();
        let connected = AtomicU64::new(100);

        assert!(
            refresh(
                &state.store,
                &client,
                &config,
                &mut cloud.sync_window,
                &connected
            )
            .await
        );
        assert!(cloud.sync_window.holds(DOC));
        assert!(!push_page(&state, &client, &config, &mut cloud, DOC, PAGE).await);
        process(
            &state,
            &client,
            &config,
            &mut cloud,
            &HashSet::new(),
            &connected,
        )
        .await;
        assert!(calls.lock().unwrap().is_empty());

        let opened = now_ms().unwrap();
        cloud.sync_window.opens.insert(DOC.into(), opened);
        process(
            &state,
            &client,
            &config,
            &mut cloud,
            &HashSet::new(),
            &connected,
        )
        .await;
        assert_eq!(cloud.sync_window.opens.get(DOC), Some(&opened));
        process(
            &state,
            &client,
            &config,
            &mut cloud,
            &HashSet::new(),
            &connected,
        )
        .await;
        assert!(cloud.sync_window.opens.is_empty());
        assert!(!cloud.sync_window.holds(DOC));
        assert_eq!(
            *calls.lock().unwrap(),
            vec![
                serde_json::json!("fetch"),
                serde_json::json!({
                    "pages": [{"id": PAGE, "sha256": null, "assets": []}],
                    "sourceSha256": null, "openedAt": opened, "pendingEdits": false,
                }),
                serde_json::json!({
                    "pages": [{"id": PAGE, "sha256": null, "assets": []}],
                    "sourceSha256": null, "openedAt": opened, "pendingEdits": false,
                })
            ],
        );
        calls.lock().unwrap().clear();
        cloud.sync_window.policy.verify.insert(DOC.into());
        connected.store(0, Ordering::Release);
        assert!(
            process(
                &state,
                &client,
                &config,
                &mut cloud,
                &HashSet::new(),
                &connected,
            )
            .await
        );
        assert_eq!(
            *calls.lock().unwrap(),
            vec![serde_json::json!({
                "pages": [{"id": PAGE, "sha256": null, "assets": []}],
                "sourceSha256": null, "openedAt": null, "pendingEdits": false,
            })],
        );
        relay.abort();
    }

    #[tokio::test]
    async fn source_only_fetch_preserves_dedup_until_live_inventory_confirms_absence() {
        use axum::{response::IntoResponse, routing::put};
        use std::sync::atomic::AtomicUsize;

        let (_root, store) = store(115);
        std::fs::write(
            store.xochitl_dir.join(format!("{DOC}.content")),
            serde_json::json!({"fileType":"pdf","cPages":{"pages":[{"id":PAGE}]}}).to_string(),
        )
        .unwrap();
        let source = store.xochitl_dir.join(format!("{DOC}.pdf"));
        std::fs::write(&source, b"original PDF").unwrap();
        let state = AppState {
            store,
            dbus: None,
            events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(),
            model: String::new(),
            templates_dir: PathBuf::new(),
        };
        let discovery = Arc::new(AtomicUsize::new(0));
        let uploads = Arc::new(AtomicUsize::new(0));
        let router = Router::new()
            .route(
                "/api/sources",
                get({
                    let discovery = discovery.clone();
                    move || async move {
                        match discovery.load(Ordering::Acquire) {
                            0 => StatusCode::SERVICE_UNAVAILABLE.into_response(),
                            1 => Json(serde_json::json!({"docs":[DOC]})).into_response(),
                            _ => Json(serde_json::json!({"docs":[]})).into_response(),
                        }
                    }
                }),
            )
            .route(
                "/api/documents/{doc}/file",
                put({
                    let uploads = uploads.clone();
                    |body: axum::body::Bytes| async move {
                        assert_eq!(body.as_ref(), b"original PDF");
                        uploads.fetch_add(1, Ordering::Relaxed);
                        Json(serde_json::json!({"ok":true}))
                    }
                }),
            );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", socket.local_addr().unwrap()),
            token: "device".into(),
        };
        let relay = tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });
        let client = reqwest::Client::new();
        let mut cloud = CloudState::default();
        cloud.sync_window.policy.enabled = true;
        cloud.sync_window.policy.sources.insert(DOC.into());
        cloud.files.insert(DOC.into(), mtime_ms(&source).unwrap());
        let connected = AtomicU64::new(0);
        for result in 0..=2 {
            discovery.store(result, Ordering::Release);
            assert!(
                !process(
                    &state,
                    &client,
                    &config,
                    &mut cloud,
                    &HashSet::new(),
                    &connected
                )
                .await
            );
            assert_eq!(uploads.load(Ordering::Relaxed), usize::from(result == 2));
            assert_eq!(cloud.files.get(DOC).copied(), mtime_ms(&source));
            assert!(cloud.revisions.is_empty());
        }
        relay.abort();
    }

    #[test]
    fn unacknowledged_native_edit_is_not_completion_evidence() {
        let (_root, store) = store(100);
        let docs = store.list_documents();
        let path = store.page_path(DOC, PAGE);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"unacknowledged tablet edit").unwrap();
        assert!(collect_evidence(&store, &CloudState::default(), &docs[0], Some(100)).is_none());
    }
}
