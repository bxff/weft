//! Cloud sync loop: mirror local pages to the hosted store and pull foreign
//! changes back. Conflicts resolve by writing cloud bytes locally and letting
//! xochitl CRDT-merge them; the merged file pushes back on its own change event.
//! Pairing config lives in cloud.json ({url, token}); no config = loop disabled.

use base64::Engine;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{atomic::{AtomicBool, Ordering}, Arc};
use std::time::Duration;
use tokio::sync::Notify;

use crate::recovery::{self, AssetDigest, Checkpoint};
use crate::server::AppState;
use crate::store::{NotebookView, PageProjection, Store, WriteError};

mod asset_install;
mod pdf_import;
mod stock_recovery;
mod sync_window;
use asset_install::{AssetHead, AssetLineageBasis};
use stock_recovery::{retry_stock_recovery, stage_stock_recovery, upload_stock_recovery, ObservationJournal};

const ASSET_LINEAGE: &str = "x-weft-asset-lineage";
const CLIENT_ID: &str = "rmsyncd";
const NATIVE_SCENE_MERGE: &str = "x-weft-native-scene-merge";
const NATIVE_SYNC_PROOF: &str = "x-weft-native-sync-proof";
const NATIVE_HISTORY: &str = "x-weft-native-history";
const NATIVE_BASE_VERIFIED: &str = "x-weft-native-base-verified";

/// Largest source file (PDF) the daemon reads + uploads. Must match the server
/// cap (PUT /api/documents/:doc/file, 128 MiB): a larger file is 413-rejected
/// and can never sync, and reading it into RAM would OOM the 1-2 GB tablet.
const MAX_SOURCE_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Default)]
struct RelayWake {
    pages: Notify,
    docs: Notify,
    assets: Notify,
}

/// Wake each replica immediately on relay changes. Polling still covers
/// missed notifications and outbound work while the socket reconnects.
async fn ws_wake_loop(
    config: CloudConfig,
    replicas: Vec<Arc<RelayWake>>,
    online_since: Arc<std::sync::atomic::AtomicU64>,
    inventory_connection: Arc<std::sync::atomic::AtomicU64>,
) {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::Message;

    let base = config.url.trim_end_matches('/');
    let ws_url = if let Some(rest) = base.strip_prefix("https") {
        format!("wss{rest}/ws")
    } else if let Some(rest) = base.strip_prefix("http") {
        format!("ws{rest}/ws")
    } else {
        format!("{base}/ws")
    };

    let mut backoff = 1u64;
    loop {
        let connect = async {
            let mut req = ws_url.as_str().into_client_request()?;
            req.headers_mut()
                .insert("x-device-token", config.token.parse()?);
            tokio_tungstenite::connect_async(req).await
        };
        // bound the connect: an unbounded handshake on half-up wifi wedges the
        // reconnect loop
        let connected = tokio::time::timeout(Duration::from_secs(30), connect).await;
        match connected {
            Err(_) => {
                eprintln!("cloud: ws connect timed out");
            }
            Ok(Ok((stream, _))) => {
                backoff = 1;
                online_since.store(sync_window::now_ms().unwrap_or(0), std::sync::atomic::Ordering::Release);
                eprintln!("cloud: ws connected -> {ws_url}");
                // A reconnect may mean the server restarted with new push logic.
                // Bust the doc-list digest so the next tick re-pushes once
                // (idempotent), otherwise a server-side fix waits for the tablet
                // tree to change before it sees a push.
                inventory_connection.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                // An asset change sent while disconnected is not in the page
                // feed. Compare its current marker as soon as we reconnect.
                for replica in &replicas {
                    replica.assets.notify_one();
                }
                // Heartbeat: a wifi-sleep half-open TCP leaves next() blocking
                // forever with no Close/Err, killing the fast path for the whole
                // process life. Ping every PING; a Ping unanswered by the next
                // tick means the link is dead. Split so Pings and frame reads
                // don't alias the same &mut in the select.
                use futures_util::SinkExt;
                const PING: Duration = Duration::from_secs(20);
                let (mut write, mut read) = stream.split();
                let mut ping = tokio::time::interval(PING);
                let mut awaiting_pong = false;
                loop {
                    tokio::select! {
                        msg = read.next() => match msg {
                            Some(Ok(Message::Text(t))) => {
                                // Route by the exact `type` field, not a substring
                                // scan: frames echo a client-controlled
                                // originClientId that could otherwise misroute an
                                // edit. A spurious poke is harmless (pulls are
                                // idempotent).
                                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&t) {
                                    let event = v.get("type").and_then(|x| x.as_str());
                                    for replica in &replicas {
                                        match event {
                                            Some("doc.list.changed") => replica.docs.notify_one(),
                                            Some("page.asset.changed") => replica.assets.notify_one(),
                                            Some("page.changed" | "ops.appended") => replica.pages.notify_one(),
                                            _ => {}
                                        }
                                    }
                                }
                            }
                            Some(Ok(Message::Pong(_))) => awaiting_pong = false,
                            Some(Ok(Message::Ping(_))) => {} // tungstenite auto-pongs
                            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                            _ => {}
                        },
                        _ = ping.tick() => {
                            if awaiting_pong {
                                eprintln!("cloud: ws ping unanswered; reconnecting");
                                break;
                            }
                            if write.send(Message::Ping(Default::default())).await.is_err() {
                                break;
                            }
                            awaiting_pong = true;
                        }
                    }
                }
                online_since.store(0, std::sync::atomic::Ordering::Release);
                eprintln!("cloud: ws disconnected; reconnecting");
            }
            Ok(Err(e)) => eprintln!("cloud: ws connect failed ({e})"),
        }
        tokio::time::sleep(Duration::from_secs(backoff)).await;
        backoff = (backoff * 2).min(30);
    }
}

#[derive(Deserialize, Clone)]
pub struct CloudConfig {
    pub url: String,
    pub token: String,
}

enum InventoryProtocol {
    Legacy,
    Guarded(String),
}

#[derive(Serialize, Deserialize, Default)]
struct CloudState {
    #[cfg(target_os = "linux")]
    #[serde(skip)]
    native_editor: Option<(Store, crate::dbus::Bus)>,
    #[cfg(target_os = "linux")]
    #[serde(skip)]
    editor_archive: Option<PathBuf>,
    /// Which cloud this state belongs to: hash of url+token. The maps below are
    /// dedup caches against that cloud; a mismatched identity on load resets the
    /// state so a repointed/wiped cloud gets a full re-push instead of silently
    /// suppressing every push as "already synced".
    #[serde(default)]
    cloud_identity: String,
    #[serde(default)]
    inventory_revision_required: bool,
    #[serde(skip)]
    inventory_capability_pending: bool,
    #[serde(skip)]
    inventory_protocol: Option<InventoryProtocol>,
    /// Inventory acknowledgments belong to this replica and connection.
    #[serde(skip)]
    inventory_connection: Arc<std::sync::atomic::AtomicU64>,
    #[serde(skip)]
    accepted_inventory_body: Option<(u64, String)>,
    #[serde(skip)]
    partial_inventory: bool,
    #[serde(skip)]
    paired_catalogues: bool,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    native_page_projections: HashMap<String, PageProjection>,
    #[serde(skip)]
    page_projection_pending: bool,
    #[serde(skip)]
    stock_recovery_dir: Option<PathBuf>,
    #[serde(skip)]
    stock_recovery_after: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    stock_retained_assets: HashMap<String, String>,
    #[cfg(target_os = "linux")]
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    stock_siblings_pending: HashMap<String, stock_recovery::sibling::Pending>,
    #[cfg(target_os = "linux")]
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    stock_siblings_observed: HashMap<String, stock_recovery::sibling::Pending>,
    #[cfg(target_os = "linux")]
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    stock_siblings_seen: HashMap<String, String>,
    #[cfg(target_os = "linux")]
    #[serde(default, skip_serializing_if = "HashSet::is_empty")]
    stock_siblings_unbased: HashSet<String>,
    #[serde(skip)]
    stock_recovery_held: Option<Arc<AtomicBool>>,
    #[serde(skip)]
    stock_observations: Option<ObservationJournal>,
    #[cfg(target_os = "linux")]
    #[serde(skip)]
    observation_replay: Option<crate::paired::ObservationAdmission>,
    #[serde(skip)]
    sync_window: sync_window::SyncWindow,
    /// "doc/page" -> last cloud revision we are based on
    revisions: HashMap<String, String>,
    /// Exact relay bytes at an accepted revision. `pushed` tracks submitted
    /// tablet bytes and can differ when a write was merged or normalized.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    accepted_native: HashMap<String, NativeBasis>,
    #[serde(default)]
    native_sync_proof: bool,
    #[serde(default)]
    native_history: bool,
    #[serde(default)]
    asset_lineage: bool,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    asset_heads: HashMap<String, AssetHead>,
    /// In-memory install path, derived from the configured relay identity.
    #[serde(skip)]
    recovery_root: Option<PathBuf>,
    /// Set only as a retry hint, not an acknowledgment or a completion marker.
    #[serde(skip)]
    transient_upload_failure: bool,
    #[serde(skip)]
    recovery_budget: Option<recovery::Budget>,
    #[serde(skip)]
    recovery_after: Option<String>,
    // Inspect a page at most once per process, even while relay I/O retries.
    #[serde(skip)]
    recovery_reclaim_checked: HashSet<String>,
    /// Last asset generation applied independently of native page revisions.
    #[serde(default)]
    pulled_asset_revisions: HashMap<String, String>,
    /// Asset catalogues applied to live notebooks in this process. Not a
    /// recovery certificate; re-scan on startup if any files went missing.
    #[serde(skip)]
    live_asset_revisions: HashMap<String, String>,
    #[serde(skip)]
    live_assets_pending: bool,
    #[serde(skip)]
    asset_upload_wakes: HashSet<String>,
    /// A failed head check also holds asset reconciliation until a native
    /// read verifies this page again.
    #[serde(skip)]
    pages_needing_revision_check: HashSet<String>,
    /// Durable recovery/asset generations observed this run; populated lazily.
    #[serde(skip)]
    protected: HashMap<String, (String, String)>,
    /// "doc/page" -> sha256 of the .rm content last successfully PUT. Op-mode
    /// dedup: an op-mode page's revision is an op-head marker ("ops:N") that
    /// never equals the local sha, so `base == local_rev` always misses and the
    /// daemon would re-PUT every tick. Compare the last-pushed content hash
    /// instead. Consulted only for op-mode (blob-mode short-circuits on
    /// `base == local_rev`); empty for pages never pushed.
    #[serde(default)]
    pushed: HashMap<String, String>,
    /// Confirmed merge refusals. These are retryable local edits, NOT page
    /// acknowledgements. Persist with the feed cursor that defers them.
    #[serde(default)]
    deferred_pages: HashMap<String, DeferredPage>,

    /// "doc/page" -> mtime (ms) of the last thumbnail we pushed (dedup)
    #[serde(default)]
    thumbnails: HashMap<String, u64>,
    /// "doc/page/name" -> mtime (ms) of the last asset file pushed (dedup).
    /// Separate from the page hash so reconcile_all can retry a failed asset PUT
    /// independently: otherwise a transient asset failure left the page deduped
    /// and the cloud stayed missing the image until the ink was re-edited.
    #[serde(default)]
    assets: HashMap<String, u64>,
    /// Hashes for bytes this daemon confirmed upstream or installed locally.
    /// Kept beside the old mtime map so older daemons can still read the state.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    asset_digests: HashMap<String, String>,
    #[serde(skip)]
    asset_install_intents: Option<asset_install::Intents>,
    #[serde(skip)]
    asset_install_intents_unavailable: bool,
    #[serde(skip)]
    page_install_intents: Option<asset_install::Intents>,
    #[serde(skip)]
    page_install_intents_unavailable: bool,
    /// Verified local file generations. Recheck against the digest on startup.
    #[serde(skip)]
    asset_file_stamps: HashMap<String, crate::store::FileStamp>,
    /// doc -> mtime (ms) of the last source file (PDF) we pushed (dedup)
    #[serde(default)]
    files: HashMap<String, u64>,
    /// template name -> mtime (ms) we pushed (dedup)
    #[serde(default)]
    templates: HashMap<String, u64>,
    /// "{doc}:name" / "{doc}:parent" / "{doc}:t:{page}" -> highest cloud field
    /// stamp already applied locally. Stamped registers (web renames, moves,
    /// template picks) apply by stamp, not whole-doc lastModified: a tablet
    /// content edit bumps local lm and would otherwise refuse a web move forever.
    #[serde(default)]
    applied_meta: HashMap<String, u64>,
    /// Exact name and parent values that accompanied those acknowledgments.
    #[serde(default)]
    applied_meta_values: HashMap<String, String>,
    /// The applied value and stamp a pending native edit departed from.
    #[serde(default)]
    native_meta_bases: HashMap<String, (String, u64)>,
    #[serde(skip)]
    applied_meta_pending: Option<PathBuf>,
    /// change-feed cursor
    since: u64,
    /// The exclusion set as of the last successful fetch. A doc present here but
    /// absent from a fresh fetch was re-included by the user and is pushed with
    /// top priority.
    #[serde(default)]
    exclusions: Vec<String>,
}

#[derive(Clone, Deserialize, Serialize)]
struct NativeBasis {
    revision: String,
    sha256: String,
}

impl CloudState {
    fn accepted_native_sha<'a>(&'a self, key: &str, revision: &'a str) -> Option<&'a str> {
        if recovery::is_digest(revision) {
            return Some(revision); // legacy blobs are content-addressed
        }
        self.accepted_native.get(key).filter(|basis| basis.revision == revision && recovery::is_digest(&basis.sha256))
            .map(|basis| basis.sha256.as_str())
    }

    fn remember_native(&mut self, key: &str, revision: String, sha256: Option<String>) {
        if let Some(sha256) = sha256 {
            self.accepted_native.insert(key.to_owned(), NativeBasis { revision: revision.clone(), sha256 });
        } else if self.accepted_native.get(key).is_some_and(|basis| basis.revision != revision) {
            self.accepted_native.remove(key);
        }
        self.revisions.insert(key.to_owned(), revision);
    }

    fn response_uses_native_proof(&mut self, response: &reqwest::Response) -> Option<bool> {
        match response.headers().get(NATIVE_SYNC_PROOF) {
            Some(value) if value == "1" => {
                self.native_sync_proof = true;
                Some(true)
            }
            None if !self.native_sync_proof => Some(false),
            _ => None,
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum PageMergeRefusalReason {
    MissingTabletBase,
    AmbiguousTabletInk,
    UnresolvedTextAuthor,
    UnresolvedTextIdentity,
    UnsupportedNativeTextValue,
}

#[derive(Debug, Serialize, Deserialize)]
struct PageMergeRefusal {
    #[serde(rename = "currentRevision")]
    revision: String,
    reason: PageMergeRefusalReason,
    #[serde(rename = "recoveryAssets", default, skip_serializing_if = "Vec::is_empty")]
    recovery_assets: Vec<String>,
    #[serde(rename = "recoveryId", default, skip_serializing_if = "Option::is_none")]
    recovery_id: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct DeferredPage {
    local_sha256: String,
    base_revision: String,
    refusal: PageMergeRefusal,
    // A retained receipt survives a transient failure, but only the current
    // attempt may supply fresh proof for a different feed revision.
    #[serde(skip)]
    confirmed_this_attempt: bool,
}

/// True for an op-mode page revision ("ops:N"), false for a blob-mode revision
/// (sha256 of the stored bytes). The empty revision (never pushed) is blob-mode.
fn is_op_mode(revision: &str) -> bool {
    revision.starts_with("ops:")
}

/// Whether push_page can skip a PUT because the cloud already holds this exact
/// content. Two regimes:
///  - blob mode (`base` not "ops:"): the cloud revision is the content sha, so
///    `base == local_rev` proves the cloud holds this file.
///  - op mode (`base` starts with "ops:"): the revision is an op-head marker
///    that never equals a content sha, so compare `local_rev` against the
///    last-pushed content hash; equal means byte-unchanged since our push.
/// Empty base (never pushed) is blob-mode, so the first push always fires.
fn should_skip_push(base: &str, last_pushed: Option<&str>, local_rev: &str) -> bool {
    if is_op_mode(base) {
        last_pushed == Some(local_rev)
    } else {
        base == local_rev
    }
}

fn mtime_ms(path: &std::path::Path) -> Option<u64> {
    crate::store::modified_since_epoch(path).map(|d| d.as_millis() as u64)
}

fn mtime_value_ms(value: std::time::SystemTime) -> Option<u64> {
    value.duration_since(std::time::UNIX_EPOCH).ok().map(|elapsed| elapsed.as_millis() as u64)
}

pub fn load_config(path: &PathBuf) -> Option<CloudConfig> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

/// Identity of the cloud a state file was built against: hash(url|token).
/// Hashed so the token never sits in the state file in the clear.
fn cloud_identity(config: &CloudConfig) -> String {
    crate::store::sha256_hex(format!("{}|{}", config.url, config.token).as_bytes())
}

/// Dedup maps are only valid against the cloud they were built with. A different
/// url/token (repoint, re-pair, wiped server) must start from scratch, else
/// every push is silently suppressed as "already synced". Pre-identity state
/// files (empty identity) are also reset: the source cloud is unknown.
fn reconcile_state_identity(loaded: CloudState, identity: &str) -> CloudState {
    if loaded.cloud_identity == identity {
        return loaded;
    }
    if !loaded.revisions.is_empty() || !loaded.pushed.is_empty() {
        eprintln!("cloud: config identity changed; resetting sync state (full re-push)");
    }
    CloudState {
        cloud_identity: identity.to_string(),
        ..CloudState::default()
    }
}

fn load_asset_install_intents(state_path: &Path, store: &Store, cloud: &mut CloudState) {
    let opened = asset_install::Intents::open(state_path, &cloud.cloud_identity).and_then(|intents| {
        intents.recover_asset_heads(&mut cloud.asset_heads)?;
        Ok(intents)
    });
    match opened {
        Ok(mut intents) => {
            intents.recover(store, &mut cloud.asset_digests);
            cloud.asset_lineage |= !cloud.asset_heads.is_empty();
            cloud.asset_install_intents = Some(intents);
            cloud.asset_install_intents_unavailable = false;
        }
        Err(error) => {
            if !cloud.asset_install_intents_unavailable {
                eprintln!("cloud: could not open first-page asset intents ({error}); holding asset uploads");
            }
            cloud.asset_install_intents = None;
            cloud.asset_install_intents_unavailable = true;
        }
    }
}

fn load_page_install_intents(state_path: &Path, store: &Store, cloud: &mut CloudState) {
    match asset_install::Intents::open_pages(state_path, &cloud.cloud_identity) {
        Ok(mut intents) => {
            intents.recover_pages(store, &cloud.pushed);
            cloud.page_install_intents = Some(intents);
            cloud.page_install_intents_unavailable = false;
        }
        Err(error) => {
            if !cloud.page_install_intents_unavailable {
                eprintln!("cloud: could not open first-page intents ({error}); holding native uploads");
            }
            cloud.page_install_intents_unavailable = true;
        }
    }
}

struct SyncReplica {
    state: AppState,
    config: CloudConfig,
    state_path: PathBuf,
    paired_catalogues: bool,
    #[cfg(target_os = "linux")]
    stock: Option<(Arc<crate::paired::Peer>, ObservationJournal)>,
    #[cfg(target_os = "linux")]
    native_editor: Option<(Store, crate::dbus::Bus)>,
}

pub fn spawn(state: AppState, config: CloudConfig, state_path: PathBuf) {
    let replica = SyncReplica {
        state, config, state_path, paired_catalogues: false,
        #[cfg(target_os = "linux")]
        stock: None,
        #[cfg(target_os = "linux")]
        native_editor: None,
    };
    spawn_replicas(replica.config.clone(), vec![replica]);
}

/// All replicas here must have been verified to belong to the same account.
/// Use one socket to wake their independent apply loops.
fn spawn_replicas(config: CloudConfig, replicas: Vec<SyncReplica>) {
    use std::sync::atomic::AtomicU64;

    let wakes: Vec<_> = replicas.iter()
        .map(|_| Arc::new(RelayWake::default()))
        .collect();
    let online_since = Arc::new(AtomicU64::new(0));
    let connection_epoch = Arc::new(AtomicU64::new(0));
    tokio::spawn(ws_wake_loop(
        config, wakes.clone(), online_since.clone(), connection_epoch.clone(),
    ));
    // A bounded request budget also covers suspended connections. On wake a
    // stale pooled route otherwise blocks a replica until the kernel timeout.
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(60))
        .pool_idle_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(600))
        .build()
        .expect("reqwest client");
    for (index, (replica, wake)) in replicas.into_iter().zip(wakes).enumerate() {
        spawn_replica(
            replica, client.clone(), wake, online_since.clone(), connection_epoch.clone(), index != 0,
        );
    }
}

#[cfg(target_os = "linux")]
pub(crate) async fn verify_paired_credentials(
    config: &CloudConfig,
    replica_token: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if config.token == replica_token {
        return Err(std::io::Error::other("paired sync requires separate replicas of one relay account").into());
    }
    let response = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()?
        .head(format!("{}/api/documents", config.url))
        .header("x-device-token", &config.token)
        .header("x-weft-replica-token", replica_token)
        .send().await?;
    if response.status() != reqwest::StatusCode::NO_CONTENT
        || response.headers().get("x-weft-replica-verified").is_none_or(|value| value != "1")
    {
        return Err(std::io::Error::other("relay did not verify the paired device credentials").into());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn open_paired_observations(
    state_dir: &Path,
    library: &crate::stock_worker::Library,
    account: &str,
    replica: &CloudConfig,
) -> std::io::Result<ObservationJournal> {
    let (device, inode) = library.recovery_identity()?;
    let relay_identity = cloud_identity(replica);
    let scope = crate::store::sha256_hex(
        format!("{relay_identity}:{account}:{device}:{inode}").as_bytes(),
    );
    ObservationJournal::open(state_dir.join("stock-observations-v1.json"), scope)
}

#[cfg(target_os = "linux")]
pub(crate) fn check_paired_observations(
    state_dir: &Path,
    library: &crate::stock_worker::Library,
    account: &str,
    replica: &CloudConfig,
) -> std::io::Result<()> {
    open_paired_observations(state_dir, library, account, replica).map(drop)
}

#[cfg(target_os = "linux")]
pub(crate) async fn spawn_paired(
    editor: (AppState, CloudConfig, PathBuf),
    stock: (AppState, CloudConfig, PathBuf),
    peer: Arc<crate::paired::Peer>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let (mut editor_state, config, editor_path) = editor;
    let (mut stock_state, stock_config, stock_path) = stock;
    if config.url != stock_config.url || stock_state.dbus.is_some() {
        return Err(std::io::Error::other("paired sync requires separate replicas of one relay account").into());
    }
    verify_paired_credentials(&config, &stock_config.token).await?;
    let state_root = |path: &PathBuf| path.parent().map(Path::to_path_buf)
        .ok_or_else(|| std::io::Error::other("replica is missing a state directory"));
    let stock_state_dir = state_root(&stock_path)?;
    peer.library.verify_replica_separation(
        &editor_state.store.xochitl_dir, &stock_state.store.xochitl_dir,
        &state_root(&editor_path)?, &stock_state_dir,
    )?;
    let observations = open_paired_observations(
        &stock_state_dir, &peer.library, &peer.account, &stock_config,
    )?;
    // Install the hold before either spawned task can start the vendor writer.
    peer.recovery_held.store(
        !observations.is_empty() || stock_recovery::install::Page::pending(&stock_path.with_file_name("stock-page-installs")),
        Ordering::Release,
    );
    editor_state.store = editor_state.store.with_editor_page_locks();
    if let Err(error) = editor_state.store.cleanup_stale_native_conflicts(editor_state.dbus.as_ref()).await {
        eprintln!("cloud: native scratch cleanup will retry before the next merge ({error})");
    }
    let native_editor = editor_state.dbus.clone().map(|bus| (editor_state.store.clone(), bus));
    stock_state.store = stock_state.store.with_stock_index();
    spawn_replicas(config.clone(), vec![
        SyncReplica { state: editor_state, config, state_path: editor_path, paired_catalogues: true, stock: None, native_editor: native_editor.clone() },
        SyncReplica { state: stock_state, config: stock_config, state_path: stock_path, paired_catalogues: true, stock: Some((peer, observations)), native_editor },
    ]);
    Ok(())
}

fn spawn_replica(
    replica: SyncReplica,
    client: reqwest::Client,
    wake: Arc<RelayWake>,
    online_since: Arc<std::sync::atomic::AtomicU64>,
    connection_epoch: Arc<std::sync::atomic::AtomicU64>,
    partial_inventory: bool,
) {
    let SyncReplica {
        mut state, config, state_path, paired_catalogues,
        #[cfg(target_os = "linux")]
        stock,
        #[cfg(target_os = "linux")]
        native_editor,
    } = replica;
    if state.dbus.is_some() {
        state.store = state.store.with_document_reload_queue(state_path.with_file_name("document-reloads-v1"));
    }
    tokio::spawn(async move {
        let identity = cloud_identity(&config);
        let mut cloud: CloudState = match std::fs::read_to_string(&state_path) {
            Ok(raw) => match serde_json::from_str(&raw) {
                Ok(state) => state,
                Err(e) => {
                    // An unreadable state loses dedup hints, never the independent
                    // journal protecting outstanding stock observations.
                    eprintln!("cloud: cloud-state.json CORRUPT ({e}); backing up and starting fresh");
                    let _ = std::fs::copy(&state_path, state_path.with_extension("json.corrupt"));
                    CloudState::default()
                }
            },
            Err(_) => CloudState::default(),
        };
        cloud = reconcile_state_identity(cloud, &identity);
        cloud.inventory_connection = connection_epoch;
        cloud.partial_inventory = partial_inventory;
        cloud.paired_catalogues = paired_catalogues;
        cloud.stock_recovery_dir = partial_inventory.then(|| state_path.with_file_name(format!("stock-recovery-{identity}")));
        #[cfg(target_os = "linux")]
        {
            cloud.editor_archive = paired_catalogues.then(|| state_path.with_file_name(format!("editor-uploads-{identity}")));
            cloud.native_editor = native_editor;
        }
        #[cfg(target_os = "linux")]
        let stock = stock.map(|(peer, observations)| {
            cloud.stock_recovery_held = Some(peer.recovery_held.clone());
            cloud.stock_observations = Some(observations);
            peer
        });
        load_asset_install_intents(&state_path, &state.store, &mut cloud);
        load_page_install_intents(&state_path, &state.store, &mut cloud);
        #[cfg(target_os = "linux")]
        let mut stock_page_stamps = HashMap::new();
        // The worker lease survives in the child. Once it has stopped, check
        // the generation before either a relay pull or another stock batch.
        macro_rules! stock_projection {
            ($name:ident, $failed:expr) => {
                #[cfg(target_os = "linux")]
                let $name = if let Some(peer) = stock.as_ref() {
                    let mut guard = match peer.project().await {
                        Ok(guard) => guard,
                        Err(_) => $failed,
                    };
                    if stock_install_pending(&cloud) {
                        if !guard.admission.current()
                            || !finish_stock_install(&state, &mut cloud, &state_path).await
                        {
                            $failed
                        }
                        peer.request();
                    }
                    if guard.needs_capture() {
                        let admission = guard.admission.clone();
                        cloud.observation_replay = Some(admission.clone());
                        let captured = tokio::select! {
                            biased;
                            _ = admission.revoked() => false,
                            captured = capture_stock_generation(
                                &state, &client, &config, &mut cloud, &state_path,
                                &online_since, &mut stock_page_stamps,
                            ) => captured,
                        };
                        cloud.observation_replay = None;
                        if !captured || !admission.current() {
                            $failed
                        }
                        guard.captured();
                        peer.request();
                    }
                    // Genuine stock needs a previous index to distinguish a
                    // relay edit from an unrelated local file on first run.
                    if !guard.has_baseline() {
                        drop(guard);
                        $failed
                    }
                    Some(guard)
                } else {
                    None
                };
            };
        }
        #[cfg(target_os = "linux")]
        let initial_projection = if let Some(peer) = stock.as_ref() {
            loop {
                peer.wait_for_editor().await;
                stock_projection!(guard, {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    continue;
                });
                break guard;
            }
        } else {
            None
        };
        if retry_asset_reloads(&state, &mut cloud).await {
            save(&state_path, &mut cloud);
        }
        retry_document_reloads(&state).await;
        retry_installed_page_refreshes(&state, &mut cloud).await;
        if std::env::var("WEFT_TABLET_RECOVERY").as_deref() == Ok("1") {
            let root = state_path.with_file_name("recovery-v1");
            match recovery::Budget::open(&root) {
                Ok(budget) => {
                    cloud.recovery_budget = Some(budget);
                    cloud.recovery_root = Some(root.join(identity));
                    // Audit saved files before reusing their generation after restart.
                    cloud.pulled_asset_revisions.clear();
                }
                Err(e) => eprintln!("cloud: tablet recovery disabled: {e}"),
            }
        }
        let mut events = state.events.subscribe();
        // The WebSocket wake (below) is the primary web->tablet path (~300ms).
        // The periodic tick is a low-frequency fallback plus the routine
        // doc-list/recency reconcile; 15s keeps it cheap on a battery tablet.
        let pull_secs = std::env::var("CLOUD_PULL_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(15);
        let mut tick = tokio::time::interval(Duration::from_secs(pull_secs));
        eprintln!("cloud: sync loop active -> {}", config.url);

        // Initial full sync: push the doc list, then every page/thumbnail the
        // cloud is missing. Existing notebooks emit no change event, so without
        // this they never reach the hosted store.
        let exclusions = refresh_exclusions(&state, &client, &config, &mut cloud).await;
        let mut sweep_etag: Option<String> = None;
        // Start only once the relay has the inventory. If the tablet booted
        // offline, the normal tick retries the inventory; do not walk every
        // page offline and then leave old pages waiting for the periodic sweep.
        // Allow one early follow-up for transient upload failures, not a new
        // permanent/battery-consuming retry loop (successful uploads dedup).
        let mut startup_sweeps_left = 2u8;
        // The stock checkpoint has already published inventory and captured
        // incoming pages. Leave its housekeeping sweep to the regular loop so
        // the first vendor batch can start as soon as we release the guard.
        if !partial_inventory && push_documents(&state, &client, &config, &mut cloud, &state_path, exclusions.as_ref()).await {
            sync_window::refresh(&state.store, &client, &config, &mut cloud.sync_window, &online_since).await;
            if let Some(exclusions) = exclusions.as_ref() {
                sync_window::process(&state, &client, &config, &mut cloud, exclusions, &online_since).await;
            }
            reconcile_all(
                &state,
                &client,
                &config,
                &mut cloud,
                exclusions.as_ref(),
                &mut sweep_etag,
            )
            .await;
            startup_sweeps_left = u8::from(cloud.transient_upload_failure);
        }
        save(&state_path, &mut cloud);

        let mut ticks: u64 = 0;
        let mut page_pull_pending = false;
        let mut next_page_pull = tokio::time::Instant::now();
        #[cfg(target_os = "linux")]
        drop(initial_projection);
        if partial_inventory {
            tick.reset_after(Duration::from_secs(pull_secs));
        }
        loop {
            tokio::select! {
                event = events.recv() => {
                    let Ok(raw) = event else { continue };
                    let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else { continue };
                    if value.get("type").and_then(|t| t.as_str()) == Some("page.changed") {
                        let doc = value.get("doc").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                        let page = value.get("page").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                        // Skip a directly-excluded doc's edits: the server would
                        // 403 them anyway. Folder-excluded docs still fall through
                        // to the server's 403 backstop.
                        if !cloud.exclusions.iter().any(|e| e == &doc) {
                            stock_projection!(_projection, continue);
                            push_page(&state, &client, &config, &mut cloud, &doc, &page).await;
                            save(&state_path, &mut cloud);
                        }
                    }
                }
                // Pull the first remote edit immediately. Coalesce later wakes
                // in the main select so tablet edits and other sync work can
                // run between pulls even while remote edits keep arriving.
                _ = wake.pages.notified() => {
                    page_pull_pending = true;
                }
                _ = tokio::time::sleep_until(next_page_pull), if page_pull_pending => {
                    page_pull_pending = false;
                    stock_projection!(_projection, continue);
                    pull_changes(&state, &client, &config, &mut cloud, &state_path).await;
                    save(&state_path, &mut cloud);
                    next_page_pull = tokio::time::Instant::now() + Duration::from_millis(700);
                }
                _ = wake.assets.notified() => {
                    stock_projection!(_projection, continue);
                    // Assets can change without an .rm revision. Sweep their
                    // lightweight validators, never hash every local image.
                    reconcile_current_pulls(&state, &client, &config, &mut cloud, &mut sweep_etag).await;
                    save(&state_path, &mut cloud);
                }
                // Remote doc-list change (rename/move/template/open): apply it to
                // xochitl immediately instead of on the fallback tick.
                _ = wake.docs.notified() => {
                    stock_projection!(_projection, continue);
                    if pull_documents(&state, &client, &config, &mut cloud, &state_path).await {
                        sweep_etag = None;
                        wake.assets.notify_one();
                    }
                    pull_last_opened(&state, &client, &config, &mut cloud.sync_window).await;
                }
                _ = tick.tick() => {
                    if let Some(dir) = &cloud.stock_recovery_dir {
                        retry_stock_recovery(&client, &config, dir, &mut cloud.stock_recovery_after).await;
                    }
                    stock_projection!(_projection, continue);
                    retry_pending_stock_pages(&state, &client, &config, &mut cloud).await;
                    ticks += 1;
                    retry_document_reloads(&state).await;
                    if cloud.asset_install_intents_unavailable {
                        load_asset_install_intents(&state_path, &state.store, &mut cloud);
                        if !cloud.asset_install_intents_unavailable {
                            sweep_etag = None;
                            startup_sweeps_left = 2;
                        }
                    }
                    if cloud.page_install_intents_unavailable {
                        load_page_install_intents(&state_path, &state.store, &mut cloud);
                        if !cloud.page_install_intents_unavailable {
                            sweep_etag = None;
                            startup_sweeps_left = 2;
                        }
                    }
                    if retry_asset_reloads(&state, &mut cloud).await {
                        save(&state_path, &mut cloud);
                    }
                    retry_installed_page_refreshes(&state, &mut cloud).await;
                    // Fallback change pull (WS wake is the fast path).
                    pull_changes(&state, &client, &config, &mut cloud, &state_path).await;
                    // Pull cloud doc-list edits before pushing local state, so the
                    // push reflects the merged result and a concurrent web edit
                    // isn't clobbered by our whole-list push.
                    if pull_documents(&state, &client, &config, &mut cloud, &state_path).await {
                        sweep_etag = None;
                        wake.assets.notify_one();
                    }
                    // Fold web opens into .metadata (max-register) before the
                    // doc-list push so the pushed list carries the merged recency.
                    pull_last_opened(&state, &client, &config, &mut cloud.sync_window).await;
                    // Exclusions fetch filters the doc-list push and detects
                    // re-included docs (pushed with top priority).
                    let exclusions = refresh_exclusions(&state, &client, &config, &mut cloud).await;
                    let list_ready = push_documents(&state, &client, &config, &mut cloud, &state_path, exclusions.as_ref()).await;
                    if sync_window::refresh(&state.store, &client, &config, &mut cloud.sync_window, &online_since).await {
                        sweep_etag = None;
                        wake.assets.notify_one();
                    }
                    let verified_sources = if let Some(exclusions) = exclusions.as_ref().filter(|_| list_ready) {
                        sync_window::process(&state, &client, &config, &mut cloud, exclusions, &online_since).await
                    } else {
                        false
                    };
                    // Periodic full reconcile catches anything a missed change
                    // event left behind. Cheap when in sync.
                    let early_sweep = startup_sweeps_left > 0 && list_ready;
                    // Do not starve an existing library's periodic repair
                    // just because a new inventory is rejected.
                    if early_sweep || ticks % 40 == 0 {
                        reconcile_all(&state, &client, &config, &mut cloud, exclusions.as_ref(), &mut sweep_etag).await;
                        if early_sweep {
                            startup_sweeps_left = if cloud.transient_upload_failure {
                                startup_sweeps_left - 1
                            } else {
                                0
                            };
                        }
                    } else {
                        if verified_sources {
                            // A fresh receipt can unblock a paused source
                            // upload. The next periodic sweep may occur after
                            // the receipt's validity expires.
                            let docs = syncable_documents(&state.store, &cloud, exclusions.as_ref());
                            reconcile_sources(&state, &client, &config, &mut cloud, &docs).await;
                        }
                        retry_asset_uploads(&state, &client, &config, &mut cloud).await;
                        if cloud.live_assets_pending || cloud.recovery_after.is_some() {
                            // Retry interrupted asset reads after ordinary sync.
                            reconcile_current_pulls(&state, &client, &config, &mut cloud, &mut sweep_etag).await;
                        }
                    }
                    save(&state_path, &mut cloud);
                }
            }
        }
    });
}

/// Fetch the exclusion set, priority-push anything the user just re-included
/// (its source + pages jump the queue), and remember the set for the next diff.
/// Returns the fresh set, or None on fetch failure: callers then skip exclusion
/// filtering and the remembered set stays untouched, so a network blip can
/// neither drop docs from the push nor fake a mass re-include.
///
/// Re-inclusion is computed on the expanded sets (descendants included):
/// unticking a folder re-includes everything under it, each descendant getting
/// the same priority push, else they surface page-less in the web library until
/// the next full reconcile.
async fn refresh_exclusions(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
) -> Option<std::collections::HashSet<String>> {
    let fresh = fetch_exclusions(client, config).await?;
    let prev: std::collections::HashSet<String> = cloud.exclusions.iter().cloned().collect();
    if prev != fresh {
        let docs = state.store.list_documents();
        let prev_covered = expand_exclusions(&docs, &prev);
        let fresh_covered = expand_exclusions(&docs, &fresh);
        let mut budget = fetch_sources_budget(client, config).await;
        for doc in &docs {
            if doc.kind == "folder"
                || !prev_covered.contains(&doc.id)
                || fresh_covered.contains(&doc.id)
            {
                continue; // not a newly re-included document
            }
            eprintln!("cloud: re-included {}, pushing with priority", doc.id);
            for page in &doc.pages {
                push_page(state, client, config, cloud, &doc.id, &page.id).await;
                push_thumbnail(state, client, config, cloud, &doc.id, &page.id).await;
            }
            // drop the mtime dedup so the source re-uploads even if unchanged
            // since a pre-exclusion push. A budget refusal doesn't stop the
            // loop: the pages above still synced, and the promise is priority,
            // not budget override.
            cloud.files.remove(&doc.id);
            let _ = push_file(state, client, config, cloud, &doc.id, &mut budget).await;
        }
    }
    cloud.exclusions = fresh.iter().cloned().collect();
    Some(fresh)
}

/// GET /api/last-opened and fold every web open into the matching doc's
/// .metadata via the max-register merge (apply_last_opened). Idempotent and
/// self-healing: values already at/behind the local register write nothing.
async fn pull_last_opened(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    window: &mut sync_window::SyncWindow,
) {
    let url = format!("{}/api/last-opened", config.url);
    let Ok(r) = client
        .get(&url)
        .header("x-device-token", &config.token)
        .send()
        .await
    else {
        return;
    };
    if !r.status().is_success() {
        return; // an old cloud without the route: nothing to fold
    }
    let Ok(body) = r.json::<serde_json::Value>().await else {
        return;
    };
    let Some(docs) = body.get("docs").and_then(|v| v.as_object()) else {
        return;
    };
    for (doc, v) in docs {
        let page = v.get("page").and_then(|p| p.as_str()).unwrap_or_default();
        let at = v.get("at").and_then(|a| a.as_u64()).unwrap_or(0);
        window.note_remote_open(doc, at);
        if state.store.apply_last_opened(doc, page, at) {
            eprintln!("cloud: folded web open into {doc} (lastOpened {at})");
        }
    }
    retry_document_reloads(state).await;
}

async fn retry_document_reloads(state: &AppState) {
    let Some(bus) = &state.dbus else { return };
    let pending = match state.store.pending_document_reloads() {
        Ok(pending) => pending,
        Err(error) => {
            eprintln!("cloud: could not check pending editor reloads: {error}");
            return;
        }
    };
    for (doc, content) in pending {
        // xochitl re-reads only the paths named in the completion signal.
        // Template changes also need the .content path.
        let mut paths = vec![format!("{doc}.metadata")];
        if content {
            paths.push(format!("{doc}.content"));
        }
        if crate::dbus::trigger_reload(bus, &doc, &paths).await {
            if let Err(error) = state.store.acknowledge_document_reload(&doc) {
                eprintln!("cloud: could not clear editor reload for {doc}: {error}");
            }
        }
    }
}

fn save(path: &Path, cloud: &mut CloudState) -> bool {
    save_inner(path, cloud, false)
}

fn save_inner(path: &Path, cloud: &mut CloudState, durable: bool) -> bool {
    // The feed cursor and deferred pages must be one atomic update. Neither a
    // failed write nor a crash may save the cursor without the deferred edit.
    let retire = cloud.asset_install_intents.iter().chain(cloud.page_install_intents.iter())
        .any(asset_install::Intents::needs_retirement);
    let saved = (|| {
        if let Some(native_dir) = &cloud.applied_meta_pending {
            // Native metadata is renamed atomically but the library directory
            // must reach disk before acknowledgments can suppress its retry.
            crate::store::sync_directory(native_dir)?;
        }
        let json = serde_json::to_vec(cloud).map_err(std::io::Error::other)?;
        if durable || retire || cloud.applied_meta_pending.is_some() || cloud.inventory_capability_pending
            || cloud.page_projection_pending || stock_install_pending(cloud)
        {
            crate::store::atomic_write_durable(path, &json)
        } else {
            crate::store::atomic_write(path, &json)
        }
    })();
    if let Err(error) = saved {
        eprintln!("cloud: could not save local sync state ({error})");
        return false;
    }
    cloud.applied_meta_pending = None;
    cloud.inventory_capability_pending = false;
    cloud.page_projection_pending = false;
    if retire {
        for intents in cloud.asset_install_intents.iter_mut().chain(cloud.page_install_intents.iter_mut()) {
            intents.retire_saved();
        }
    }
    true
}

/// Send a request honoring ONE 429 Retry-After pause. The initial reconcile
/// of a large library issues hundreds of sequential PUTs and can trip the
/// server's per-user rate bucket; sleeping the advertised interval and
/// retrying once paces the WHOLE loop to the server's rate (each send gates
/// the next), so a first sync converges in a single pass instead of leaving
/// 429'd items for later passes. Anything else (non-429, network error)
/// returns unchanged for the caller's own handling.
async fn send_paced(req: reqwest::RequestBuilder) -> Result<reqwest::Response, reqwest::Error> {
    let retry = req.try_clone();
    let resp = req.send().await?;
    if resp.status().as_u16() != 429 {
        return Ok(resp);
    }
    let Some(retry_req) = retry else {
        return Ok(resp);
    };
    let wait = resp
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(2)
        .clamp(1, 30);
    eprintln!("cloud: rate limited; pacing {wait}s before retrying");
    tokio::time::sleep(Duration::from_secs(wait)).await;
    retry_req.send().await
}

#[derive(Debug)]
enum UploadError {
    Rejected { status: u16, sources_quota: bool, asset_not_committed: bool },
    PageMergeRefused(Option<PageMergeRefusal>),
    Unreachable(reqwest::Error),
}
impl std::fmt::Display for UploadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Rejected { status, .. } => write!(f, "HTTP {status}"),
            Self::PageMergeRefused(_) => write!(f, "HTTP 422"),
            Self::Unreachable(error) => write!(f, "{error}"),
        }
    }
}

/// Use the same pacing and classify a failed first-sweep upload once here,
/// regardless of whether it was ink, an image, a thumbnail, a template or PDF.
async fn send_upload(
    cloud: &mut CloudState,
    req: reqwest::RequestBuilder,
) -> Result<reqwest::Response, UploadError> {
    match send_paced(req).await {
        Ok(r) if r.status().is_success() => Ok(r),
        Ok(r) if r.status().as_u16() == 422 => {
            Err(UploadError::PageMergeRefused(bounded_json(r, 12 * 1024).await))
        }
        Ok(r) => {
            let status = r.status().as_u16();
            // The relay distinguishes an admission/capacity 503 from a
            // transient reverse-proxy 503 by its JSON reason.
            let body: serde_json::Value = if matches!(status, 412 | 503 | 507) {
                bounded_json(r, 16 * 1024).await.unwrap_or_default()
            } else {
                serde_json::Value::Null
            };
            // Include reverse-proxy connection and timeout failures.
            if matches!(status, 408 | 429 | 500 | 502 | 503 | 504 | 520..=524)
                && body.get("reason").and_then(|v| v.as_str()) != Some("capacity")
            {
                cloud.transient_upload_failure = true;
            }
            Err(UploadError::Rejected {
                status,
                sources_quota: is_sources_quota_full(status, &body),
                asset_not_committed: matches!(
                    (status, body.get("reason").and_then(|v| v.as_str())),
                    (412, Some("asset-predecessor")) | (507, Some("quota" | "capacity")) | (503, Some("capacity"))
                ),
            })
        }
        Err(error) => {
            cloud.transient_upload_failure = true;
            Err(UploadError::Unreachable(error))
        }
    }
}

#[derive(Deserialize)]
struct PageUploadAck {
    revision: String,
    merged: Option<bool>,
    #[serde(rename = "nativeSha256")]
    native_sha256: Option<String>,
    #[serde(rename = "observedAssets")]
    observed_assets: Option<Vec<String>>,
}

fn ops_revision(revision: &str) -> Option<(u64, Option<u64>)> {
    let marker = revision.strip_prefix("ops:")?;
    let seq = |value: &str| {
        if value.bytes().all(|b| b.is_ascii_digit()) { value.parse::<u64>().ok() } else { None }
    };
    match marker.split_once('+') {
        Some((ops, snapshot)) => Some((seq(ops)?, Some(seq(snapshot)?))),
        None => Some((seq(marker)?, None)),
    }
}

fn valid_ops_revision(revision: &str) -> bool {
    ops_revision(revision).is_some()
}

fn regressed_revision(known: Option<&str>, incoming: &str) -> bool {
    let Some((known_ops, known_snapshot)) = known.and_then(ops_revision) else {
        return false; // content-addressed legacy revisions have no ordering
    };
    let Some((ops, snapshot)) = ops_revision(incoming) else {
        // A page that has reached the op protocol cannot return to a blob
        // without losing history. Keep the last known basis in that case.
        return true;
    };
    ops < known_ops || match (known_snapshot, snapshot) {
        (Some(known), Some(next)) => next < known,
        (Some(known), None) => known > 0,
        _ => false,
    }
}

impl PageUploadAck {
    fn is_valid_for(&self, local_revision: &str) -> bool {
        if is_op_mode(&self.revision) {
            return self.merged.is_some() && valid_ops_revision(&self.revision);
        }
        self.revision == local_revision && self.merged != Some(true)
    }

    fn verified_native_sha(&self) -> Option<&str> {
        self.native_sha256.as_deref().filter(|sha256| recovery::is_digest(sha256)
            && (is_op_mode(&self.revision) || self.revision == *sha256))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NativeBranchManifest {
    doc: String,
    page: String,
    head: String,
    base_revision: String,
    base_sha256: String,
    branch_sha256: String,
    base_file: PathBuf,
    branch_file: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NativeBranchDestination {
    url: String,
    device_sha256: String,
    authority: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScopedNativeBranchManifest {
    version: u8,
    destination: NativeBranchDestination,
    capture: NativeBranchManifest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeBranchAck {
    #[serde(flatten)]
    page: PageUploadAck,
    branch_sha256: String,
    authority: Option<String>,
}

fn native_branch_relay(url: &str) -> Result<String, Box<dyn std::error::Error>> {
    let url = reqwest::Url::parse(url)?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("invalid native branch relay URL".into());
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

/// Publish a sealed pair of .rm files from a separate native view. The caller
/// owns the capture and keeps it on disk through an ambiguous or stale send.
/// Staged inputs must be outside the live notebook store.
pub async fn publish_native_branch(
    manifest_path: &std::path::Path,
    config_path: &PathBuf,
    native_root: &std::path::Path,
) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    use std::path::Path;

    let parent = manifest_path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let dir = crate::native_capture::open_separate_capture_directory(parent, native_root)?;
    let read_staged = |name: &Path, max_bytes: u64| -> std::io::Result<Vec<u8>> {
        let invalid =
            || std::io::Error::new(std::io::ErrorKind::InvalidData, "invalid staged file");
        let file = crate::native_capture::regular_file(&dir, name.as_os_str(), max_bytes)?;
        let mut bytes = Vec::new();
        file.take(max_bytes + 1).read_to_end(&mut bytes)?;
        if bytes.is_empty() || bytes.len() as u64 > max_bytes {
            return Err(invalid());
        }
        Ok(bytes)
    };
    let manifest_name = manifest_path
        .file_name()
        .ok_or("invalid manifest filename")?;
    let manifest_bytes = read_staged(Path::new(manifest_name), 8 * 1024)?;
    let fields: HashMap<String, serde::de::IgnoredAny> = serde_json::from_slice(&manifest_bytes)?;
    // Any reserved v2 field, even null, selects the strict v2 schema only.
    let scoped = ["version", "destination", "capture"]
        .iter()
        .any(|field| fields.contains_key(*field));
    let config = load_config(config_path).ok_or("invalid relay configuration")?;
    let (manifest, relay, route, authority) = if scoped {
        let scoped: ScopedNativeBranchManifest = serde_json::from_slice(&manifest_bytes)?;
        if scoped.version != 2 {
            return Err("unsupported native branch manifest version".into());
        }
        let relay = native_branch_relay(&config.url)?;
        if relay != native_branch_relay(&scoped.destination.url)?
            || config.token.is_empty()
            || crate::store::sha256_hex(config.token.as_bytes()) != scoped.destination.device_sha256
        {
            return Err("staged native branch relay link changed".into());
        }
        (
            scoped.capture,
            relay,
            "native-branch-v2",
            Some(scoped.destination.authority),
        )
    } else {
        (
            serde_json::from_slice(&manifest_bytes)?,
            config.url.trim_end_matches('/').to_owned(),
            "native-branch",
            None,
        )
    };
    let path_id = |id: &str| {
        !id.is_empty()
            && id.len() <= 128
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    };
    if !path_id(&manifest.doc) || !path_id(&manifest.page) {
        return Err("invalid document or page ID".into());
    }
    if manifest.base_file == manifest.branch_file {
        return Err("stage the base and incoming revision in separate files".into());
    }
    const MAX_BYTES: u64 = 32 * 1024 * 1024;
    let base = read_staged(&manifest.base_file, MAX_BYTES)?;
    let branch = read_staged(&manifest.branch_file, MAX_BYTES)?;
    if crate::store::sha256_hex(&base) != manifest.base_sha256
        || crate::store::sha256_hex(&branch) != manifest.branch_sha256
    {
        return Err("staged file digest changed".into());
    }
    let url = format!(
        "{relay}/api/documents/{}/pages/{}/{route}",
        manifest.doc, manifest.page
    );
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let mut request = client
        .put(url)
        .header("x-device-token", config.token)
        .header("x-base-revision", manifest.base_revision)
        .header("x-weft-native-base-sha256", manifest.base_sha256)
        .header("if-match", format!("\"{}\"", manifest.head))
        .header("x-client-id", CLIENT_ID);
    if let Some(expected) = &authority {
        request = request.header("x-weft-snapshot-authority", expected);
    }
    let response = send_paced(request.body(branch)).await?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!("HTTP {}", response.status()).into());
    }
    let ack: NativeBranchAck = bounded_json(response, 4096)
        .await
        .ok_or("invalid publication acknowledgment")?;
    if ack.branch_sha256 != manifest.branch_sha256
        || !ack.page.revision.starts_with("ops:")
        || !ack.page.is_valid_for(&manifest.branch_sha256)
        || authority
            .as_ref()
            .is_some_and(|expected| ack.authority.as_ref() != Some(expected))
    {
        return Err("invalid publication acknowledgment".into());
    }
    let mut result = serde_json::json!({
        "revision": ack.page.revision,
        "merged": ack.page.merged,
        "branchSha256": ack.branch_sha256,
    });
    if let Some(expected) = authority {
        result["authority"] = expected.into();
    }
    Ok(result)
}

/// Returns true when the page is fully IN SYNC ON DISK after this call —
/// not merely "the PUT landed". A merged push whose pull-back failed used to
/// report success through the pushed-hash proxy, advancing the change-feed
/// cursor past a web edit that never reached the tablet (attack panel H8).
async fn push_page(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    doc: &str,
    page: &str,
) -> bool {
    push_native_page(state, client, config, cloud, doc, page, false).await
}

async fn push_native_page(
    state: &AppState, client: &reqwest::Client, config: &CloudConfig, cloud: &mut CloudState,
    doc: &str, page: &str, verify_stock_assets: bool,
) -> bool {
    if !stock_observation_approved(cloud) || stock_install_pending(cloud) || cloud.sync_window.holds(doc) {
        return false;
    }
    let key = format!("{doc}/{page}");
    #[cfg(target_os = "linux")]
    let editor_outbox = cloud.editor_archive.clone();
    #[cfg(target_os = "linux")]
    let mut submission = match editor_outbox.as_ref().map(|root| stock_recovery::editor_outbox::Submission::load(root, doc, page)).transpose() {
        Ok(pending) => pending.flatten(),
        Err(error) => { eprintln!("cloud: cannot read pending editor page {key} ({error})"); return false; }
    };
    #[cfg(target_os = "linux")]
    let replay = submission.is_some();
    #[cfg(not(target_os = "linux"))]
    let replay = false;
    let source = || state.store.read_page(doc, page);
    #[cfg(target_os = "linux")]
    let source = || match (&submission, &editor_outbox) {
        (Some(pending), Some(root)) => pending.bytes(root, page).ok().map(|bytes| (bytes, pending.sha.clone())),
        _ => source(),
    };
    let Some((bytes, local_rev)) = source() else {
        // A journaled generation cannot be acknowledged after disappearance.
        return !replay && !stock_observation_pending(cloud, &key);
    };
    if let Some(journal) = cloud.stock_observations.as_ref() {
        if let Err(error) = journal.check(&key, &local_rev) {
            eprintln!("cloud: stock observation {key} remains parked ({error})");
            return false;
        }
    }
    let known_base = cloud.revisions.get(&key).cloned().unwrap_or_default();
    let last_pushed = cloud.pushed.get(&key).map(String::as_str);
    if cloud.page_install_intents_unavailable || cloud.page_install_intents.as_ref().is_some_and(|intents| {
        intents.proves(&key, &local_rev, last_pushed)
    }) {
        // An interrupted relay download must go through the pull retry, even
        // if its rename triggered an ordinary tablet change notification.
        return false;
    }
    if !replay && !verify_stock_assets && should_skip_push(&known_base, last_pushed, &local_rev) && !stock_observation_pending(cloud, &key) {
        return settle_stock_capture(cloud, &key); // already in sync
    }
    let accepted = cloud.accepted_native_sha(&key, &known_base);
    let archived = (accepted.is_none() && valid_ops_revision(&known_base))
        .then(|| recovered_native_sha(cloud, doc, page, &known_base)).flatten();
    let candidate = last_pushed.filter(|sha| valid_ops_revision(&known_base) && recovery::is_digest(sha));
    let proposed_basis = accepted.or(archived.as_deref()).or(candidate).map(str::to_owned);
    #[cfg(target_os = "linux")]
    let stock_assets = submission.as_ref().map(|pending| pending.assets.clone()).or_else(||
        (cloud.partial_inventory || editor_outbox.is_some()).then(|| stock_recovery::sibling::live_asset_digests(&state.store, cloud, doc, page)).flatten());
    #[cfg(target_os = "linux")]
    if let Some(root) = &editor_outbox {
        let needs_capture = known_base.is_empty() || proposed_basis.as_ref().is_some_and(|sha| *sha != local_rev || verify_stock_assets);
        if submission.is_none() && needs_capture {
            let Some(assets) = stock_assets.as_ref() else { return false };
            let basis = proposed_basis.as_ref().map(|sha| NativeBasis { revision: known_base.clone(), sha256: sha.clone() });
            let predecessors = stock_recovery::sibling::previous_assets(cloud, &key, assets);
            submission = match stock_recovery::editor_outbox::Submission::stage(state, root, doc, page, basis, false,
                local_rev.clone(), assets.clone(), predecessors) {
                Ok(pending) => Some(pending),
                Err(error) => { eprintln!("cloud: cannot freeze editor page {key} ({error})"); return false; }
            };
        }
    }
    if let Some(journal) = cloud.stock_observations.as_mut() {
        if let Some(held) = &cloud.stock_recovery_held {
            held.store(true, Ordering::Release);
        }
        if let Err(error) = journal.begin(&key, &local_rev) {
            eprintln!("cloud: could not record stock observation {key} ({error})");
            return false;
        }
    }
    #[cfg(target_os = "linux")]
    if let (Some(pending), Some(root)) = (&mut submission, &editor_outbox) {
        if pending.basis.is_none() {
            match stock_recovery::sibling::observed_head(client, config, doc, page).await {
                Ok(Some(head)) => if pending.observe(root, doc, page, head).is_err() { return false; },
                Ok(None) => {} // Absent page or legacy relay. Keep the frozen request across failed PUTs.
                Err(_) => return false,
            }
        }
    }
    #[cfg(target_os = "linux")]
    let (known_base, proposed_basis) = match &submission {
        Some(pending) => pending.basis.as_ref().map_or((String::new(), None),
            |basis| (basis.revision.clone(), Some(basis.sha256.clone()))),
        None => (known_base, proposed_basis),
    };
    let base = known_base;
    // An older relay ignores unknown headers on /rm. Once this pairing has
    // confirmed history support, an old replica must reject the write itself.
    let route = if cloud.partial_inventory {
        "rm-observed"
    } else if cloud.native_history {
        "rm-with-history"
    } else {
        "rm"
    };
    let url = format!("{}/api/documents/{doc}/pages/{page}/{route}", config.url);
    let mut request = client.put(&url)
        .header("x-device-token", &config.token)
        .header("x-base-revision", &base)
        .header("x-client-id", CLIENT_ID)
        .header(NATIVE_SYNC_PROOF, "1")
        .header(NATIVE_HISTORY, "1");
    if cloud.partial_inventory {
        request = request.header(NATIVE_SCENE_MERGE, "1");
        #[cfg(target_os = "linux")]
        if let Some(proof) = stock_assets.as_ref().and_then(stock_recovery::sibling::encode_asset_proof) {
            request = request.header(stock_recovery::sibling::ASSET_DIGESTS, proof);
        }
    }
    if let Some(sha) = proposed_basis.as_deref() {
        request = request.header("x-weft-native-base-sha256", sha);
    }
    #[cfg(target_os = "linux")]
    let bundle_basis = proposed_basis;
    #[cfg(target_os = "linux")]
    let mut editor_capture = None;
    #[cfg(target_os = "linux")]
    let native = if let (Some(pending), Some(root), Some(sha)) = (&submission, &editor_outbox, bundle_basis.as_deref()) {
        use stock_recovery::editor::{self, Input, Publication};
        let capture = crate::store::sha256_hex(&serde_json::to_vec(&("canonical", doc, page, &base, sha, &local_rev, &pending.assets))
            .expect("serializable stock capture identity"));
        request = request.header("x-weft-editor-capture-id", &capture);
        editor_capture = Some(capture.clone());
        let input = Input { doc, page, basis: (&base, sha), bytes: &bytes, sha: &local_rev,
            capture: &capture, assets: &pending.assets, previous_assets: Some(&pending.predecessors) };
        match editor::publish(client, config, cloud, input, !pending.first_observed && !cloud.partial_inventory,
            || Some(pending.directory(root))).await {
            Publication::ReconcileAtRelay if pending.first_observed => return false,
            Publication::Accepted(response) => Some(response),
            Publication::Retry => return false,
            Publication::ReconcileAtRelay => None,
        }
    } else { None };
    #[cfg(not(target_os = "linux"))]
    let native = None;
    #[cfg(target_os = "linux")]
    let editor_images_confirmed = native.is_some();
    let response = match native {
        Some(response) => Ok(response),
        None => send_upload(cloud, request.body(bytes)).await,
    };
    #[cfg(target_os = "linux")]
    let (response, bundled_scene) = {
        use stock_recovery::{capture_stock_scene_bundle, publish_stock_bundle};
        let promoted = async {
            if !cloud.partial_inventory { return None }
            let sha = bundle_basis.as_deref()?;
            let Err(UploadError::PageMergeRefused(Some(refusal))) = &response else { return None };
            if refusal.recovery_assets.is_empty() || !stock_observation_approved(cloud) {
                return None;
            }
            let bundle = capture_stock_scene_bundle(&state.store, doc, page, &base, &local_rev, &refusal.recovery_assets).ok()?;
            Some(publish_stock_bundle(client, config, bundle, doc, page, (&base, sha), None, editor_capture.as_deref()).await)
        }.await;
        match promoted {
            Some(Some(accepted)) if accepted.status().as_u16() == 200 &&
                accepted.headers().get(NATIVE_SYNC_PROOF).is_some_and(|value| value == "1") => (Ok(accepted), true),
            Some(Some(refused)) if matches!(refused.status().as_u16(), 400 | 401 | 403 | 404 | 405 | 413 | 422 | 507) => (response, false),
            Some(_) => return false,
            None => (response, false),
        }
    };
    if !stock_observation_approved(cloud) {
        return false;
    }
    match response {
        Ok(r) if r.status().as_u16() == 200 => {
            let Some(proven) = cloud.response_uses_native_proof(&r) else {
                cloud.pages_needing_revision_check.insert(key);
                cloud.live_assets_pending = true;
                return false;
            };
            let historical = r.headers().get(NATIVE_HISTORY).is_some_and(|value| value == "1");
            if cloud.native_history && !historical {
                cloud.pages_needing_revision_check.insert(key);
                cloud.live_assets_pending = true;
                return false;
            }
            cloud.native_history |= historical;
            let ack = match r.json::<PageUploadAck>().await {
                Ok(ack) if ack.is_valid_for(&local_rev) && (!proven || ack.verified_native_sha().is_some()) => ack,
                result => {
                    // A successful PUT with a lost/truncated response is
                    // replayable, but must not update the local dedup state.
                    if result.is_err() {
                        cloud.transient_upload_failure = true;
                    }
                    eprintln!("cloud: invalid acknowledgment for {doc}/{page}; retrying");
                    return false;
                }
            };
            let canonical = if proven { ack.verified_native_sha() }
                else { recovery::is_digest(&ack.revision).then_some(ack.revision.as_str()) };
            let different_same_revision = base == ack.revision && canonical.is_some_and(|sha| {
                cloud.accepted_native_sha(&key, &base).is_some_and(|previous| previous != sha)
            });
            if regressed_revision(Some(&base), &ack.revision) || different_same_revision {
                if cloud.pages_needing_revision_check.insert(key) {
                    eprintln!("cloud: upload for {doc}/{page} did not confirm its revision; keeping the tablet page");
                }
                cloud.live_assets_pending = true;
                return false;
            }
            #[cfg(target_os = "linux")]
            if let (Some(pending), Some(root)) = (&submission, &editor_outbox) {
                if cloud.partial_inventory && ack.observed_assets.is_none() { return false; }
                match pending.acknowledge(state, cloud, root, doc, page, editor_images_confirmed || bundled_scene) {
                    Ok(true) => {}
                    Ok(false) => {
                        cloud.pages_needing_revision_check.insert(key.clone());
                        cloud.transient_upload_failure = true;
                        return false;
                    }
                    Err(error) => { eprintln!("cloud: cannot retire editor capture {key} ({error})"); return false; }
                }
            }
            let merged = ack.merged.unwrap_or(false);
            let stock_page_is_exact = !merged && canonical == Some(local_rev.as_str());
            let stock_bundle = if cloud.partial_inventory {
                let Some(names) = ack.observed_assets.as_ref() else { return false };
                if names.is_empty() {
                    None
                } else {
                    let Some(dir) = cloud.stock_recovery_dir.as_deref() else { return false };
                    match stage_stock_recovery(&state.store, dir, doc, page, &base, &local_rev, names) {
                        Ok(bundle) => Some(bundle),
                        Err(error) => {
                            eprintln!("cloud: accepted stock page {doc}/{page} still needs its images ({error})");
                            return false;
                        }
                    }
                }
            } else {
                None
            };
            // Keep the old causal base when the server merged peer changes.
            // pull_page adopts the union only after writing it to the tablet.
            if !merged {
                cloud.deferred_pages.remove(&key);
                let canonical = canonical.map(str::to_owned);
                cloud.remember_native(&key, ack.revision, canonical);
            }
            if let Some(intents) = cloud.page_install_intents.as_mut() {
                intents.settle(&key);
            }
            cloud.pushed.insert(key.clone(), local_rev.clone());
            eprintln!("cloud: pushed {doc}/{page}");
            let stock_assets = cloud.partial_inventory.then(|| {
                // On a merged reply the observed names describe the upload,
                // which can differ from the names on the installed page.
                stock_bundle.as_ref().filter(|_| stock_page_is_exact)
                    .map_or(&[][..], |bundle| bundle.assets.as_slice())
            });
            push_page_assets(state, client, config, cloud, doc, page, stock_assets).await;
            if !stock_observation_approved(cloud) {
                return false;
            }
            if let Some(bundle) = stock_bundle {
                remember_stock_assets(cloud, &key, &bundle.assets);
                let mut all_confirmed = true;
                for (name, digest) in &bundle.assets {
                    if !stock_observation_approved(cloud) {
                        return false;
                    }
                    let url = format!("{}/api/documents/{doc}/pages/{page}/assets/{name}", config.url);
                    if !tokio::time::timeout(
                        Duration::from_secs(10), legacy_asset_matches(client, config, &url, digest),
                    ).await.unwrap_or(false) {
                        all_confirmed = false;
                        break;
                    }
                }
                if !stock_observation_approved(cloud) {
                    return false;
                }
                if all_confirmed {
                    let _ = std::fs::remove_file(bundle.path);
                }
            }
            if !settle_stock_capture(cloud, &key) {
                return false;
            }
            #[cfg(target_os = "linux")]
            if bundled_scene {
                suppress_stale_stock_thumbnail(&state.store, cloud, doc, page);
            }
            if stock_observation_approved(cloud) {
                push_thumbnail(state, client, config, cloud, doc, page).await;
            }
            // The server union-merged our bytes with concurrent web edits (or
            // holds web items this tablet never pulled): its stored state is a
            // superset of what we just pushed. Pull it right back so the
            // tablet converges NOW — without this the merged extras only
            // arrive on the next foreign change row, which may never come.
            // No loop: the pull records the pulled content hash in `pushed`,
            // so the write's own change event dedups, and re-pushing the
            // pulled union diffs to zero ops server-side. On a pull failure
            // the remembered revision stays behind, so both the change feed
            // and the sweep keep retrying it.
            if merged {
                eprintln!("cloud: {doc}/{page} was merged server-side; pulling union back");
                // propagate the pull-back's own success — the disk only holds
                // the union if this pull actually wrote it
                return pull_page_inner(
                    state,
                    client,
                    config,
                    cloud,
                    doc,
                    page,
                    PullMode::AfterUpload,
                )
                .await;
            }
            true
        }
        Err(UploadError::Rejected { status: 409, .. }) => {
            // The legacy relay cannot merge a stale CAS. We may adopt an
            // identical remote revision, but cannot replace an unpushed page
            // or recurse into another PUT using the same stale base.
            #[cfg(target_os = "linux")]
            if let (Some(pending), Some(root)) = (&submission, &editor_outbox) {
                // The legacy CAS definitively refused this source. Keep its
                // archive while the existing compatibility path checks the head.
                if pending.release_marker(root, doc, page).is_err() { return false; }
            }
            pull_page_inner(
                state,
                client,
                config,
                cloud,
                doc,
                page,
                PullMode::AfterUpload,
            )
            .await
        }
        Err(UploadError::PageMergeRefused(refusal)) => {
            if let Some(mut refusal) = refusal {
                let first_stock_image_conflict = cloud.partial_inventory && base.is_empty()
                    && refusal.revision.is_empty() && !refusal.recovery_assets.is_empty();
                if first_stock_image_conflict || recovery::is_digest(&refusal.revision) || valid_ops_revision(&refusal.revision) {
                    if !refusal.recovery_assets.is_empty() {
                        let Some(dir) = cloud.stock_recovery_dir.as_deref() else { return false };
                        match stage_stock_recovery(&state.store, dir, doc, page, &base, &local_rev, &refusal.recovery_assets) {
                            Ok(staged) => {
                                if !stock_observation_approved(cloud) {
                                    return false;
                                }
                                let _ = upload_stock_recovery(client, config, &staged.path).await;
                                remember_stock_assets(cloud, &key, &staged.assets);
                                refusal.recovery_assets.clear();
                            }
                            Err(error) => {
                                eprintln!("cloud: could not retain stock page {doc}/{page} ({error})");
                                return false;
                            }
                        }
                    } else if cloud.partial_inventory && !refusal.recovery_id.as_deref().is_some_and(crate::native_capture::uuid) {
                        return false;
                    }
                    if !stock_observation_approved(cloud) || !settle_stock_capture(cloud, &key) {
                        return false;
                    }
                    #[cfg(target_os = "linux")]
                    if let (Some(pending), Some(root)) = (&submission, &editor_outbox) {
                        if pending.release_marker(root, doc, page).is_err() { return false; }
                    }
                    eprintln!("cloud: push {doc}/{page} refused ({:?}); keeping the local edit pending", refusal.reason);
                    cloud.deferred_pages.insert(key, DeferredPage {
                        local_sha256: local_rev,
                        base_revision: base,
                        refusal,
                        confirmed_this_attempt: true,
                    });
                    return false;
                }
            }
            eprintln!("cloud: push {doc}/{page} failed: HTTP 422 without a confirmed merge refusal");
            false
        }
        Ok(r) => {
            eprintln!("cloud: push {doc}/{page} failed: HTTP {}", r.status());
            false
        }
        Err(error) => {
            eprintln!("cloud: push {doc}/{page} failed: {error}");
            false
        }
    }
}

fn remember_stock_assets(cloud: &mut CloudState, page: &str, assets: &[(String, String)]) {
    cloud.stock_retained_assets.extend(assets.iter().map(|(name, digest)| {
        (format!("{page}/{name}"), digest.clone())
    }));
}

fn settle_stock_capture(cloud: &mut CloudState, key: &str) -> bool {
    let Some(journal) = cloud.stock_observations.as_mut() else { return true };
    if let Err(error) = journal.settle(key) {
        eprintln!("cloud: stock observation {key} remains parked ({error})");
        return false;
    }
    refresh_stock_hold(cloud);
    true
}

fn stock_observation_pending(cloud: &CloudState, key: &str) -> bool {
    cloud.stock_observations.as_ref().is_some_and(|journal| journal.contains(key))
}

fn stock_install_pending(cloud: &CloudState) -> bool {
    #[cfg(target_os = "linux")]
    if let Some(root) = stock_install_root(cloud) {
        return stock_recovery::install::Page::pending(&root);
    }
    let _ = cloud;
    false
}

#[cfg(target_os = "linux")]
fn stock_install_root(cloud: &CloudState) -> Option<PathBuf> {
    // A credential rotation must still see an unfinished install. Its
    // recorded scope then determines whether the new pairing may replay it.
    Some(cloud.stock_recovery_dir.as_deref()?.with_file_name("stock-page-installs"))
}

fn refresh_stock_hold(cloud: &CloudState) {
    if let Some(held) = &cloud.stock_recovery_held {
        held.store(
            stock_install_pending(cloud) || cloud.stock_observations.as_ref().is_some_and(|journal| !journal.is_empty()),
            Ordering::Release,
        );
    }
}

fn stock_observation_approved(_cloud: &CloudState) -> bool {
    #[cfg(target_os = "linux")]
    if let Some(replay) = &_cloud.observation_replay {
        return replay.current();
    }
    true
}

fn pending_stock_pages(cloud: &CloudState) -> Vec<String> {
    cloud.stock_observations.as_ref().map_or_else(Vec::new, |journal| journal.keys().cloned().collect())
}

async fn retry_pending_stock_pages(state: &AppState, client: &reqwest::Client, config: &CloudConfig, cloud: &mut CloudState) {
    for key in pending_stock_pages(cloud) {
        if let Some((doc, page)) = key.split_once('/') {
            push_page(state, client, config, cloud, doc, page).await;
        }
    }
}

#[cfg(target_os = "linux")]
#[derive(PartialEq, Eq)]
struct StockPageStamp {
    native: Option<crate::store::FileStamp>,
    remote: Option<crate::store::FileStamp>,
    assets: Vec<(String, crate::store::FileStamp)>,
    detached: bool,
}

#[cfg(target_os = "linux")]
fn stock_asset_stamps(store: &Store, doc: &str, page: &str) -> Option<Vec<(String, crate::store::FileStamp)>> {
    let dir = store.xochitl_dir.join(doc).join(page);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(Vec::new()),
        Err(_) => return None,
    };
    let mut stamps = Vec::new();
    for entry in entries {
        let entry = entry.ok()?;
        let name = entry.file_name();
        let Some(name) = name.to_str().filter(|name| crate::store::valid_asset_filename(name)) else { continue };
        let (_, meta) = linked_live_asset(&entry.path())?;
        stamps.push((name.to_owned(), crate::store::FileStamp::from_metadata(&meta)?));
    }
    stamps.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    Some(stamps)
}

#[cfg(target_os = "linux")]
fn known_stock_assets(cloud: &CloudState, store: &Store, doc: &str, page: &str, assets: &[(String, crate::store::FileStamp)]) -> bool {
    assets.iter().all(|(name, _)| {
        let file = store.xochitl_dir.join(doc).join(page).join(name);
        let Some((file, _)) = linked_live_asset(&file) else { return false };
        let Some(bytes) = read_live_asset(&file) else { return false };
        let key = format!("{doc}/{page}/{name}");
        let digest = crate::store::sha256_hex(&bytes);
        let confirmed = cloud.asset_digests.get(&key).map(String::as_str);
        confirmed == Some(&digest) || cloud.stock_retained_assets.get(&key) == Some(&digest)
            || cloud.asset_install_intents.as_ref().is_some_and(|intents| {
            intents.proves(&key, &digest, confirmed)
        })
    })
}

#[cfg(target_os = "linux")]
fn stock_file_stamp(path: &Path) -> Option<Option<crate::store::FileStamp>> {
    match path.symlink_metadata() {
        Ok(meta) if meta.is_file() => Some(Some(crate::store::FileStamp::from_metadata(&meta)?)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(None),
        _ => None,
    }
}

#[cfg(target_os = "linux")]
fn stock_page_stamp(store: &Store, doc: &str, page: &str, detached: bool) -> Option<StockPageStamp> {
    let path = store.page_path(doc, page);
    Some(StockPageStamp {
        remote: stock_file_stamp(&path.with_extension("rm.remote"))?,
        native: stock_file_stamp(&path)?,
        assets: stock_asset_stamps(store, doc, page)?,
        detached,
    })
}

#[cfg(target_os = "linux")]
fn archive_stock_page(state: &AppState, cloud: &CloudState, doc: &str, page: &str, stamp: &StockPageStamp) -> bool {
    capture_stock_archive(state, cloud, doc, page, stamp).is_some()
}

#[cfg(target_os = "linux")]
fn capture_stock_archive(state: &AppState, cloud: &CloudState, doc: &str, page: &str, stamp: &StockPageStamp) -> Option<(PathBuf, bool)> {
    freeze_page_archive_with_freshness(state, cloud.stock_recovery_dir.as_deref()?, doc, page, stamp)
}

#[cfg(target_os = "linux")]
fn freeze_page_archive(state: &AppState, root: &Path, doc: &str, page: &str, stamp: &StockPageStamp) -> Option<PathBuf> {
    freeze_page_archive_with_freshness(state, root, doc, page, stamp).map(|(archive, _)| archive)
}

#[cfg(target_os = "linux")]
fn freeze_page_archive_with_freshness(state: &AppState, root: &Path, doc: &str, page: &str, stamp: &StockPageStamp) -> Option<(PathBuf, bool)> {
    let names: Vec<_> = stamp.assets.iter().map(|(name, _)| name.as_str()).collect();
    match stock_recovery::detached::archive_with_freshness(&state.store, root, doc, page, stamp.native.is_some(), stamp.remote.is_some(), &names) {
        Ok(path) => (stock_page_stamp(&state.store, doc, page, stamp.detached).as_ref() == Some(stamp)).then_some(path),
        Err(error) => {
            eprintln!("cloud: stock page {doc}/{page} still needs a local recovery copy ({error})");
            None
        }
    }
}

#[cfg(target_os = "linux")]
fn pending_stock_generations_intact(state: &AppState, cloud: &CloudState) -> bool {
    let mut intact = true;
    for key in pending_stock_pages(cloud) {
        let Some((doc, page)) = key.split_once('/') else { return false };
        let matches = state.store.read_page(doc, page).is_some_and(|(_, digest)| {
            cloud.stock_observations.as_ref().is_some_and(|journal| journal.check(&key, &digest).is_ok())
        });
        if matches { continue; }
        if let Some(root) = &cloud.editor_archive {
            if let Ok(Some(frozen)) = stock_recovery::editor_outbox::Submission::load(root, doc, page) {
                if cloud.stock_observations.as_ref().is_some_and(|journal| journal.check(&key, &frozen.sha).is_ok())
                    && frozen.bytes(root, page).is_ok() { continue; }
            }
        }
        intact = false;
        if let Some(stamp) = stock_page_stamp(&state.store, doc, page, true) {
            if stamp.native.is_some() || stamp.remote.is_some() || !stamp.assets.is_empty() {
                // The replacement can be kept without settling the older
                // generation named by the journal.
                archive_stock_page(state, cloud, doc, page, &stamp);
            }
        }
    }
    intact
}

#[cfg(target_os = "linux")]
async fn capture_stock_generation(
    state: &AppState, client: &reqwest::Client, config: &CloudConfig, cloud: &mut CloudState,
    state_path: &PathBuf, online_since: &std::sync::atomic::AtomicU64,
    stamps: &mut HashMap<String, StockPageStamp>,
) -> bool {
    if !pending_stock_generations_intact(state, cloud) {
        return false;
    }
    if cloud.asset_install_intents_unavailable {
        load_asset_install_intents(state_path, &state.store, cloud);
    }
    if cloud.page_install_intents_unavailable {
        load_page_install_intents(state_path, &state.store, cloud);
    }
    if cloud.asset_install_intents_unavailable || cloud.page_install_intents_unavailable {
        return false;
    }
    let Some(recovery_root) = cloud.stock_recovery_dir.as_deref() else { return false };
    let physical = match stock_recovery::detached::capture_inventory(&state.store, recovery_root) {
        Ok(physical) => physical,
        Err(error) => {
            eprintln!("cloud: cannot retain stock inventory ({error})");
            return false;
        }
    };
    let Some(exclusions) = fetch_exclusions(client, config).await else { return false };
    let Ok(docs) = state.store.read_authoritative_documents() else { return false };
    let excluded = expand_exclusions(&docs, &exclusions);
    let live: HashSet<_> = docs.iter().flat_map(|doc| doc.pages.iter().map(move |page| (doc.id.as_str(), page.id.as_str()))).collect();
    let mut present = HashSet::new();
    for (doc, page) in physical {
        if live.contains(&(doc.as_str(), page.as_str())) {
            continue;
        }
        let Some(stamp) = stock_page_stamp(&state.store, &doc, &page, true) else { return false };
        if stamp.native.is_none() && stamp.remote.is_none() && stamp.assets.is_empty() {
            continue;
        }
        let key = format!("{doc}/{page}");
        present.insert(key.clone());
        let pending = stock_observation_pending(cloud, &key);
        if !pending && stamps.get(&key) == Some(&stamp) {
            continue;
        }
        let digest = state.store.read_page(&doc, &page).map(|(_, digest)| digest);
        if pending && !cloud.stock_observations.as_ref().is_some_and(|journal| {
            digest.as_deref().is_some_and(|digest| journal.check(&key, digest).is_ok())
        }) {
            // Preserve the replacement separately. Its bytes do not satisfy
            // the earlier journal entry.
            archive_stock_page(state, cloud, &doc, &page, &stamp);
            return false;
        }
        let known = digest.as_deref().is_some_and(|digest| retained_stock_page(cloud, &key, digest))
            && known_stock_assets(cloud, &state.store, &doc, &page, &stamp.assets);
        if (stamp.remote.is_some() || !known) && !archive_stock_page(state, cloud, &doc, &page, &stamp) {
            return false;
        }
        if pending && !settle_stock_capture(cloud, &key) {
            return false;
        }
        stamps.insert(key, stamp);
    }
    if !push_documents(state, client, config, cloud, state_path, Some(&exclusions)).await {
        return false;
    }
    sync_window::refresh(&state.store, client, config, &mut cloud.sync_window, online_since).await;
    retry_pending_stock_pages(state, client, config, cloud).await;
    if !pending_stock_pages(cloud).is_empty() {
        return false;
    }
    for doc in docs {
        let held = excluded.contains(&doc.id) || cloud.sync_window.holds(&doc.id);
        for page in &doc.pages {
            if held {
                let remote = state.store.page_path(&doc.id, &page.id).with_extension("rm.remote");
                match stock_file_stamp(&remote) {
                    Some(None) => continue,
                    Some(Some(_)) => {}
                    None => return false,
                }
            }
            let Some(stamp) = stock_page_stamp(&state.store, &doc.id, &page.id, false) else { return false };
            let key = format!("{}/{}", doc.id, page.id);
            if !held {
                present.insert(key.clone());
            }
            let pending_sibling = stock_recovery::sibling::pending(cloud, &key);
            if !pending_sibling && stamps.get(&key) == Some(&stamp) {
                continue;
            }
            let has_remote = stamp.remote.is_some();
            if has_remote && stamps.get(&key) != Some(&stamp) {
                let Some((archive, fresh)) = capture_stock_archive(state, cloud, &doc.id, &page.id, &stamp) else { return false };
                if !held {
                    if let Err(error) = stock_recovery::sibling::queue(client, config, cloud, state_path, &doc.id, &page.id, &archive, fresh).await {
                        eprintln!("cloud: could not record stock sidecar {key} ({error})");
                        return false;
                    }
                }
            }
            if held {
                continue;
            }
            if stamp.native.is_some() {
                let Some((_, digest)) = state.store.read_page(&doc.id, &page.id) else { return false };
                let installed = cloud.page_install_intents.as_ref().is_some_and(|intents| {
                    intents.proves(&key, &digest, cloud.pushed.get(&key).map(String::as_str))
                });
                let assets_changed = stamps.get(&key).map_or(!stamp.assets.is_empty(), |previous| {
                    previous.assets != stamp.assets
                });
                if !installed && (assets_changed || !retained_stock_page(cloud, &key, &digest)) {
                    push_native_page(state, client, config, cloud, &doc.id, &page.id, assets_changed).await;
                    if !retained_stock_page(cloud, &key, &digest) {
                        return false;
                    }
                }
                if !has_remote && assets_changed && !known_stock_assets(cloud, &state.store, &doc.id, &page.id, &stamp.assets)
                    && !archive_stock_page(state, cloud, &doc.id, &page.id, &stamp)
                {
                    return false;
                }
            } else if !has_remote && !known_stock_assets(cloud, &state.store, &doc.id, &page.id, &stamp.assets)
                && !archive_stock_page(state, cloud, &doc.id, &page.id, &stamp)
            {
                return false;
            }
            if !stock_recovery::sibling::replay(state, client, config, cloud, state_path, &doc.id, &page.id).await {
                return false;
            }
            stamps.insert(key, stamp);
        }
    }
    stamps.retain(|key, _| present.contains(key));
    save(state_path, cloud) && crate::store::sync_directory(state_path.parent().expect("stock state has a directory")).is_ok()
}

#[cfg(target_os = "linux")]
fn retained_stock_page(cloud: &CloudState, key: &str, digest: &str) -> bool {
    !stock_observation_pending(cloud, key) && (
        should_skip_push(cloud.revisions.get(key).map_or("", String::as_str),
            cloud.pushed.get(key).map(String::as_str), digest)
        || cloud.pushed.get(key).is_some_and(|accepted| accepted == digest)
        || cloud.deferred_pages.get(key).is_some_and(|entry| entry.local_sha256 == digest)
    )
}

#[cfg(target_os = "linux")]
async fn finish_stock_install(state: &AppState, cloud: &mut CloudState, state_path: &PathBuf) -> bool {
    let result = async {
        let root = stock_install_root(cloud).ok_or_else(|| std::io::Error::other("missing stock directory"))?;
        let journal = cloud.stock_observations.as_ref().ok_or_else(|| std::io::Error::other("missing stock journal"))?;
        let Some(projected) = stock_recovery::install::Page::load(&root, journal.scope())? else {
            return Ok(());
        };
        projected.apply(&root, &state.store).await?;
        let key = format!("{}/{}", projected.doc, projected.page);
        for asset in projected.assets.into_iter().map(|asset| asset.target) {
            let asset_key = format!("{key}/{}", asset.name);
            cloud.asset_digests.insert(asset_key.clone(), asset.sha256);
            cloud.asset_file_stamps.remove(&asset_key);
            if let Some(intents) = cloud.asset_install_intents.as_mut() {
                intents.settle(&asset_key);
            }
        }
        if let Some(head) = projected.asset_head {
            cloud.asset_heads.insert(key.clone(), head);
            cloud.asset_lineage = true;
        }
        cloud.remember_native(&key, projected.revision, Some(projected.sha256.clone()));
        cloud.pushed.insert(key.clone(), projected.sha256);
        cloud.deferred_pages.remove(&key);
        cloud.pages_needing_revision_check.remove(&key);
        if let Some(intents) = cloud.page_install_intents.as_mut() {
            intents.settle(&key);
        }
        if !save(state_path, cloud) {
            return Err(std::io::Error::other("stock install acknowledgments were not saved"));
        }
        stock_recovery::install::Page::retire(&root)
    }.await;
    refresh_stock_hold(cloud);
    if let Err(error) = result {
        eprintln!("cloud: stock page install is pending ({error})");
        return false;
    }
    true
}

/// Reconcile files written by the editor using its ordinary directory scan.
async fn push_assets(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    doc: &str,
    page: &str,
) {
    push_page_assets(state, client, config, cloud, doc, page, None).await;
}

/// A stock directory can also hold images used only by a conflict sibling.
/// Only a canonical page acknowledgment and its frozen files permit stock PUTs.
async fn push_page_assets(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    doc: &str,
    page: &str,
    stock_assets: Option<&[(String, String)]>,
) {
    if cloud.partial_inventory != stock_assets.is_some() || stock_assets.is_some_and(|assets| assets.is_empty()) {
        return;
    }
    if stock_install_pending(cloud) || cloud.sync_window.holds(doc) {
        return;
    }
    if cloud.asset_install_intents_unavailable {
        // The local directory can contain a downloaded image whose proof is
        // temporarily unreadable. Wait before presenting any image as local.
        return;
    }
    let dir = state.store.xochitl_dir.join(doc).join(page);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return; // no asset dir: nothing to push
    };
    for entry in entries.flatten() {
        if !stock_observation_approved(cloud) {
            return;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !crate::store::valid_asset_filename(name) {
            continue;
        }
        let stock_digest = match stock_assets {
            Some(assets) => match assets.iter().find(|(file, _)| file == name) {
                Some((_, digest)) => Some(digest.as_str()),
                None => continue,
            },
            None => None,
        };
        // Skip confirmed bytes, even when a harmless metadata change means
        // the local file generation needs rechecking. Failed uploads retry.
        let key = format!("{doc}/{page}/{name}");
        let mut path = entry.path();
        let Ok(mut metadata) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if metadata.is_symlink() {
            let Some((target, target_metadata)) = linked_live_asset(&path) else {
                continue;
            };
            path = target;
            metadata = target_metadata;
        }
        if !metadata.is_file() {
            continue;
        }
        let mtime = metadata.modified().ok().and_then(mtime_value_ms);
        let stamp = crate::store::FileStamp::from_metadata(&metadata);
        if resolve_asset_upload_attempt(&state.store, client, config, cloud, doc, page, name, &key, None)
            .await.is_none()
        {
            continue;
        }
        let confirmed = cloud.asset_digests.get(&key).cloned();
        let same_file = stamp.as_ref().is_some_and(|stamp| cloud.asset_file_stamps.get(&key) == Some(stamp));
        let same_legacy_mtime = confirmed.is_none()
            && mtime.is_some_and(|mtime| cloud.assets.get(&key) == Some(&mtime));
        if same_file || same_legacy_mtime {
            continue;
        }
        let Some(bytes) = read_live_asset(&path) else {
            continue;
        };
        if !std::fs::symlink_metadata(&path).is_ok_and(|current| {
            current.is_file() && crate::store::FileStamp::from_metadata(&current) == stamp
        }) {
            continue;
        }
        let digest = crate::store::sha256_hex(&bytes);
        if stock_digest.is_some_and(|captured| captured != digest) {
            continue;
        }
        if confirmed.as_ref() == Some(&digest) {
            if let Some(stamp) = stamp {
                cloud.asset_file_stamps.insert(key, stamp);
            }
            continue;
        }
        if stock_digest.is_some() && confirmed.is_some() {
            // The ACK proves a reference to this name, not permission to
            // replace an existing image placement. The stock bundle retains
            // the alternative when the relay already owns a different file.
            continue;
        }
        if cloud.asset_install_intents.as_ref().is_some_and(|intents| {
            intents.proves(&key, &digest, confirmed.as_deref())
        }) {
            // A pull may have renamed the image without certifying its
            // directory. Startup pushes before it reconciles relay state.
            continue;
        }
        let url = format!(
            "{}/api/documents/{doc}/pages/{page}/assets/{name}",
            config.url
        );
        if !reserve_asset_receipt(cloud, &key) {
            cloud.transient_upload_failure = true;
            return;
        }
        let route = if cloud.asset_lineage { "replace-with-lineage" } else { "replace" };
        let page_key = format!("{doc}/{page}");
        let basis = asset_lineage_basis(cloud, &page_key);
        let newly_submitted = if let Some(intents) = cloud.asset_install_intents.as_mut() {
            match intents.record_upload_attempt(&key, confirmed.as_deref(), &digest, &basis) {
                Ok(newly_submitted) => newly_submitted,
                Err(error) => {
                    eprintln!("cloud: could not record outgoing asset {key} ({error})");
                    cloud.transient_upload_failure = true;
                    return;
                }
            }
        } else {
            false
        };
        let mut request = basis.request(client.put(format!("{url}/{route}")).header("x-device-token", &config.token));
        request = match &confirmed {
            Some(predecessor) => request.header("if-match", format!("\"{predecessor}\"")),
            None => request.header("if-none-match", "*"),
        };
        if !stock_observation_approved(cloud) {
            return;
        }
        let accepted = match send_upload(cloud, request.body(bytes)).await {
            Ok(response) => {
                let valid = response.status() == reqwest::StatusCode::OK
                    && asset_response_digest(&response) == Some(digest.as_str())
                    && confirm_asset_put(cloud, response, &page_key, &key, confirmed.as_deref(), &digest).await;
                if !valid && cloud.asset_lineage {
                    cloud.transient_upload_failure = true;
                }
                valid
            }
            Err(UploadError::Rejected { status: 404, .. }) if confirmed.is_none() && !cloud.asset_lineage => {
                let present = legacy_asset_matches(client, config, &url, &digest).await;
                if !present {
                    eprintln!("cloud: asset push {name} held: relay does not support safe asset writes");
                }
                present
            }
            Err(error) => {
                // Stock retries re-observe the page from these durable intents.
                // Capacity refusals did not write bytes but still leave a
                // referenced, missing image that can upload when space clears.
                let stock_capacity = stock_digest.is_some()
                    && matches!(error, UploadError::Rejected { status: 503 | 507, .. });
                if newly_submitted && !stock_capacity
                    && matches!(error, UploadError::Rejected { asset_not_committed: true, .. })
                {
                    if let Some(intents) = cloud.asset_install_intents.as_mut() {
                        if let Err(error) = intents.remove_rejected_upload(&key, confirmed.as_deref()) {
                            eprintln!("cloud: could not retire refused asset {key} ({error})");
                        }
                    }
                }
                eprintln!("cloud: asset push {name} held: {error}");
                false
            }
        };
        if accepted {
            if let Some(m) = mtime {
                cloud.assets.insert(key.clone(), m);
            }
            if let Some(stamp) = stamp {
                cloud.asset_file_stamps.insert(key.clone(), stamp);
            }
            if let Some(intents) = cloud.asset_install_intents.as_mut() {
                intents.settle(&key);
            }
            cloud.asset_digests.insert(key, digest);
        }
    }
}

async fn retry_asset_uploads(
    state: &AppState, client: &reqwest::Client, config: &CloudConfig, cloud: &mut CloudState,
) {
    let mut pages = std::mem::take(&mut cloud.asset_upload_wakes);
    if let Some(intents) = &cloud.asset_install_intents {
        pages.extend(intents.pending_upload_pages());
    }
    if pages.is_empty() {
        return;
    }
    let docs = state.store.list_documents();
    let excluded = expand_exclusions(&docs, &cloud.exclusions.iter().cloned().collect());
    for doc in docs.iter().filter(|doc| !excluded.contains(&doc.id)) {
        for page in doc.pages.iter().filter(|page| pages.contains(&format!("{}/{}", doc.id, page.id))) {
            if cloud.partial_inventory {
                push_native_page(state, client, config, cloud, &doc.id, &page.id, true).await;
            } else {
                push_assets(state, client, config, cloud, &doc.id, &page.id).await;
            }
        }
    }
}

fn reserve_asset_receipt(cloud: &mut CloudState, key: &str) -> bool {
    let Some(intents) = cloud.asset_install_intents.as_ref() else {
        return !cloud.asset_lineage;
    };
    if intents.has_slot(key) {
        return true;
    }
    // Bulk reconciliation can confirm hundreds of assets before the loop's
    // normal state save. Flush settled receipts before publishing more bytes.
    let path = intents.state_path().to_owned();
    save(&path, cloud) && cloud.asset_install_intents.as_ref().is_some_and(|intents| intents.has_slot(key))
}

impl AssetLineageBasis {
    fn request(&self, mut request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        request = request.header(ASSET_LINEAGE, "1");
        if let Some(token) = &self.predecessor {
            request = request.header("x-weft-asset-base", token);
        }
        if let Some(fingerprint) = &self.fingerprint {
            request = request.header("x-weft-asset-fingerprint", fingerprint);
        }
        request
    }
}

fn asset_lineage_basis(cloud: &CloudState, page: &str) -> AssetLineageBasis {
    if let Some(head) = cloud.asset_heads.get(page) {
        return AssetLineageBasis { predecessor: Some(head.token.clone()), fingerprint: None };
    }
    let prefix = format!("{page}/");
    let mut files: Vec<_> = cloud.asset_digests.iter().filter_map(|(key, sha)| {
        let name = key.strip_prefix(&prefix)?;
        (crate::store::valid_asset_filename(name) && recovery::is_digest(sha)).then_some((name, sha))
    }).collect();
    files.sort_unstable_by_key(|(name, _)| *name);
    AssetLineageBasis {
        predecessor: None,
        fingerprint: serde_json::to_vec(&files).ok().map(|bytes| crate::store::sha256_hex(&bytes)),
    }
}

fn valid_asset_head(new: Option<&AssetHead>, previous: Option<&AssetHead>) -> bool {
    new.map_or(previous.is_none(), |head| head.valid() && previous.is_none_or(|old| head.follows(old)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssetUploadAck {
    asset_head: serde_json::Value,
}

async fn confirm_asset_put(
    cloud: &mut CloudState, response: reqwest::Response, page: &str, key: &str,
    previous: Option<&str>, digest: &str,
) -> bool {
    let marked = response.headers().get(ASSET_LINEAGE).is_some_and(|value| value == "1");
    if !marked {
        return !cloud.asset_lineage;
    }
    cloud.asset_lineage = true;
    let Some(ack) = bounded_json::<AssetUploadAck>(response, 4096).await else { return false };
    let Ok(head) = serde_json::from_value::<Option<AssetHead>>(ack.asset_head) else { return false };
    if !valid_asset_head(head.as_ref(), cloud.asset_heads.get(page)) {
        return false;
    }
    if let Some(head) = head {
        let Some(intents) = cloud.asset_install_intents.as_mut() else { return false };
        if intents.record_asset_upload(key, previous, digest, &head).is_err() {
            return false;
        }
        cloud.asset_heads.insert(page.to_owned(), head);
    }
    true
}

/// Resolve an interrupted upload against the original lineage. Matching the
/// submitted file acknowledges the relay base without touching the local file.
async fn resolve_asset_upload_attempt(
    store: &Store, client: &reqwest::Client, config: &CloudConfig, cloud: &mut CloudState,
    doc: &str, page: &str, name: &str, key: &str, observed_native: Option<(&str, &str)>,
) -> Option<bool> {
    let Some((submitted, attempts)) = cloud.asset_install_intents.as_ref()
        .and_then(|intents| intents.pending_upload(key))
        .map(|(sha, basis)| (sha.to_owned(), basis.clone()))
    else {
        return Some(false);
    };
    // Retain the original requested lineage while tentative CAS writes race.
    let basis = &attempts.basis;
    let page_key = format!("{doc}/{page}");
    let remembered_sha;
    let (revision, native_sha) = if let Some(pair) = observed_native {
        pair
    } else {
        let revision = cloud.revisions.get(&page_key)?;
        remembered_sha = live_native_sha(cloud, store, doc, page, &page_key, revision)?;
        (revision.as_str(), remembered_sha.as_str())
    };
    let response = basis.request(client
        .get(format!("{}/api/documents/{doc}/pages/{page}/assets", config.url))
        .query(&[("live-rm-proof", "1")])
        .header("x-device-token", &config.token)
        .header("x-base-revision", revision)
        .header("x-weft-native-base-sha256", native_sha))
        .send().await.ok()?;
    let marked = response.headers().get(ASSET_LINEAGE).is_some_and(|v| v == "1");
    if !marked && !cloud.asset_lineage && matches!(response.status().as_u16(), 200 | 404) {
        // Older relays keep the previous per-file CAS contract. They cannot
        // confirm a different digest from their unqualified catalogue.
        return Some(false);
    }
    cloud.asset_lineage |= marked;
    if response.status() != reqwest::StatusCode::OK || !marked
        || response.headers().get(NATIVE_SYNC_PROOF).is_none_or(|v| v != "1")
    {
        return None;
    }
    let proof = bounded_json::<ProvenAssetCatalogue>(response, RECOVERY_RESPONSE_LIMIT).await?;
    if proof.native_basis.revision != revision || proof.native_basis.sha256 != native_sha {
        return None;
    }
    let lineage = proof.asset_lineage?;
    if lineage.basis != *basis || (basis.predecessor.is_none() && !lineage.legacy_matches)
        || !valid_asset_head(lineage.current.as_ref(), cloud.asset_heads.get(&page_key))
    {
        return None;
    }
    let remote = if proof.catalogue.files.iter().any(|file| file == name) {
        Some(proof.catalogue.digests.get(name).filter(|sha| recovery::is_digest(sha))?.as_str())
    } else {
        None
    };
    let previous = cloud.asset_digests.get(key).map(String::as_str);
    let intents = cloud.asset_install_intents.as_mut()?;
    if let Some(digest) = remote.filter(|sha| attempts.includes(&submitted, sha)) {
        let head = lineage.current.as_ref()?;
        intents.record_asset_upload(key, previous, digest, head).ok()?;
        cloud.asset_digests.insert(key.to_owned(), digest.to_owned());
        cloud.asset_file_stamps.remove(key);
        intents.settle(key);
    } else if remote != previous {
        return None; // a third version must never become the upload base
    }
    // Observing the old digest does not prove the first request is terminal.
    // Keep its submitted digest until either write is confirmed.
    if let Some(head) = lineage.current {
        cloud.asset_heads.insert(page_key, head);
    }
    Some(true)
}

/// Legacy relays can confirm existing bytes but cannot create a name safely:
/// another writer can fill the name between a missing read and a blind PUT.
async fn legacy_asset_matches(
    client: &reqwest::Client,
    config: &CloudConfig,
    url: &str,
    digest: &str,
) -> bool {
    client.get(url)
        .header("x-device-token", &config.token)
        .header("if-none-match", format!("\"{digest}\""))
        .send().await.is_ok_and(|response| {
            matches!(response.status(), reqwest::StatusCode::OK | reqwest::StatusCode::NOT_MODIFIED)
                && asset_response_digest(&response) == Some(digest)
        })
}

fn thumbnail_path(store: &Store, doc: &str, page: &str) -> PathBuf {
    store.xochitl_dir.join(format!("{doc}.thumbnails")).join(format!("{page}.png"))
}

#[cfg(target_os = "linux")]
fn suppress_stale_stock_thumbnail(store: &Store, cloud: &mut CloudState, doc: &str, page: &str) {
    if let Ok(meta) = std::fs::metadata(thumbnail_path(store, doc, page)) {
        let mtime = meta.modified().ok().and_then(mtime_value_ms).unwrap_or(0);
        cloud.thumbnails.insert(format!("{doc}/{page}"), mtime);
    }
}

/// Push xochitl's own rendered page thumbnail (<doc>.thumbnails/<page>.png) so
/// the hosted library shows the same preview the tablet shows. Best-effort:
/// a missing thumbnail (page never opened) is simply skipped.
async fn push_thumbnail(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    doc: &str,
    page: &str,
) {
    if cloud.sync_window.holds(doc) {
        return;
    }
    let path = thumbnail_path(&state.store, doc, page);
    // Dedup by file mtime so we don't re-push unchanged thumbnails each
    // reconcile. Skip silently if there's no thumbnail yet (page never opened).
    let Ok(meta) = std::fs::metadata(&path) else {
        return;
    };
    let mtime = meta.modified().ok().and_then(mtime_value_ms).unwrap_or(0);
    let key = format!("{doc}/{page}");
    if cloud.thumbnails.get(&key) == Some(&mtime) {
        return; // already pushed this version
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return;
    };
    let url = format!("{}/api/documents/{doc}/pages/{page}/thumbnail", config.url);
    match send_upload(
        cloud,
        client
            .put(&url)
            .header("x-device-token", &config.token)
            .body(bytes),
    )
    .await
    {
        Ok(_) => {
            cloud.thumbnails.insert(key, mtime);
        }
        Err(error) => eprintln!("cloud: thumbnail push {doc}/{page} failed: {error}"),
    }
}

/// Percent-encode a path segment (template names contain spaces). UTF-8 safe.
fn pct(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Outcome of a source push. TooBig means THIS file doesn't fit the free
/// budget (skip it, keep trying smaller/colder ones — an oversized hottest
/// source must never starve everything behind it); QuotaFull means the
/// server refused this upload under the source quota. Callers defer new
/// sources until the next reconcile and can still try resident replacements.
#[derive(PartialEq, Debug)]
enum PushFileOutcome {
    /// Uploaded (or nothing to upload / already deduped / transient failure —
    /// none of which should stop the source phase).
    Done,
    /// Skipped locally: the file is larger than the remaining budget.
    TooBig,
    /// The server refused with a SOURCES-class quota 507: the budget is full.
    QuotaFull,
}

/// Would a file of `size` bytes fit the remaining sources budget?
/// None = unknown/unlimited (always attempt; the 507 stop backstops).
fn fits_sources_budget(size: u64, budget: &Option<u64>) -> bool {
    budget.map_or(true, |rem| size <= rem)
}

/// Free bytes left in the SOURCES budget (limit − usage), from /api/usage.
/// None = unlimited (limit 0) or unknown (old cloud / network error) —
/// pushes are then attempted unconditionally and the 507 stop backstops.
async fn fetch_sources_budget(client: &reqwest::Client, config: &CloudConfig) -> Option<u64> {
    let r = client
        .get(format!("{}/api/usage", config.url))
        .header("x-device-token", &config.token)
        .send()
        .await
        .ok()?;
    if !r.status().is_success() {
        return None;
    }
    let body = r.json::<serde_json::Value>().await.ok()?;
    let sources = body.get("sources")?;
    let limit = sources.get("limit").and_then(|v| v.as_u64())?;
    if limit == 0 {
        return None; // explicitly unlimited
    }
    let bytes = sources.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0);
    Some(limit.saturating_sub(bytes))
}

/// The set of source docs the cloud currently has resident (GET /api/sources).
/// `None` on any error — callers keep their push dedup unchanged rather than
/// treating a network blip as "everything was evicted" (which would re-push all
/// sources). (#81)
async fn fetch_resident_sources(
    client: &reqwest::Client,
    config: &CloudConfig,
) -> Option<std::collections::HashSet<String>> {
    let r = client
        .get(format!("{}/api/sources", config.url))
        .header("x-device-token", &config.token)
        .send()
        .await
        .ok()?;
    if !r.status().is_success() {
        return None;
    }
    let body = r.json::<serde_json::Value>().await.ok()?;
    let docs = body.get("docs")?.as_array()?;
    docs.iter()
        .map(|entry| {
            entry
                .as_str()
                .filter(|id| {
                    crate::store::safe_id(id) && *id != "." && !id.chars().any(char::is_control)
                })
                .map(String::from)
        })
        .collect()
}

/// A sources-class quota refusal: HTTP 507 whose body says class=sources.
/// A capacity 507 (reason=capacity) or a created 507 is NOT one — those
/// affect every write and the created loop already surfaces them. Pure for
/// unit tests.
fn is_sources_quota_full(status: u16, body: &serde_json::Value) -> bool {
    status == 507 && body.get("class").and_then(|v| v.as_str()) == Some("sources")
}

#[derive(Deserialize)]
struct SourceUploadAck {
    ok: bool,
}

/// Push the document's source PDF (xochitl converts EPUBs to <doc>.pdf), the
/// underlay the editor renders behind the ink. Deduped by mtime after the relay
/// confirms the upload; a quota refusal records nothing.
async fn push_file(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    doc: &str,
    budget: &mut Option<u64>,
) -> PushFileOutcome {
    if cloud.sync_window.holds(doc) {
        return PushFileOutcome::Done;
    }
    let path = state.store.xochitl_dir.join(format!("{doc}.pdf"));
    let Some(mtime) = mtime_ms(&path) else {
        return PushFileOutcome::Done; // notebooks (no PDF) and unopened EPUBs have none
    };
    if cloud.files.get(doc) == Some(&mtime) {
        return PushFileOutcome::Done;
    }
    // Stat the size BEFORE reading the file into RAM. A big scanned-book PDF can
    // be larger than the tablet's total memory (1-2 GB); slurping it just to
    // discover it doesn't fit OOM-kills the daemon, which Restart=always
    // relaunches straight into reconcile_all -> the same file -> OOM again = a
    // crash loop that stalls ALL sync (#74). Stat is O(1); read only once we
    // KNOW the file both fits the server and fits the budget.
    let Ok(size) = std::fs::metadata(&path).map(|m| m.len()) else {
        return PushFileOutcome::Done;
    };
    // Absolute ceiling, independent of cloud budget: the server rejects any
    // source upload over MAX_SOURCE_BYTES (413), so a larger file can NEVER
    // sync — reading it into RAM would only OOM the daemon for nothing. This is
    // the real crash-loop guard: fits_sources_budget() returns true for an
    // unlimited or unknown (fetch-failed) budget, so without this ceiling a
    // multi-GB PDF on the common free/unmetered cloud would still be slurped
    // whole and OOM. Capping here bounds the read below to <= MAX_SOURCE_BYTES.
    if size > MAX_SOURCE_BYTES {
        eprintln!(
            "cloud: {doc} ({size} B) exceeds the {MAX_SOURCE_BYTES} B server limit — tablet-only"
        );
        return PushFileOutcome::TooBig;
    }
    // Local budget pre-check: an oversized hottest source must NOT starve the
    // colder ones behind it (a 2 GB PDF with 500 MB free would 507 forever and
    // block a fitting 10 MB doc). TooBig skips only THIS file; the loop keeps
    // trying smaller/colder ones.
    if !fits_sources_budget(size, budget) {
        eprintln!("cloud: {doc} ({size} B) exceeds the free source budget — tablet-only for now");
        return PushFileOutcome::TooBig;
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return PushFileOutcome::Done;
    };
    let url = format!("{}/api/documents/{doc}/file", config.url);
    match send_upload(
        cloud,
        client
            .put(&url)
            .header("x-device-token", &config.token)
            .header("content-type", "application/pdf")
            .body(bytes),
    )
    .await
    {
        Ok(response) => {
            let ack = bounded_json::<SourceUploadAck>(response, 4096).await;
            if !ack.is_some_and(|ack| ack.ok) {
                cloud.transient_upload_failure = true;
                eprintln!("cloud: file push {doc} received an invalid source upload receipt");
                return PushFileOutcome::Done;
            }
            cloud.files.insert(doc.to_string(), mtime);
            // debit the local estimate so the next file in this pass is judged
            // against the remaining room (server usage lags our own writes)
            if let Some(rem) = budget {
                *rem = rem.saturating_sub(size);
            }
            PushFileOutcome::Done
        }
        Err(UploadError::Rejected { sources_quota: true, .. }) => {
            // Our estimate was stale; stop and re-estimate next reconcile.
            eprintln!("cloud: source budget full — {doc} stays tablet-only");
            *budget = Some(0);
            PushFileOutcome::QuotaFull
        }
        Err(error) => {
            eprintln!("cloud: file push {doc} failed: {error}");
            PushFileOutcome::Done
        }
    }
}

/// Push page templates (line/grid backgrounds) the notebooks may reference.
/// One file per template name (preferring the JSON DSL, then svg, then png),
/// deduped by mtime. Small firmware assets, pushed once.
async fn push_templates(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
) {
    let Ok(entries) = std::fs::read_dir(&state.templates_dir) else {
        return;
    };
    // best (lowest-priority-number) file per template stem
    let mut best: HashMap<String, (u8, std::path::PathBuf, &'static str)> = HashMap::new();
    for e in entries.flatten() {
        let p = e.path();
        let (Some(stem), Some(ext)) = (
            p.file_stem().and_then(|s| s.to_str()).map(String::from),
            p.extension().and_then(|s| s.to_str()),
        ) else {
            continue;
        };
        let (prio, mime): (u8, &str) = match ext {
            "template" => (0, "application/json"),
            "svg" => (1, "image/svg+xml"),
            "png" => (2, "image/png"),
            _ => continue,
        };
        match best.get(&stem) {
            Some((cur, _, _)) if *cur <= prio => {}
            _ => {
                best.insert(stem, (prio, p, mime));
            }
        }
    }
    for (name, (_, path, mime)) in best {
        let Some(mtime) = mtime_ms(&path) else {
            continue;
        };
        if cloud.templates.get(&name) == Some(&mtime) {
            continue;
        }
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        let url = format!("{}/api/templates/{}", config.url, pct(&name));
        match send_upload(
            cloud,
            client
                .put(&url)
                .header("x-device-token", &config.token)
                .header("content-type", mime)
                .body(bytes),
        )
        .await
        {
            Ok(_) => {
                cloud.templates.insert(name, mtime);
            }
            Err(error) => eprintln!("cloud: template push {name} failed: {error}"),
        }
    }
}

/// Should the reconcile sweep re-pull a page? Yes when the cloud reports a
/// non-empty revision that differs from what the daemon remembers. Pure for
/// unit tests. An empty cloud revision (a blob row that never stored) or a
/// missing entry never pulls; an unknown page (nothing remembered) with real
/// cloud content DOES pull — that's a page the daemon lost track of.
fn needs_pull(remembered: Option<&str>, cloud_rev: &str) -> bool {
    !cloud_rev.is_empty() && remembered != Some(cloud_rev)
}

/// The self-healing pull sweep: fetch every page's CURRENT cloud revision in
/// one call (GET /api/revisions) and re-pull any page whose marker differs
/// from the one we remember. The change feed alone cannot recover a change
/// that was ever consumed-but-skipped (the weft-cal15 class: snapshot-only
/// text edits under the old op-head-only marker) — the cursor is already past
/// it and nothing replays it. This sweep compares ABSOLUTE state, so any such
/// divergence heals on the next reconcile.
///
/// Cost discipline (owner requirement): the request carries If-None-Match
/// with the ETag from the last sweep — an unchanged cloud answers 304 with an
/// EMPTY body, so the steady state is one header-only round trip, not a
/// re-download of every marker. `etag` is process-memory only, deliberately:
/// a daemon restart always does one full sweep (that boot sweep is what heals
/// divergence accumulated while it was down). Old clouds without the route:
/// skipped, the change feed still works.
async fn reconcile_pulls(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    docs: &[crate::store::DocEntry],
    etag: &mut Option<String>,
    sync_live_assets: bool,
) {
    let recovery_enabled = cloud.recovery_root.is_some();
    // Use the existing asset-aware inventory independently of whether
    // recovery sidecars are enabled. It contains markers, not asset bytes.
    let include_assets = sync_live_assets || recovery_enabled;
    let recheck = !cloud.pages_needing_revision_check.is_empty() && docs.iter().any(|doc| {
        doc.pages.iter().any(|page| cloud.pages_needing_revision_check.contains(&format!("{}/{}", doc.id, page.id)))
    });
    let validator = if recheck { None } else { etag.as_deref() };
    let inventory = read_revisions(client, config, validator, include_assets).await;
    let (fresh_etag, body) = match inventory {
        Some((tag, Some(body))) => (tag, body),
        Some((_, None)) => return, // unchanged
        None if include_assets => {
            // Recovery index limits or faults must not disable the ordinary
            // divergence repair. Do not memoize this fallback for recovery.
            let Some((_, Some(body))) = read_revisions(client, config, None, false).await else {
                return;
            };
            (None, body)
        }
        None => return, // old relay without an inventory: change feed still works
    };
    let Some(pages) = body.get("pages").and_then(|v| v.as_object()) else {
        return;
    };
    let asset_markers = body.get("assets").and_then(|v| v.as_object());
    let mut all_ok = true;
    let mut live_assets_pending = false;
    let mut capture = Vec::new();
    for doc in docs {
        for page in &doc.pages {
            let key = format!("{}/{}", doc.id, page.id);
            let Some(cloud_rev) = pages.get(&key).and_then(|v| v.as_str()) else {
                continue; // cloud has never seen this page: push-only territory
            };
            if cloud_rev.is_empty() {
                continue;
            }
            let remembered = cloud.revisions.get(&key).map(String::as_str);
            if regressed_revision(remembered, cloud_rev) {
                if cloud.pages_needing_revision_check.insert(key) {
                    eprintln!("cloud: older revision in inventory for {}/{}; keeping the tablet page", doc.id, page.id);
                }
                all_ok = false;
                live_assets_pending = true;
                continue;
            }
            let asset_marker = asset_markers.map(|markers| {
                markers
                    .get(&key)
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
            });
            let pending_install = cloud.page_install_intents.as_ref().is_some_and(|intents| intents.is_pending(&key));
            if (needs_pull(remembered, cloud_rev) || pending_install || cloud.pages_needing_revision_check.contains(&key))
                && !pull_page(state, client, config, cloud, &doc.id, &page.id).await
            {
                all_ok = false;
                // When the native read fails, leave its assets pending too.
                live_assets_pending = true;
                continue;
            }
            if let Some(marker) = asset_marker.filter(|marker| sync_live_assets && !marker.is_empty()) {
                if cloud.live_asset_revisions.get(&key).map(String::as_str) != Some(marker) {
                    if reconcile_live_assets(state, client, config, cloud, &doc.id, &page.id).await {
                        cloud.live_asset_revisions.insert(key.clone(), marker.to_owned());
                    } else {
                        all_ok = false;
                        live_assets_pending = true;
                    }
                }
            }
            if cloud.pages_needing_revision_check.contains(&key) {
                continue;
            }
            if recovery_enabled && needs_recovery(cloud, &key, cloud_rev, asset_marker) {
                capture.push((
                    key,
                    doc.id.as_str(),
                    page.id.as_str(),
                    cloud_rev,
                    asset_marker,
                ));
            }
        }
    }
    if sync_live_assets {
        cloud.live_assets_pending = live_assets_pending;
    }
    capture.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    let start = cloud.recovery_after.as_ref().map_or(0, |after| {
        capture.partition_point(|(key, ..)| key <= after) % capture.len().max(1)
    });
    let deadline = tokio::time::Instant::now() + RECOVERY_TIMEOUT;
    cloud.recovery_after = None;
    for (i, (key, doc, page, cloud_rev, asset_marker)) in capture
        .iter()
        .cycle()
        .skip(start)
        .take(capture.len())
        .enumerate()
    {
        if i >= 8 || tokio::time::Instant::now() >= deadline {
            all_ok = false;
            break;
        }
        if !pull_page_inner(
            state,
            client,
            config,
            cloud,
            doc,
            page,
            PullMode::Recovery(deadline),
        )
        .await
            || needs_recovery(cloud, key, cloud_rev, *asset_marker)
        {
            all_ok = false;
        }
        cloud.recovery_after = Some(key.clone());
    }
    if all_ok {
        cloud.recovery_after = None;
    }
    // Commit the validator only after a fully-successful sweep: a partial
    // sweep behind a cached 304 would leave the failed pages unhealed until
    // some unrelated change moved the ETag.
    if all_ok {
        *etag = fresh_etag;
    }
}

async fn read_revisions(
    client: &reqwest::Client,
    config: &CloudConfig,
    etag: Option<&str>,
    capture: bool,
) -> Option<(Option<String>, Option<serde_json::Value>)> {
    let mut req = client
        .get(format!("{}/api/revisions", config.url))
        .header("x-device-token", &config.token);
    if capture {
        req = req.header("x-weft-recovery", "1").timeout(RECOVERY_TIMEOUT);
    }
    if let Some(tag) = etag {
        req = req.header("if-none-match", tag);
    }
    let response = req.send().await.ok()?;
    if response.status().as_u16() == 304 {
        return Some((None, None));
    }
    let response = response.error_for_status().ok()?;
    let tag = response
        .headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let body: serde_json::Value = if capture {
        bounded_json(response, RECOVERY_RESPONSE_LIMIT).await?
    } else {
        response.json().await.ok()?
    };
    body.get("pages")?.as_object()?;
    Some((tag, Some(body)))
}

fn needs_recovery(
    cloud: &CloudState,
    key: &str,
    native_rev: &str,
    asset_rev: Option<&str>,
) -> bool {
    asset_rev.is_some_and(|asset| {
        cloud.pulled_asset_revisions.get(key).map(String::as_str) != Some(asset)
            || (cloud.recovery_root.is_some()
                && cloud
                    .protected
                    .get(key)
                    .map(|(rev, assets)| (rev.as_str(), assets.as_str()))
                    != Some((native_rev, asset)))
    })
}

async fn reconcile_current_pulls(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    etag: &mut Option<String>,
) {
    let mut docs = state.store.list_documents();
    let excluded = expand_exclusions(&docs, &cloud.exclusions.iter().cloned().collect());
    docs.retain(|d| !excluded.contains(&d.id) && !cloud.sync_window.holds(&d.id));
    reconcile_pulls(state, client, config, cloud, &docs, etag, true).await;
}

/// Full reconcile: walk every local document/page and push anything the cloud
/// doesn't already have (each push is deduped, so this is cheap once synced).
/// Without this, existing notebooks never reach the cloud because they emit no
/// change event — only edits made after install would sync.
///
/// Push ORDER is the STORAGE-PLAN §4 contract:
///  1. created data first (pages + thumbnails, tens of MB): the library and
///     every page's ink are usable on the web within minutes, before any
///     potentially-huge source transfer starts;
///  2. sources by lastOpened, newest first, until done or the sources budget
///     507s — then STOP the source phase for this pass (quota-full is a
///     steady state: the remaining sources are tablet-only, the newest one
///     retries next reconcile in case budget freed). Never an error loop.
/// Exclusions (when the fetch succeeded) are filtered up front so an excluded
/// doc's bytes never leave the device; None (fetch failed) skips filtering —
/// the server's own 403 backstop still refuses anything truly excluded.
async fn reconcile_all(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    exclusions: Option<&std::collections::HashSet<String>>,
    sweep_etag: &mut Option<String>,
) {
    cloud.transient_upload_failure = false;
    push_templates(state, client, config, cloud).await;
    let docs = syncable_documents(&state.store, cloud, exclusions);
    // phase 1: created data.
    // PUSH FIRST, then the pull sweep: an unpushed local edit must reach the
    // cloud (where applyDevicePut union-merges it) BEFORE any pull, or the
    // pull would overwrite it on disk with the cloud's older state. After the
    // pushes, the sweep re-pulls any page whose cloud revision we don't hold —
    // healing changes the feed cursor skipped (the weft-cal15 class).
    for doc in &docs {
        for page in &doc.pages {
            push_page(state, client, config, cloud, &doc.id, &page.id).await;
            // Push thumbnail AND assets independently: push_page is revision-
            // deduped and returns early once the .rm is in sync, but a thumbnail
            // or an image page's asset may still be missing on the cloud (a
            // transient earlier failure, or the cloud gained the route later).
            // Both self-dedup by mtime, so this retry is cheap once in sync and
            // is the ONLY thing that recovers a dropped asset without a re-edit
            // (#75b).
            push_thumbnail(state, client, config, cloud, &doc.id, &page.id).await;
            push_assets(state, client, config, cloud, &doc.id, &page.id).await;
        }
    }
    // phase 1b: the self-healing pull sweep (see reconcile_pulls). After the
    // pushes so a local unpushed edit is never clobbered by an older cloud
    // state — it has already been union-merged server-side by now.
    reconcile_pulls(state, client, config, cloud, &docs, sweep_etag, true).await;
    reconcile_sources(state, client, config, cloud, &docs).await;
}

fn syncable_documents(
    store: &Store,
    cloud: &CloudState,
    exclusions: Option<&HashSet<String>>,
) -> Vec<crate::store::DocEntry> {
    let mut docs = store.list_documents();
    if let Some(raw) = exclusions.filter(|raw| !raw.is_empty()) {
        let excluded = expand_exclusions(&docs, raw);
        docs.retain(|doc| !excluded.contains(&doc.id));
    }
    docs.retain(|doc| !cloud.sync_window.holds(&doc.id));
    docs
}

fn source_is_missing(resident: Option<&HashSet<String>>, doc: &str) -> bool {
    resident.is_some_and(|resident| !resident.contains(doc))
}

async fn reconcile_sources(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    docs: &[crate::store::DocEntry],
) {
    // Re-push sources the cloud EVICTED (#81 LRU). The server drops the coldest
    // resident sources to fit hotter ones; our push dedup (cloud.files) would
    // otherwise never re-push an evicted-but-now-hot doc (it thinks it's synced).
    // Forget the dedup entry for any pushed source the cloud no longer has, so
    // push_file re-attempts it — the server re-admits it if it's now hot enough
    // (evicting a colder one), or 507s it back to tablet-only if it's still cold.
    // On a fetch error we keep the dedup as-is (a blip must not trigger a mass
    // re-push).
    let resident = fetch_resident_sources(client, config).await;
    if resident.is_some() {
        cloud.files.retain(|doc, _| !source_is_missing(resident.as_ref(), doc));
    }
    // Coldest resident source's recency (min lastOpened among docs the cloud has
    // resident). A candidate HOTTER than this can displace it, so it must be
    // pushed even when the free budget is ~0. None = no residents / unknown ->
    // never force a push (pure free-budget, i.e. the initial-fill regime).
    let coldest_resident_lo: Option<u64> = resident.as_ref().and_then(|res| {
        docs.iter()
            .filter(|d| res.contains(&d.id))
            .map(|d| d.last_opened.unwrap_or(0))
            .min()
    });
    // phase 2: sources, hottest first (lastOpened now includes web opens).
    let order = source_push_order(docs);
    let mut budget = fetch_sources_budget(client, config).await;
    let mut new_sources_full = false;
    for id in order {
        let was_resident = resident.as_ref().is_some_and(|docs| docs.contains(id));
        if new_sources_full && !was_resident {
            continue;
        }
        let lo = docs
            .iter()
            .find(|d| d.id == id)
            .and_then(|d| d.last_opened)
            .unwrap_or(0);
        let hotter_than_coldest = coldest_resident_lo.is_some_and(|c| lo > c);
        // A hot source can displace a colder one. A resident replacement is
        // charged only for its size change. Let the relay admit both cases.
        let outcome = if was_resident || hotter_than_coldest {
            let mut unlimited: Option<u64> = None;
            push_file(state, client, config, cloud, id, &mut unlimited).await
        } else {
            push_file(state, client, config, cloud, id, &mut budget).await
        };
        if outcome == PushFileOutcome::QuotaFull && !was_resident {
            eprintln!("cloud: source budget full — skipping new sources this pass");
            new_sources_full = true;
        }
    }
}

/// Source push order: non-folder docs by lastOpened descending (never-opened
/// last, ties by id for determinism). Pure for unit tests.
fn source_push_order(docs: &[crate::store::DocEntry]) -> Vec<&str> {
    let mut entries: Vec<&crate::store::DocEntry> =
        docs.iter().filter(|d| d.kind != "folder").collect();
    entries.sort_by(|a, b| {
        b.last_opened
            .unwrap_or(0)
            .cmp(&a.last_opened.unwrap_or(0))
            .then_with(|| a.id.cmp(&b.id))
    });
    entries.into_iter().map(|d| d.id.as_str()).collect()
}

/// Pull the page's assets BEFORE its bytes so xochitl never sees a .rm
/// referencing a missing resource.
const MAX_ASSET_BYTES: usize = 20 * 1024 * 1024;

struct AssetVersion {
    mtime: u64,
    sha256: String,
}

fn linked_live_asset(path: &std::path::Path) -> Option<(PathBuf, std::fs::Metadata)> {
    let directory = path.parent()?.canonicalize().ok()?;
    let target = path.canonicalize().ok()?;
    if !target.starts_with(directory) {
        return None;
    }
    let metadata = std::fs::symlink_metadata(&target).ok()?;
    metadata.is_file().then_some((target, metadata))
}

fn initial_link_target(path: &Path) -> Option<PathBuf> {
    let parent = path.parent()?;
    let directory = parent.canonicalize().ok()?;
    let link = std::fs::read_link(path).ok()?;
    let relative = if link.is_absolute() {
        link.strip_prefix(parent).or_else(|_| link.strip_prefix(&directory)).ok()?
    } else {
        &link
    };
    if relative.components().any(|part| matches!(part, std::path::Component::ParentDir)) {
        return None;
    }
    let (target, _) = linked_live_asset(path)?;
    // A chained link would need its own directory proof in addition to the
    // target's. Initial installs only reuse a single link inside this page.
    (target == directory.join(relative)).then_some(target)
}

fn asset_response_digest(response: &reqwest::Response) -> Option<&str> {
    response.headers().get("etag")?.to_str().ok()?
        .strip_prefix('"')?.strip_suffix('"').filter(|digest| recovery::is_digest(digest))
}

fn read_live_asset(path: &std::path::Path) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(MAX_ASSET_BYTES as u64 + 1).read_to_end(&mut bytes))
        .ok()?;
    (bytes.len() <= MAX_ASSET_BYTES).then_some(bytes)
}

enum AssetRefresh<'a> {
    MissingOnly,
    VerifiedMissing { remote: &'a str },
    Initial { remote: &'a str },
    VerifyExisting { remote: Option<&'a str>, reload: bool },
}

#[derive(Clone, Copy)]
enum AssetPageProof<'a> {
    Initial { revision: &'a str, sha256: &'a str },
    Fetched { revision: &'a str, sha256: &'a str },
    #[cfg(target_os = "linux")]
    Stock { revision: &'a str, sha256: &'a str },
}

#[derive(Default)]
struct StagedAssets {
    assets: Vec<AssetDigest>,
    head: Option<AssetHead>,
}

impl<'a> AssetPageProof<'a> {
    fn basis(self) -> (&'a str, &'a str) {
        match self {
            Self::Initial { revision, sha256 } | Self::Fetched { revision, sha256 } => (revision, sha256),
            #[cfg(target_os = "linux")]
            Self::Stock { revision, sha256 } => (revision, sha256),
        }
    }

    fn stock(self) -> bool {
        match self {
            #[cfg(target_os = "linux")]
            Self::Stock { .. } => true,
            _ => false,
        }
    }
}

#[derive(Deserialize)]
struct AssetCatalogue {
    files: Vec<String>,
    #[serde(default)]
    digests: HashMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProvenAssetCatalogue {
    #[serde(flatten)]
    catalogue: AssetCatalogue,
    native_basis: NativeBasis,
    asset_lineage: Option<AssetLineageReply>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssetLineageReply {
    #[serde(flatten)]
    basis: AssetLineageBasis,
    current: Option<AssetHead>,
    legacy_matches: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InitialAssetManifest {
    revision: String,
    native_sha256: String,
    asset_lineage: Option<AssetLineageReply>,
    #[serde(flatten)]
    entries: InitialAssets,
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
enum InitialAssets {
    Verified {
        assets: Vec<AssetDigest>,
        #[serde(rename = "missingAssets")]
        missing: Vec<String>,
    },
    Unsupported(AssetCatalogue),
}

fn certify_manifest_asset(store: &Store, doc: &str, page: &str, path: &Path, remote: &str) -> bool {
    let Ok(metadata) = std::fs::symlink_metadata(path) else { return false };
    let target = if metadata.is_symlink() {
        let Some(target) = initial_link_target(path) else { return false };
        target
    } else if metadata.is_file() {
        path.to_path_buf()
    } else {
        return false;
    };
    read_live_asset(&target).is_some_and(|bytes| crate::store::sha256_hex(&bytes) == remote)
        && store.certify_initial_asset(doc, page, &target).is_ok()
}

fn recovery_dir(cloud: &CloudState, doc: &str, page: &str) -> Option<PathBuf> {
    recovery::page_dir(cloud.recovery_root.as_deref()?, doc, page)
}

fn recovered_native_sha(cloud: &CloudState, doc: &str, page: &str, revision: &str) -> Option<String> {
    let dir = recovery_dir(cloud, doc, page)?;
    let saved = recovery::load(&dir)?;
    (saved.head.revision == revision && recovery::verify_files(&dir, &saved))
        .then_some(saved.head.native_sha256)
}

fn live_native_sha(cloud: &CloudState, store: &Store, doc: &str, page: &str, key: &str, revision: &str) -> Option<String> {
    if let Some(sha) = cloud.accepted_native_sha(key, revision) {
        return Some(sha.to_owned());
    }
    if !valid_ops_revision(revision) {
        return None;
    }
    recovered_native_sha(cloud, doc, page, revision).or_else(|| {
        let previous = cloud.pushed.get(key).filter(|sha| recovery::is_digest(sha))?;
        let (_, on_disk) = store.read_page(doc, page)?;
        // A legacy state file's dedup hash is only an upgrade candidate.
        // The live catalogue must independently confirm the revision/digest.
        (on_disk == *previous).then_some(on_disk)
    })
}

/// Live sync installs missing assets and replaces previously confirmed bytes.
/// Recovery verifies the manifest and writes to its sidecar.
async fn pull_asset(
    store: &Store,
    client: &reqwest::Client,
    config: &CloudConfig,
    doc: &str,
    page: &str,
    name: &str,
    expected: Option<&str>,
    refresh: AssetRefresh<'_>,
    asset_head: Option<&AssetHead>,
    observed_native: Option<(&str, &str)>,
    sidecar: Option<(&std::path::Path, &mut Vec<String>)>,
    cloud: &mut CloudState,
    deadline: Option<tokio::time::Instant>,
) -> Option<(bool, Option<AssetVersion>)> {
    if !crate::store::valid_asset_filename(name) {
        return None;
    }
    let local = store.xochitl_dir.join(doc).join(page).join(name);
    let key = format!("{doc}/{page}/{name}");
    if expected.is_none() && cloud.asset_install_intents.as_ref()
        .is_some_and(|intents| intents.pending_upload(&key).is_some())
    {
        match resolve_asset_upload_attempt(store, client, config, cloud, doc, page, name, &key, observed_native).await {
            None => return None,
            Some(true) => {
                if !cloud.asset_install_intents.as_ref().is_some_and(|intents| intents.pending_upload(&key).is_some()) {
                    cloud.asset_upload_wakes.insert(format!("{doc}/{page}"));
                }
                if !local.is_file() {
                    return None; // refetch before filling a missing file
                }
                // Preserve local bytes while the ordinary upload retry runs.
                return Some((false, None));
            }
            Some(false) => {}
        }
    }
    if expected.is_none() && asset_head.is_some() && !reserve_asset_receipt(cloud, &key) {
        return None;
    }
    let mut sidecar = sidecar;
    let mut replace_if = None;
    let confirmed = cloud.asset_digests.get(&key).map(String::as_str);
    let remote_digest = match refresh {
        AssetRefresh::VerifyExisting { remote, .. } => remote,
        AssetRefresh::Initial { remote } | AssetRefresh::VerifiedMissing { remote } => Some(remote),
        AssetRefresh::MissingOnly => None,
    };
    let initial = matches!(refresh, AssetRefresh::Initial { .. });
    let reload = matches!(refresh, AssetRefresh::VerifyExisting { reload: true, .. });
    let durable = initial || reload || asset_head.is_some();
    if let Some(hash) = expected {
        let (dir, staged) = sidecar.as_mut()?;
        if recovery::has_asset(dir, hash) {
            return Some((false, None));
        }
        // Live bytes are mutable. Reuse them as a source, never as the only
        // retained copy. Commit the exact verified bytes, not a hard link.
        if let Some(bytes) = read_live_asset(&local).filter(|bytes| crate::store::sha256_hex(bytes) == hash) {
            staged.push(hash.to_owned());
            recovery::save_asset(dir, hash, &bytes, cloud.recovery_budget.as_mut()).ok()?;
            return Some((false, None));
        }
    } else {
        // Links to existing resources within the page remain readable, but
        // replacement is restricted to regular files at the exact path.
        match std::fs::symlink_metadata(&local) {
            Ok(meta) if meta.is_symlink() && initial => {
                return certify_manifest_asset(store, doc, page, &local, remote_digest?).then_some((false, None));
            }
            Ok(meta) if meta.is_symlink() && linked_live_asset(&local).is_some() => return Some((false, None)),
            Ok(meta) if meta.is_file() => {
                if matches!(refresh, AssetRefresh::VerifiedMissing { .. }) {
                    return Some((false, None)); // native pull only fills missing files
                }
                let Some(remote) = remote_digest else {
                    return Some((false, None));
                };
                if !initial && confirmed == Some(remote) {
                    return Some((false, None)); // no remote change to this filename
                }
                let mtime = meta.modified().ok().and_then(mtime_value_ms);
                let bytes = read_live_asset(&local)?;
                let sha256 = crate::store::sha256_hex(&bytes);
                if remote == sha256 {
                    if initial {
                        store.certify_initial_asset(doc, page, &local).ok()?;
                    }
                    return Some((false, mtime.map(|mtime| AssetVersion { mtime, sha256 })));
                }
                let proved = confirmed == Some(sha256.as_str()) || durable
                    && cloud.asset_install_intents.as_ref().is_some_and(|intents| intents.proves(&key, &sha256, confirmed));
                if !proved {
                    if confirmed.is_none() && !initial {
                        // Older state files only know the timestamp.
                        return Some((false, None));
                    }
                    return None; // keep the catalogue pending while a local edit still needs to upload
                }
                if initial || (reload && cloud.asset_install_intents.as_ref()
                    .is_some_and(|intents| intents.is_pending(&key)))
                {
                    // Before replacing the durable proof, make this exact
                    // predecessor durable. Earlier generations must no longer
                    // be able to reappear after a crash.
                    store.certify_initial_asset(doc, page, &local).ok()?;
                }
                replace_if = Some(sha256);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            _ => return None,
        }
    }
    let url = format!(
        "{}/api/documents/{doc}/pages/{page}/assets/{name}",
        config.url
    );
    let mut request = client.get(url).header("x-device-token", &config.token);
    if let Some(deadline) = deadline {
        request = request.timeout(deadline.checked_duration_since(tokio::time::Instant::now())?);
    }
    let response = request.send().await.ok()?;
    if expected.is_none()
        && remote_digest.is_none()
        && response.status() == reqwest::StatusCode::NOT_FOUND
    {
        // An ordinary pull has no digest contract, and a listed asset can
        // disappear before we fetch it. Keep legacy pages readable.
        return Some((false, None));
    }
    let advertised = asset_response_digest(&response).map(String::from);
    if response.status() != reqwest::StatusCode::OK
        || response.content_length().is_some_and(|n| n > MAX_ASSET_BYTES as u64)
    {
        return None;
    }
    let mut body = response;
    let mut bytes = Vec::new();
    while let Some(chunk) = body.chunk().await.ok()? {
        if bytes.len().saturating_add(chunk.len()) > MAX_ASSET_BYTES {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    let digest = crate::store::sha256_hex(&bytes);
    if expected.is_some_and(|hash| hash != digest)
        || remote_digest.is_some_and(|hash| hash != digest)
        || advertised.as_deref().is_some_and(|hash| hash != digest)
    {
        return None;
    }
    if let Some(hash) = expected {
        let (dir, staged) = sidecar?;
        staged.push(hash.to_owned());
        recovery::save_asset(dir, hash, &bytes, cloud.recovery_budget.as_mut()).ok()?;
        // Never acknowledge a sidecar fetch as a local device asset upload.
        return Some((false, None));
    }
    let mtime = store.write_asset_if(doc, page, name, &bytes, durable, || {
        if durable {
            let Some(intents) = cloud.asset_install_intents.as_mut() else { return false };
            let recorded = intents.record_asset(&key, confirmed, replace_if.as_deref(), &digest, reload, asset_head);
            if let Err(error) = recorded {
                eprintln!("cloud: could not record incoming asset {key} ({error})");
                return false;
            }
        }
        // Check after the intent fsync, immediately before the image rename.
        match replace_if.as_deref() {
            Some(before) => std::fs::symlink_metadata(&local).is_ok_and(|metadata| metadata.is_file())
                && read_live_asset(&local).is_some_and(|current| crate::store::sha256_hex(&current) == before),
            None => matches!(std::fs::symlink_metadata(&local), Err(error) if error.kind() == std::io::ErrorKind::NotFound),
        }
    }).ok()?;
    if durable {
        cloud.asset_digests.insert(key.clone(), digest.clone());
    }
    if durable && !reload {
        if let Some(intents) = cloud.asset_install_intents.as_mut() {
            intents.settle(&key);
        }
    }
    Some((true, mtime.map(|mtime| AssetVersion { mtime, sha256: digest })))
}

async fn pull_assets(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    doc: &str,
    page: &str,
    manifest: Option<&[AssetDigest]>,
    mut sidecar: Option<(&std::path::Path, &mut Vec<String>)>,
    changed: &mut Vec<String>,
    deadline: Option<tokio::time::Instant>,
    refresh_confirmed: bool,
    page_proof: Option<AssetPageProof<'_>>,
) -> Option<StagedAssets> {
    let listed;
    let mut initial = false;
    let mut verified_catalogue = false;
    let mut catalog_digests = HashMap::new();
    let stage_stock = page_proof.is_some_and(AssetPageProof::stock);
    let page_key = format!("{doc}/{page}");
    if stock_observation_pending(cloud, &page_key) {
        return None;
    }
    let mut asset_head = None;
    let entries = match manifest {
        Some(assets) => assets,
        None => {
            let live_basis = match page_proof {
                Some(AssetPageProof::Fetched { revision, sha256 }) => {
                    Some((format!("{doc}/{page}"), revision.to_owned(), Some(sha256.to_owned())))
                }
                _ if refresh_confirmed => {
                    let key = format!("{doc}/{page}");
                    cloud.revisions.get(&key).filter(|rev| !rev.is_empty()).cloned().map(|revision| {
                        let sha = live_native_sha(cloud, &state.store, doc, page, &key, &revision);
                        (key, revision, sha)
                    })
                }
                _ => None,
            };
            let mut request = client
                .get(format!(
                    "{}/api/documents/{doc}/pages/{page}/assets",
                    config.url
                ))
                .header("x-device-token", &config.token);
            if let Some(proof) = page_proof.filter(|proof| {
                matches!(proof, AssetPageProof::Initial { .. }) || proof.stock()
            }) {
                request = request.query(&[("for-rm-revision", proof.basis().0)]);
            }
            if let Some((_, revision, sha)) = &live_basis {
                request = request.query(&[("live-rm-proof", "1")]).header("x-base-revision", revision);
                if let Some(sha) = sha {
                    request = request.header("x-weft-native-base-sha256", sha);
                }
            }
            let basis = (page_proof.is_some() || live_basis.is_some())
                .then(|| asset_lineage_basis(cloud, &page_key));
            if let Some(basis) = &basis {
                request = basis.request(request);
            }
            let response = request.send().await.ok()?;
            let require_lineage = basis.is_some() && response.headers().get(ASSET_LINEAGE).is_some_and(|value| value == "1");
            if basis.is_some() && cloud.asset_lineage && !require_lineage {
                return None;
            }
            cloud.asset_lineage |= require_lineage;
            let mut lineage = None;
            let live_proven = if let Some((key, _, _)) = &live_basis {
                match cloud.response_uses_native_proof(&response) {
                    Some(false) => false,
                    Some(true) if response.status() == reqwest::StatusCode::OK => true,
                    _ => {
                        cloud.pages_needing_revision_check.insert(key.clone());
                        return None;
                    }
                }
            } else { false };
            let protocol = response.headers().get("x-weft-initial-assets");
            if stage_stock && protocol.is_none() {
                return None;
            }
            if response.status().as_u16() == 404 && protocol.is_none() && !live_proven {
                // Very old relay with no assets route.
                return Some(StagedAssets::default());
            }
            let catalog = if let Some(protocol) = protocol {
                let proof = page_proof?;
                if protocol != "1" || matches!(proof, AssetPageProof::Fetched { .. }) {
                    return None;
                }
                let (revision, sha256) = proof.basis();
                let proof = bounded_json::<InitialAssetManifest>(response.error_for_status().ok()?, RECOVERY_RESPONSE_LIMIT).await?;
                if proof.revision != revision || proof.native_sha256 != sha256 {
                    return None;
                }
                lineage = proof.asset_lineage;
                proof.entries
            } else if live_proven {
                let (key, revision, sha) = live_basis?;
                let proof = bounded_json::<ProvenAssetCatalogue>(response, RECOVERY_RESPONSE_LIMIT).await?;
                if proof.native_basis.revision != revision || sha.as_ref() != Some(&proof.native_basis.sha256) {
                    cloud.pages_needing_revision_check.insert(key);
                    return None;
                }
                if proof.catalogue.files.iter().filter(|name| crate::store::valid_asset_filename(name)).any(|name| {
                    !proof.catalogue.digests.get(name).is_some_and(|sha| recovery::is_digest(sha))
                }) {
                    return None;
                }
                if refresh_confirmed {
                    cloud.remember_native(&key, revision, sha);
                }
                verified_catalogue = true;
                lineage = proof.asset_lineage;
                InitialAssets::Unsupported(proof.catalogue)
            } else {
                InitialAssets::Unsupported(response.error_for_status().ok()?.json::<AssetCatalogue>().await.ok()?)
            };
            if require_lineage {
                let lineage = lineage?;
                let requested = basis?;
                if lineage.basis != requested || !valid_asset_head(lineage.current.as_ref(), cloud.asset_heads.get(&page_key)) {
                    return None;
                }
                if requested.predecessor.is_none() && !lineage.legacy_matches {
                    // During upgrade, an older ledger cannot adopt a head
                    // that contradicts any exact bytes the tablet confirmed.
                    let prefix = format!("{page_key}/");
                    if cloud.asset_digests.iter().any(|(key, sha)| {
                        let Some(name) = key.strip_prefix(&prefix) else { return false };
                        match &catalog {
                            InitialAssets::Verified { assets, .. } => !assets.iter().any(|asset| asset.name == name && asset.sha256 == *sha),
                            InitialAssets::Unsupported(catalogue) => catalogue.digests.get(name) != Some(sha),
                        }
                    }) {
                        return None;
                    }
                }
                asset_head = lineage.current;
                if let Some(head) = asset_head.as_ref().filter(|_| !stage_stock) {
                    cloud.asset_heads.insert(page_key.clone(), head.clone());
                }
            }
            listed = match catalog {
                InitialAssets::Verified { assets, missing } => {
                    let mut seen = HashSet::with_capacity(assets.len());
                    if !missing.is_empty() || !assets.iter().all(|asset| {
                        crate::store::valid_asset_filename(&asset.name)
                            && recovery::is_digest(&asset.sha256)
                            && seen.insert(&asset.name)
                    }) {
                        return None;
                    }
                    initial = !stage_stock;
                    assets
                }
                InitialAssets::Unsupported(_) if stage_stock => return None,
                InitialAssets::Unsupported(catalog) => {
                    catalog_digests = catalog.digests;
                    catalog.files.into_iter()
                        .filter(|name| crate::store::valid_asset_filename(name))
                        .map(|name| AssetDigest { name, sha256: String::new() })
                        .collect()
                }
            };
            &listed
        }
    };
    let mut complete = true;
    for asset in entries {
        if deadline.is_some_and(|deadline| tokio::time::Instant::now() >= deadline) {
            return None;
        }
        let digest = (!asset.sha256.is_empty()).then_some(asset.sha256.as_str());
        let key = format!("{doc}/{page}/{}", asset.name);
        let remote = catalog_digests.get(&asset.name).map(String::as_str).filter(|digest| recovery::is_digest(digest));
        let refresh = if initial {
            AssetRefresh::Initial { remote: digest? }
        } else if refresh_confirmed {
            AssetRefresh::VerifyExisting { remote, reload: state.dbus.is_some() }
        } else if verified_catalogue {
            AssetRefresh::VerifiedMissing { remote: remote? }
        } else {
            AssetRefresh::MissingOnly
        };
        let Some((replaced, stamp)) = pull_asset(
            &state.store,
            client,
            config,
            doc,
            page,
            &asset.name,
            if initial { None } else { digest },
            refresh,
            asset_head.as_ref(),
            page_proof.map(AssetPageProof::basis),
            sidecar.as_mut().map(|(dir, staged)| (*dir, &mut **staged)),
            cloud,
            deadline,
        )
        .await
        else {
            complete = false;
            continue;
        };
        if let Some(stamp) = stamp {
            // Do not echo newly installed ordinary sync assets upstream.
            cloud.assets.insert(key.clone(), stamp.mtime);
            cloud.asset_file_stamps.remove(&key);
            cloud.asset_digests.insert(key.clone(), stamp.sha256);
            if initial {
                if let Some(intents) = cloud.asset_install_intents.as_mut() {
                    intents.settle(&key);
                }
            }
        }
        if replaced {
            changed.push(format!("{doc}/{page}/{}", asset.name));
        }
    }
    if initial && complete {
        // A local writer could replace an earlier asset while a later one is
        // downloading, including with identical bytes at a new inode or link.
        // Verify and flush the current installed set before publishing the page.
        let dir = state.store.xochitl_dir.join(doc).join(page);
        complete = entries.iter().all(|asset| {
            certify_manifest_asset(&state.store, doc, page, &dir.join(&asset.name), &asset.sha256)
        });
    }
    complete.then(|| if stage_stock {
        StagedAssets { assets: entries.to_vec(), head: asset_head }
    } else {
        StagedAssets::default()
    })
}

/// Recheck missing live files even when the native page bytes didn't change.
async fn reconcile_live_assets(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    doc: &str,
    page: &str,
) -> bool {
    if !crate::store::safe_id(doc) || !crate::store::safe_id(page)
        || !state.store.page_path(doc, page).is_file()
    {
        return false;
    }
    #[cfg(target_os = "linux")]
    if cloud.stock_recovery_dir.is_some() {
        return pull_page_inner(state, client, config, cloud, doc, page, PullMode::Catalogue).await;
    }
    let mut changed = Vec::new();
    let complete = pull_assets(state, client, config, cloud, doc, page, None, None, &mut changed, None, true, None)
        .await
        .is_some();
    dispatch_asset_reloads(state, cloud.asset_install_intents.as_mut(), doc, page, changed).await
        && complete
}

async fn dispatch_asset_reloads(
    state: &AppState,
    intents: Option<&mut asset_install::Intents>,
    doc: &str,
    page: &str,
    mut changed: Vec<String>,
) -> bool {
    let Some(bus) = &state.dbus else { return true };
    let complete = intents.as_deref().is_none_or(|intents| {
        intents.append_reloads(&state.store, doc, page, &mut changed)
    });
    if !changed.is_empty() {
        if !crate::dbus::trigger_reload(bus, doc, &changed).await {
            return false;
        }
        if let Some(intents) = intents {
            for path in &changed {
                intents.settle(path);
            }
        }
    }
    complete
}

/// Repaint installs that are already on disk, even when the relay is offline.
async fn retry_asset_reloads(state: &AppState, cloud: &mut CloudState) -> bool {
    if state.dbus.is_none() {
        return false;
    }
    let Some(intents) = cloud.asset_install_intents.as_mut() else { return false };
    intents.prune_reloads(&state.store, &mut cloud.asset_digests);
    for key in intents.reload_pages() {
        let Some((doc, page)) = key.split_once('/') else { continue };
        if state.store.page_path(doc, page).is_file() {
            dispatch_asset_reloads(state, Some(intents), doc, page, Vec::new()).await;
        }
    }
    intents.needs_retirement()
}

/// Refresh bytes that survived an interrupted install without acknowledging
/// any relay revision. The regular pull still reconciles page and asset state.
async fn retry_installed_page_refreshes(state: &AppState, cloud: &mut CloudState) {
    let Some(bus) = &state.dbus else { return };
    let Some(intents) = cloud.page_install_intents.as_mut() else { return };
    for (key, previous, installed) in intents.installed_page_refreshes() {
        let Some((doc, page)) = key.split_once('/') else { continue };
        match state.store.certify_page_for_refresh(doc, page, previous.as_deref(), &installed).await {
            Ok(()) => {
                if crate::dbus::trigger_reload(bus, doc, &[format!("{key}.rm")]).await {
                    intents.mark_local_page_refresh_checked(&key);
                }
            }
            Err(WriteError::StaleRevision { .. }) => {
                // An uncommitted predecessor or a new local edit may be on disk.
                intents.mark_local_page_refresh_checked(&key);
            }
            Err(WriteError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {
                intents.mark_local_page_refresh_checked(&key);
            }
            Err(WriteError::Io(error)) => {
                eprintln!("cloud: installed page refresh for {key} is pending ({error})");
            }
        }
    }
}

/// Does the on-disk page hold content the cloud has never seen? True when
/// the local sha differs from the last content we recorded as pushed/pulled.
/// A pull that overwrites such a file DESTROYS the tablet edit (live
/// incident: an edit flushed while the cloud was unreachable, then the
/// recovered link's pull ran before the retry push and clobbered it). Pure
/// for unit tests.
fn has_unpushed_local(local_rev: &str, last_pushed: Option<&str>) -> bool {
    !local_rev.is_empty() && last_pushed != Some(local_rev)
}

#[cfg(target_os = "linux")]
async fn project_stock_page(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    doc: &str,
    page: &str,
    predecessor: &str,
    native: Vec<u8>,
    proof: AssetPageProof<'_>,
    retain_conflict: bool,
) -> bool {
    use stock_recovery::install::{Asset, Page};
    let key = format!("{doc}/{page}");
    let projected = async {
        let root = stock_install_root(cloud)?;
        let scope = cloud.stock_observations.as_ref()?.scope().to_owned();
        let state_path = cloud.page_install_intents.as_ref()?.state_path().to_path_buf();
        let staging = Page::stage(&root).ok()?;
        let budget = recovery::Budget::open(&staging).ok()?;
        let previous_budget = cloud.recovery_budget.replace(budget);
        let assets = pull_assets(
            state, client, config, cloud, doc, page, None,
            Some((&staging, &mut Vec::new())), &mut Vec::new(), None, false, Some(proof),
        ).await;
        cloud.recovery_budget = previous_budget;
        let StagedAssets { assets, head } = assets?;
        let asset_dir = state.store.xochitl_dir.join(doc).join(page);
        let assets = assets.into_iter().map(|target| {
            Some(Asset { predecessor: Asset::current(&asset_dir.join(&target.name)).ok()?, target })
        }).collect::<Option<Vec<_>>>()?;
        let reuses_name = assets.iter().any(|asset| {
            asset.predecessor.as_ref().is_some_and(|previous| previous != &asset.target.sha256)
        });
        // Do not expose the pending directory until the displaced generation
        // and the complete verified incoming generation are both durable.
        if retain_conflict || reuses_name {
            let stamp = stock_page_stamp(&state.store, doc, page, false)?;
            if !archive_stock_page(state, cloud, doc, page, &stamp) {
                return None;
            }
        }
        let (revision, sha256) = proof.basis();
        let result = Page {
            scope,
            doc: doc.to_owned(),
            page: page.to_owned(),
            predecessor: predecessor.to_owned(),
            revision: revision.to_owned(),
            sha256: sha256.to_owned(),
            assets,
            asset_head: head,
        }.publish(&root, &native);
        // A failed directory fsync may still leave a published marker. It
        // must hold the worker even though this attempt returns failure.
        refresh_stock_hold(cloud);
        result.ok()?;
        Some(finish_stock_install(state, cloud, &state_path).await)
    }.await;
    if projected != Some(true) {
        cloud.pages_needing_revision_check.insert(key);
        cloud.live_assets_pending = true;
        return false;
    }
    true
}

/// Pull one page from the cloud onto the tablet. Returns `true` if the
/// revision is applied or already acknowledged. Returns `false` if it
/// still needs reconciliation, including when a local edit interrupts the
/// write. The caller must keep the change pending in that case.
async fn pull_page(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    doc: &str,
    page: &str,
) -> bool {
    pull_page_inner(state, client, config, cloud, doc, page, PullMode::Reconcile).await
}

const RECOVERY_TIMEOUT: Duration = Duration::from_secs(5);
const RECOVERY_RESPONSE_LIMIT: usize = 16 * 1024 * 1024;

async fn bounded_json<T: serde::de::DeserializeOwned>(
    response: reqwest::Response,
    limit: usize,
) -> Option<T> {
    serde_json::from_slice(&bounded_bytes(response, limit).await?).ok()
}

async fn bounded_bytes(mut response: reqwest::Response, limit: usize) -> Option<Vec<u8>> {
    if response
        .content_length()
        .is_some_and(|len| len > limit as u64)
    {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > limit.saturating_sub(bytes.len()) {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    Some(bytes)
}

#[derive(Clone, Copy)]
enum PullMode {
    Reconcile,
    AfterUpload,
    Catalogue,
    Recovery(tokio::time::Instant),
}

async fn pull_page_inner(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    doc: &str,
    page: &str,
    mode: PullMode,
) -> bool {
    #[cfg(target_os = "linux")]
    if cloud.observation_replay.is_some() {
        return false;
    }
    let deadline = if let PullMode::Recovery(deadline) = mode {
        Some(deadline)
    } else {
        None
    };
    let capture = deadline.is_some();
    if !crate::store::safe_id(doc) || !crate::store::safe_id(page) {
        return false;
    }
    let key = format!("{doc}/{page}");
    if stock_observation_pending(cloud, &key) || stock_install_pending(cloud) {
        return false;
    }
    #[cfg(target_os = "linux")]
    if let Some(root) = cloud.editor_archive.as_ref().filter(|_| !cloud.partial_inventory) {
        match stock_recovery::editor_outbox::Submission::load(root, doc, page) {
            Ok(Some(_)) => {
                if matches!(mode, PullMode::Reconcile) {
                    Box::pin(push_page(state, client, config, cloud, doc, page)).await;
                }
                return false; // Re-read the relay head on the next pull.
            }
            Err(_) => return false,
            Ok(None) => {}
        }
    }
    let dir = capture.then(|| recovery_dir(cloud, doc, page)).flatten();
    // The pre-existing state directory contains recovery-v1/relay.
    let durable_parent = cloud
        .recovery_root
        .as_deref()
        .and_then(|root| Some(root.parent()?.parent()?.to_path_buf()));
    let saved = dir.as_deref().and_then(recovery::load);
    let (local_bytes, local_rev) = state.store.read_page(doc, page).unwrap_or_default();
    if saved.is_some() && cloud.recovery_reclaim_checked.insert(key.clone()) {
        if let (Some(dir), Some(boundary), Some(budget)) = (
            dir.as_deref(),
            durable_parent.as_deref(),
            cloud.recovery_budget.as_mut(),
        ) {
            if let Err(error) = recovery::reclaim_interrupted_page(dir, boundary, budget) {
                eprintln!("cloud: recovery reclaim for {doc}/{page} failed: {error}");
            }
        }
    }
    let verified = saved.as_ref().filter(|saved| {
        saved.head.native_sha256 == local_rev
            && dir
                .as_deref()
                .is_some_and(|dir| recovery::verify_files(dir, saved))
    });
    let url = format!("{}/api/documents/{doc}/pages/{page}/rm", config.url);
    let mut request = client.get(&url).header("x-device-token", &config.token);
    let mut check_native_basis = false;
    if let Some(deadline) = deadline {
        let Some(timeout) = deadline.checked_duration_since(tokio::time::Instant::now()) else {
            return false;
        };
        request = request.header("x-weft-recovery", "1").timeout(timeout);
        if !local_rev.is_empty() {
            request = request.header("x-weft-native-sha256", &local_rev);
        }
        if let Some(saved) = verified {
            request = request.header("if-none-match", &saved.etag);
        }
    } else {
        request = request.header(NATIVE_HISTORY, "1");
        if let Some(revision) = cloud.revisions.get(&key).filter(|rev| {
            valid_ops_revision(rev) || recovery::is_digest(rev)
        }) {
            let accepted = cloud.accepted_native_sha(&key, revision);
            let archived = accepted.is_none().then(|| recovered_native_sha(cloud, doc, page, revision)).flatten();
            // An upgraded state can offer its unchanged local bytes as a
            // candidate. The relay still verifies the exact historical hash.
            let candidate = cloud.pushed.get(&key).filter(|sha| **sha == local_rev && recovery::is_digest(sha));
            if let Some(sha) = accepted.or(archived.as_deref()).or(candidate.map(String::as_str)) {
                request = request.header("x-base-revision", revision)
                    .header("x-weft-native-base-sha256", sha);
                check_native_basis = true;
            }
        }
    }
    // Until a required native read returns a complete response, a later
    // inventory carrying the remembered head cannot clear its asset hold.
    let prior_assets_pending = cloud.live_assets_pending;
    let new_check = !capture && cloud.pages_needing_revision_check.insert(key.clone());
    if !capture {
        cloud.live_assets_pending = true;
    }
    let Ok(r) = request.send().await else {
        return false;
    };
    if !capture {
        let historical = r.headers().get(NATIVE_HISTORY).is_some_and(|value| value == "1");
        if cloud.native_history && !historical {
            return false;
        }
        cloud.native_history |= historical;
        if check_native_basis && historical &&
            !r.headers().get(NATIVE_BASE_VERIFIED).is_some_and(|value| value == "1")
        {
            if new_check {
                eprintln!("cloud: relay cannot confirm the accepted basis for {doc}/{page}; keeping the tablet page");
            }
            return false;
        }
    }
    if r.status().as_u16() == 304 {
        let (Some(saved), Some(dir), Some(boundary)) =
            (verified, dir.as_deref(), durable_parent.as_deref())
        else {
            return false;
        };
        if cloud.revisions.get(&key) != Some(&saved.head.revision)
            || state
                .store
                .read_page(doc, page)
                .as_ref()
                .map(|(_, rev)| rev)
                != Some(&local_rev)
            || !recovery::verify_files(dir, saved)
        {
            return false;
        }
        let marker = (saved.head.revision.clone(), saved.asset_revision.clone());
        if let Err(error) = recovery::certify_checkpoint(dir, boundary) {
            eprintln!("cloud: recovery durability check for {doc}/{page} failed: {error}");
            return false;
        }
        cloud
            .pulled_asset_revisions
            .insert(key.clone(), saved.asset_revision.clone());
        cloud.protected.insert(key, marker);
        return true;
    }
    if r.status().as_u16() != 200 {
        return false;
    }
    let has_recovery = r
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(';').next() == Some("application/json"));
    if capture != has_recovery {
        return false;
    }
    let (cloud_rev, fetched_rev, bytes, checkpoint, missing_assets) = if has_recovery {
        let Some(etag) = r
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .map(String::from)
        else {
            return false;
        };
        let Some(payload) = bounded_json::<recovery::Response>(r, RECOVERY_RESPONSE_LIMIT).await
        else {
            return false;
        };
        if !payload.head.valid() {
            return false;
        }
        let bytes = match payload.native_base64 {
            Some(base64) => match base64::engine::general_purpose::STANDARD.decode(base64) {
                Ok(bytes) => bytes,
                Err(_) => return false,
            },
            None if !local_rev.is_empty() && payload.head.native_sha256 == local_rev => local_bytes,
            None => return false,
        };
        if crate::store::sha256_hex(&bytes) != payload.head.native_sha256 {
            return false;
        }
        (
            payload.head.revision.clone(),
            payload.head.native_sha256.clone(),
            bytes,
            Some(Checkpoint {
                version: 1,
                etag,
                asset_revision: payload.asset_revision,
                head: payload.head,
            }),
            !payload.missing_assets.is_empty(),
        )
    } else {
        // Ordinary native protocol, with separate image GETs.
        let Some(proven) = cloud.response_uses_native_proof(&r) else {
            return false;
        };
        let revision = r
            .headers()
            .get("x-rm-revision")
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.is_empty());
        let Some(revision) = revision.filter(|head| {
            (!proven || valid_ops_revision(head) || recovery::is_digest(head))
                && !regressed_revision(cloud.revisions.get(&key).map(String::as_str), head)
        }) else {
            if new_check {
                eprintln!("cloud: no current revision for {doc}/{page}; keeping the tablet page");
            }
            return false;
        };
        let revision = revision.to_string();
        let Ok(bytes) = r.bytes().await else {
            return false;
        };
        let fetched = crate::store::sha256_hex(&bytes);
        let same_marker = cloud.revisions.get(&key) == Some(&revision);
        let accepted = cloud.accepted_native_sha(&key, &revision);
        let archived = (same_marker && accepted.is_none() && valid_ops_revision(&revision))
            .then(|| recovered_native_sha(cloud, doc, page, &revision)).flatten();
        let candidate = (proven && same_marker && !local_rev.is_empty())
            .then(|| cloud.pushed.get(&key).map(String::as_str).filter(|sha| recovery::is_digest(sha)))
            .flatten();
        if accepted.or(archived.as_deref()).or(candidate).is_some_and(|sha| sha != fetched) {
            if new_check {
                eprintln!("cloud: changed bytes at the same revision for {doc}/{page}; keeping the tablet page");
            }
            return false;
        }
        cloud.pages_needing_revision_check.remove(&key);
        cloud.live_assets_pending = prior_assets_pending;
        (revision, fetched, bytes.to_vec(), None, false)
    };
    let native_changed = fetched_rev != local_rev;
    if let (Some(checkpoint), Some(dir), Some(boundary)) =
        (checkpoint, dir.as_deref(), durable_parent.as_deref())
    {
        // Recovery only protects an accepted native revision. Never write the
        // live page, advance the regular cursor, or acknowledge local assets.
        if native_changed || cloud.revisions.get(&key) != Some(&cloud_rev) || missing_assets {
            return false;
        }
        let mut staged = Vec::new();
        let complete = pull_assets(
            state,
            client,
            config,
            cloud,
            doc,
            page,
            Some(&checkpoint.head.assets),
            Some((dir, &mut staged)),
            &mut Vec::new(),
            deadline,
            false,
            None,
        )
        .await
        .is_some();
        let still_current = state
            .store
            .read_page(doc, page)
            .is_some_and(|(_, rev)| rev == fetched_rev);
        if complete && still_current {
            let marker = (
                checkpoint.head.revision.clone(),
                checkpoint.asset_revision.clone(),
            );
            match recovery::commit(
                dir,
                boundary,
                checkpoint,
                &bytes,
                cloud.recovery_budget.as_mut(),
            ) {
                Ok(()) => {
                    cloud
                        .pulled_asset_revisions
                        .insert(key.clone(), marker.1.clone());
                    cloud.protected.insert(key, marker);
                    return true;
                }
                Err(e) => eprintln!("cloud: recovery commit for {doc}/{page} failed: {e}"),
            }
        }
        recovery::discard_staged_assets(
            dir,
            saved.as_ref(),
            &staged,
            cloud.recovery_budget.as_mut(),
        );
        return false;
    }
    if capture || cloud.page_install_intents_unavailable {
        return false;
    }
    let last_pushed = cloud.pushed.get(&key).map(String::as_str);
    let page_intents = cloud.page_install_intents.as_ref();
    let pending_install = page_intents.is_some_and(|intents| {
        intents.proves(&key, &local_rev, last_pushed)
    });
    if !native_changed && !pending_install && !matches!(mode, PullMode::Catalogue) {
        cloud.deferred_pages.remove(&key);
        cloud.remember_native(&key, cloud_rev, Some(fetched_rev.clone()));
        if let Some(intents) = cloud.page_install_intents.as_mut() {
            intents.settle(&key);
        }
        cloud.pushed.insert(key, fetched_rev);
        return true;
    }

    // A differing page that the tablet has not pushed cannot be overwritten.
    // Push it using the existing causal base and let the relay merge first.
    let retained_conflict = cloud.stock_recovery_dir.is_some()
        && cloud.deferred_pages.get(&key).is_some_and(|entry| entry.local_sha256 == local_rev);
    if !pending_install && !retained_conflict && has_unpushed_local(&local_rev, last_pushed)
    {
        if matches!(mode, PullMode::AfterUpload | PullMode::Catalogue) {
            // Both copies stay intact and the caller keeps this change pending.
            // Retrying on the sync scheduler keeps the task stack bounded.
            eprintln!("cloud: {doc}/{page} differs after upload; leaving both copies pending");
            return false;
        }
        eprintln!("cloud: {doc}/{page} has unpushed local edits; pushing before pull");
        return Box::pin(push_page(state, client, config, cloud, doc, page)).await;
    }
    #[cfg(target_os = "linux")]
    if cloud.stock_recovery_dir.is_some() {
        return project_stock_page(
            state, client, config, cloud, doc, page, &local_rev, bytes,
            AssetPageProof::Stock { revision: &cloud_rev, sha256: &fetched_rev },
            retained_conflict,
        ).await;
    }
    let initial_page = local_rev.is_empty() || (pending_install &&
        page_intents.is_some_and(|intents| !intents.is_ordinary_page(&key)));
    let page_proof = if initial_page {
        AssetPageProof::Initial { revision: &cloud_rev, sha256: &fetched_rev }
    } else {
        AssetPageProof::Fetched { revision: &cloud_rev, sha256: &fetched_rev }
    };
    let mut changed = Vec::new();
    if pull_assets(
        state,
        client,
        config,
        cloud,
        doc,
        page,
        None,
        None,
        &mut changed,
        None,
        false,
        Some(page_proof),
    )
    .await
    .is_none()
    {
        // Leave the page revision pending until its listed assets can be read.
        cloud.pages_needing_revision_check.insert(key);
        cloud.live_assets_pending = true;
        return false;
    }
    let result = if !native_changed {
        state.store.certify_pulled_page(doc, page, &local_rev).await
    } else if let Some(intents) = cloud.page_install_intents.as_mut() {
        state.store.write_pulled_page(doc, page, &local_rev, &bytes, || {
            intents.record(&key, cloud.pushed.get(&key).map(String::as_str),
                (!local_rev.is_empty()).then_some(local_rev.as_str()), &fetched_rev, !initial_page)
        }).await
    } else {
        state.store.write_page(doc, page, &local_rev, &bytes).await
    };
    match result {
        Ok(_) => changed.push(format!("{doc}/{page}.rm")),
        Err(WriteError::StaleRevision { current }) => {
            eprintln!(
                "cloud: {doc}/{page} changed locally mid-pull (on-disk {}); will resync",
                &current[..current.len().min(12)]
            );
            return false;
        }
        Err(WriteError::Io(e)) => {
            eprintln!("cloud: local write of {doc}/{page} failed: {e}");
            return false;
        }
    }
    if let Some(conn) = &state.dbus {
        if !crate::dbus::trigger_reload(conn, doc, &changed).await {
            // The page is on disk. Keep its proof so retry can dispatch the
            // reload before treating these bytes as already synchronized.
            return false;
        }
    }
    cloud.deferred_pages.remove(&key);
    cloud.remember_native(&key, cloud_rev, Some(fetched_rev.clone()));
    if let Some(intents) = cloud.page_install_intents.as_mut() {
        intents.settle(&key);
    }
    cloud.pushed.insert(key, fetched_rev);
    true
}

fn can_defer_page(
    store: &Store,
    cloud: &CloudState,
    doc: &str,
    page: &str,
    revision: Option<&str>,
) -> bool {
    let key = format!("{doc}/{page}");
    let Some(waiting) = cloud.deferred_pages.get(&key) else { return false };
    revision.map_or(waiting.confirmed_this_attempt, |r| {
        waiting.refusal.revision == r
    })
        && cloud.revisions.get(&key).map(String::as_str).unwrap_or_default() == waiting.base_revision
        && crate::store::safe_id(doc) && crate::store::safe_id(page)
        && store.read_page(doc, page).is_some_and(|(_, sha)| sha == waiting.local_sha256)
}

async fn pull_changes(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    state_path: &PathBuf,
) {
    let url = format!("{}/api/changes?since={}", config.url, cloud.since);
    let Ok(r) = client
        .get(&url)
        .header("x-device-token", &config.token)
        .send()
        .await
    else {
        return;
    };
    let Ok(body) = r.json::<serde_json::Value>().await else {
        return;
    };
    let Some(changes) = body.get("changes").and_then(|v| v.as_array()) else {
        return;
    };
    // A row only asks us to fetch the current page, not replay that historical
    // version. Pull once per page with its newest marker in this ordered batch,
    // but handle that obligation at its first row. A transient error still
    // stops the cursor before the earliest unresolved change, even when a later
    // page can sync on this pass.
    let rows = changes
        .iter()
        .map(|change| {
            let field = |name| change.get(name).and_then(|v| v.as_str()).unwrap_or_default();
            (
                change.get("seq").and_then(|v| v.as_u64()).unwrap_or(0),
                field("doc"),
                field("page"),
                field("revision"),
            )
        })
        .collect::<Vec<_>>();
    let mut newest: HashMap<_, _> = rows
        .iter()
        .map(|&(_, doc, page, rev)| ((doc, page), rev))
        .collect();
    let mut blocked = false;
    let previous_since = cloud.since;
    let mut passed_deferred = false;
    for (seq, doc, page, _) in rows {
        if cloud.sync_window.holds(doc) {
            if !blocked {
                cloud.since = cloud.since.max(seq);
            }
            continue;
        }
        if let Some(revision) = newest.remove(&(doc, page)) {
            let key = format!("{doc}/{page}");
            if cloud.revisions.get(&key).map(String::as_str) != Some(revision) {
                let deferred = if !cloud.partial_inventory && can_defer_page(&state.store, cloud, doc, page, Some(revision)) {
                    true
                } else {
                    if let Some(waiting) = cloud.deferred_pages.get_mut(&key) {
                        waiting.confirmed_this_attempt = false;
                    }
                    if pull_page(state, client, config, cloud, doc, page).await {
                        false
                    } else if !cloud.partial_inventory && can_defer_page(&state.store, cloud, doc, page, None) {
                        // A fresh refusal is for the current relay head; it
                        // covers this older row without acknowledging it.
                        true
                    } else {
                        eprintln!("cloud: pull of {key} (seq {seq}) failed; leaving cursor to retry");
                        blocked = true;
                        continue;
                    }
                };
                if !blocked && deferred {
                    passed_deferred = true;
                }
            }
        }
        if !blocked {
            cloud.since = cloud.since.max(seq);
        }
    }
    if passed_deferred && cloud.since > previous_since && !save(state_path, cloud) {
        // Do not let a failed journal write outpace the evidence that allowed
        // us to cross a page without adopting its revision.
        cloud.since = previous_since;
    }
}

fn has_native_parent_cycle(docs: &[crate::store::DocEntry]) -> bool {
    let parents: HashMap<_, _> = docs.iter()
        .map(|doc| (doc.id.as_str(), doc.parent.as_str())).collect();
    let mut visited = HashMap::with_capacity(parents.len());
    for (chain, doc) in docs.iter().enumerate() {
        let mut id = doc.id.as_str();
        while let Some(&parent) = parents.get(id) {
            if let Some(&previous) = visited.get(id) {
                if previous == chain {
                    return true;
                }
                break;
            }
            visited.insert(id, chain);
            id = parent;
        }
    }
    false
}

const INVENTORY_REVISION: &str = "x-weft-inventory-revision";
const INVENTORY_BASE: &str = "x-weft-inventory-base";

fn inventory_revision(response: &reqwest::Response) -> Option<String> {
    let mut values = response.headers().get_all(INVENTORY_REVISION).iter();
    let value = values.next()?.to_str().ok()?;
    (values.next().is_none() && (value == "0" || crate::watch::is_uuid(value)))
        .then(|| value.to_owned())
}

fn require_inventory_revision(state_path: &PathBuf, cloud: &mut CloudState) -> bool {
    if !cloud.inventory_revision_required {
        cloud.inventory_revision_required = true;
        cloud.inventory_capability_pending = true;
    }
    !cloud.inventory_capability_pending || save(state_path, cloud)
}

async fn pin_inventory(
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    state_path: &PathBuf,
) -> bool {
    if cloud.inventory_capability_pending && !save(state_path, cloud) {
        return false;
    }
    if cloud.inventory_protocol.is_some() {
        return true;
    }
    let Ok(response) = client.head(format!("{}/api/documents", config.url))
        .header("x-device-token", &config.token).send().await
    else {
        return false;
    };
    if response.status().is_success() {
        if let Some(revision) = inventory_revision(&response) {
            cloud.inventory_protocol = Some(InventoryProtocol::Guarded(revision));
            return require_inventory_revision(state_path, cloud);
        }
    }
    // Older routers either leave HEAD unsupported or automatically use the
    // ordinary GET route. After a revision has been seen, neither is safe.
    if !cloud.partial_inventory && !cloud.inventory_revision_required
        && !response.headers().contains_key(INVENTORY_REVISION)
        && matches!(response.status(),
            reqwest::StatusCode::OK | reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::METHOD_NOT_ALLOWED)
    {
        cloud.inventory_protocol = Some(InventoryProtocol::Legacy);
        return true;
    }
    false
}

/// Upload a complete native catalogue. The relay uses the previous inventory
/// from this pairing to distinguish a tablet deletion from a missing download.
/// A guarded upload pins that inventory before reading the native files.
async fn push_documents(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    state_path: &PathBuf,
    exclusions: Option<&std::collections::HashSet<String>>,
) -> bool {
    if !pin_inventory(client, config, cloud, state_path).await {
        return false;
    }
    let base = match &cloud.inventory_protocol {
        Some(InventoryProtocol::Guarded(revision)) => Some(revision.clone()),
        Some(InventoryProtocol::Legacy) => None,
        None => return false,
    };
    let mut docs = match state.store.read_authoritative_documents() {
        Ok(docs) => docs,
        Err(error) => {
            eprintln!("cloud: incomplete native catalogue, deferring inventory ({error})");
            return false;
        }
    };
    if has_native_parent_cycle(&docs) {
        eprintln!("cloud: native catalogue contains a folder cycle, deferring inventory");
        return false;
    }
    // A differing observation ends the echo for that stamp even if this
    // inventory is rejected or the native value later returns to it.
    for doc in &docs {
        for (field, value) in [("name", &doc.name), ("parent", &doc.parent)] {
            let key = format!("{}:{field}", doc.id);
            if cloud.applied_meta_values.get(&key).is_some_and(|applied| applied != value) {
                if let Some(applied) = cloud.applied_meta_values.remove(&key) {
                    if let Some(&stamp) = cloud.applied_meta.get(&key) {
                        cloud.native_meta_bases.insert(key, (applied, stamp));
                    }
                    cloud.applied_meta_pending.get_or_insert_with(|| state.store.xochitl_dir.clone());
                }
            }
        }
    }
    if cloud.applied_meta_pending.is_some() && !save(state_path, cloud) {
        return false;
    }
    // Selective sync (#54 phase 1): drop excluded docs (and everything under
    // an excluded folder) from the authoritative list push — they vanish
    // from the web library, and the server's own 403 guard backstops any
    // page push a stale daemon still attempts. A failed exclusions fetch
    // (None) skips filtering — a network blip must never make docs vanish.
    //
    // #83: attach a names-only identity sidecar for the filtered docs so the
    // settings UI can label exclusions made before the name-capture fix (and
    // track tablet-side renames of excluded docs). Identity metadata only —
    // no content bytes leave the device for an excluded doc.
    let mut excluded_info: Vec<serde_json::Value> = Vec::new();
    if let Some(raw) = exclusions {
        if !raw.is_empty() {
            let excluded = expand_exclusions(&docs, raw);
            for d in docs.iter().filter(|d| excluded.contains(&d.id)) {
                excluded_info.push(serde_json::json!({
                    "id": d.id, "name": d.name, "type": d.kind, "parent": d.parent,
                }));
            }
            docs.retain(|d| !excluded.contains(&d.id));
        }
    }
    // Outside the catalogue so pre-upgrade relays ignore the evidence.
    let native_deleted_pages: std::collections::BTreeMap<_, _> = docs
        .iter()
        .filter(|doc| !doc.native_deleted_pages.is_empty())
        .map(|doc| (&doc.id, &doc.native_deleted_pages))
        .collect();
    let mut metadata_echoes = std::collections::BTreeMap::new();
    let mut metadata_bases = std::collections::BTreeMap::new();
    let mut reported_bases = Vec::new();
    for doc in &docs {
        for (field, value) in [("name", &doc.name), ("parent", &doc.parent)] {
            let key = format!("{}:{field}", doc.id);
            if let Some(base) = cloud.native_meta_bases.get(&key) {
                if &base.0 != value {
                    metadata_bases.entry(&doc.id).or_insert_with(std::collections::BTreeMap::new)
                        .insert(field, base);
                }
                reported_bases.push(key);
            } else if cloud.applied_meta_values.get(&key) == Some(value) {
                if let Some(&stamp) = cloud.applied_meta.get(&key) {
                    metadata_echoes.entry(&doc.id).or_insert_with(std::collections::BTreeMap::new)
                        .insert(field, stamp);
                }
            }
        }
    }
    let mut body = serde_json::json!({
        "documents": docs, "excludedInfo": excluded_info, "nativeDeletedPages": native_deleted_pages,
    });
    if !metadata_echoes.is_empty() {
        body["nativeMetadataEchoes"] = serde_json::json!(metadata_echoes);
    }
    if !metadata_bases.is_empty() {
        body["nativeMetadataBases"] = serde_json::json!(metadata_bases);
    }
    let mut projections = std::collections::BTreeMap::new();
    let mut canceled = Vec::new();
    for doc in &docs {
        let Some(projection) = cloud.native_page_projections.get(&doc.id) else { continue };
        match state.store.notebook_projection_installed(projection) {
            Some(true) => { projections.insert(doc.id.as_str(), serde_json::json!({
                "before": projection.before, "after": projection.after,
            })); }
            Some(false) => canceled.push(doc.id.as_str()),
            None => { projections.insert(doc.id.as_str(), serde_json::Value::Null); }
        }
    }
    if !settle_notebook_projections(&state.store, state_path, cloud, canceled) {
        return false;
    }
    if !projections.is_empty() {
        body["nativePageBases"] = serde_json::json!(projections);
    }
    // Dedup like every sibling pusher: the list only changes on metadata
    // edits, but this ran on EVERY 15s tick — a full doc-tree PUT each time.
    // Hash the serialized body and skip when nothing moved. In-memory only:
    // a daemon restart re-pushes once (harmless; the server merge is
    // idempotent), which also covers a repointed cloud.
    let payload = body.to_string();
    let digest = (
        cloud.inventory_connection.load(std::sync::atomic::Ordering::Acquire),
        crate::store::sha256_hex(payload.as_bytes()),
    );
    if reported_bases.is_empty() && projections.is_empty() && cloud.accepted_inventory_body.as_ref() == Some(&digest) {
        return true;
    }
    let endpoint = if projections.is_empty() {
        format!("{}/api/documents", config.url)
    } else {
        format!("{}/api/documents-with-catalogue", config.url)
    };
    let inventory = if cloud.partial_inventory { client.patch(endpoint) } else { client.put(endpoint) };
    let mut request = inventory
        .header("x-device-token", &config.token)
        .header("x-weft-sync-window", "1")
        .header("content-type", "application/json");
    if let Some(base) = &base {
        request = request.header(INVENTORY_BASE, base);
    }
    let reply = request.body(payload).send().await;
    let revision = reply.as_ref().ok().and_then(inventory_revision);
    let revision_required = cloud.inventory_revision_required || revision.is_some();
    let durable = revision.is_none() || require_inventory_revision(state_path, cloud);
    let ok = durable && reply.as_ref().is_ok_and(|response| response.status().is_success())
        && (!revision_required || revision.is_some());
    if ok {
        if let Some(revision) = revision {
            cloud.inventory_protocol = Some(InventoryProtocol::Guarded(revision));
        }
        cloud.accepted_inventory_body = Some(digest);
        if !reported_bases.is_empty() {
            for key in reported_bases {
                cloud.native_meta_bases.remove(&key);
            }
            cloud.applied_meta_pending.get_or_insert_with(|| state.store.xochitl_dir.clone());
            save(state_path, cloud);
        }
        if !projections.is_empty() {
            if let Ok(response) = reply {
                if let Ok(ack) = response.json::<serde_json::Value>().await {
                    if let Some(ids) = ack.get("acceptedProjections").and_then(|value| value.as_array()) {
                        settle_notebook_projections(&state.store, state_path, cloud,
                            ids.iter().filter_map(|id| id.as_str())
                                .filter(|id| projections.get(id).is_some_and(|view| !view.is_null())));
                    }
                }
            }
        }
    } else if revision_required || reply.as_ref().is_ok_and(|response| {
        matches!(response.status(), reqwest::StatusCode::CONFLICT | reqwest::StatusCode::PRECONDITION_REQUIRED)
    }) {
        // A stale or uncertain guarded report is discarded. A later caller
        // can probe and read a fresh native catalogue; no old body is rebased.
        cloud.inventory_protocol = None;
        cloud.accepted_inventory_body = None;
    }
    ok
}

fn settle_notebook_projections<'a>(store: &Store, state_path: &PathBuf, cloud: &mut CloudState,
    ids: impl IntoIterator<Item = &'a str>,
) -> bool {
    let finished: Vec<_> = ids.into_iter().filter_map(|id| {
        cloud.native_page_projections.remove_entry(id)
    }).collect();
    if finished.is_empty() { return true; }
    cloud.page_projection_pending = true;
    if !save(state_path, cloud) {
        cloud.native_page_projections.extend(finished);
        return false;
    }
    for (_, projection) in &finished {
        store.remove_notebook_projection(projection);
    }
    true
}

/// GET /api/sync-exclusions -> the raw excluded ids, or None on ANY error —
/// callers must treat None as "unknown", never as "empty": an empty set from
/// a network blip would both un-filter the doc-list push and fake a mass
/// re-include (every remembered exclusion would look freshly unticked).
async fn fetch_exclusions(
    client: &reqwest::Client,
    config: &CloudConfig,
) -> Option<std::collections::HashSet<String>> {
    let r = client
        .get(format!("{}/api/sync-exclusions", config.url))
        .header("x-device-token", &config.token)
        .send()
        .await
        .ok()?;
    if !r.status().is_success() {
        return None;
    }
    let body = r.json::<serde_json::Value>().await.ok()?;
    Some(
        body.get("docs")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str())
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default(),
    )
}

/// Expand raw exclusions to cover DESCENDANTS: excluding a folder excludes
/// everything under it, transitively. Pure; cycle-safe (visited set).
fn expand_exclusions(
    docs: &[crate::store::DocEntry],
    raw: &std::collections::HashSet<String>,
) -> std::collections::HashSet<String> {
    let parents: std::collections::HashMap<&str, &str> = docs
        .iter()
        .map(|d| (d.id.as_str(), d.parent.as_str()))
        .collect();
    let mut out = std::collections::HashSet::new();
    for d in docs {
        if raw.contains(&d.id) {
            out.insert(d.id.clone());
            continue;
        }
        let mut seen = std::collections::HashSet::new();
        let mut p = d.parent.as_str();
        while !p.is_empty() && p != "trash" && seen.insert(p) {
            if raw.contains(p) {
                out.insert(d.id.clone());
                break;
            }
            p = parents.get(p).copied().unwrap_or("");
        }
    }
    out
}

/// Apply web-stamped registers independently of whole-document recency.
fn apply_stamped_metadata(
    store: &Store,
    cloud: &mut CloudState,
    document: &serde_json::Value,
    id: &str,
    name: &str,
    parent: &str,
) -> (bool, bool) {
    let Some(stamps) = document.get("fieldStamps").and_then(|v| v.as_object()) else {
        return (false, false);
    };
    let name_key = format!("{id}:name");
    let parent_key = format!("{id}:parent");
    let pending = |field: &str, key: &str| {
        stamps
            .get(field)
            .and_then(|stamp| stamp.as_u64())
            .filter(|stamp| *stamp > *cloud.applied_meta.get(key).unwrap_or(&0))
    };
    let name_stamp = pending("name", &name_key);
    let parent_stamp = pending("parent", &parent_key)
        .filter(|_| store.can_apply_parent(id, parent));
    let mut meta_changed = false;
    if name_stamp.is_some() || parent_stamp.is_some() {
        match store.apply_doc_fields_stamped(
            id,
            name_stamp.map(|_| name),
            parent_stamp.map(|_| parent),
        ) {
            Ok(changed) => {
                for (key, stamp, value) in [(name_key, name_stamp, name), (parent_key, parent_stamp, parent)] {
                    if let Some(stamp) = stamp {
                        cloud.native_meta_bases.remove(&key);
                        cloud.applied_meta_values.insert(key.clone(), value.to_owned());
                        cloud.applied_meta.insert(key, stamp);
                        cloud.applied_meta_pending.get_or_insert_with(|| store.xochitl_dir.clone());
                    }
                }
                if changed {
                    eprintln!("cloud: applied stamped meta {id}");
                    meta_changed = true;
                }
            }
            Err(error) => eprintln!("cloud: stamped meta {id} deferred: {error}"),
        }
    }

    let mut content_changed = false;
    for (field, value) in stamps {
        let Some(page) = field.strip_prefix("t:") else {
            continue;
        };
        let Some(stamp) = value.as_u64() else {
            continue;
        };
        let key = format!("{id}:t:{page}");
        if stamp <= *cloud.applied_meta.get(&key).unwrap_or(&0) {
            continue;
        }
        let template = document
            .get("pages")
            .and_then(|v| v.as_array())
            .and_then(|pages| {
                pages
                    .iter()
                    .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(page))
            })
            .and_then(|p| p.get("template"))
            .and_then(|v| v.as_str())
            .filter(|template| !template.is_empty());
        let Some(template) = template else { continue };
        match store.apply_page_template(id, page, template, u64::MAX) {
            Ok(changed) => {
                cloud.applied_meta.insert(key, stamp);
                cloud.applied_meta_pending.get_or_insert_with(|| store.xochitl_dir.clone());
                if changed {
                    eprintln!("cloud: applied stamped template {id}/{page} -> {template}");
                    content_changed = true;
                }
            }
            Err(error) => eprintln!("cloud: stamped template {id}/{page} deferred: {error}"),
        }
    }
    (meta_changed, content_changed)
}

async fn project_cloud_page_list(
    state: &AppState, client: &reqwest::Client, config: &CloudConfig, cloud: &mut CloudState,
    state_path: &PathBuf, id: &str, document: &serde_json::Value,
) -> bool {
    if cloud.sync_window.holds(id) || cloud.exclusions.iter().any(|excluded| excluded == id) {
        return false;
    }
    let Some(view) = document.get("nativePageView").and_then(|value| {
        NotebookView::deserialize(value).ok()
    }) else {
        return false;
    };
    let Some(pages) = document.get("pages").and_then(|value| {
        Vec::<crate::store::PageEntry>::deserialize(value).ok()
    }) else {
        return false;
    };
    let Some(local) = state.store.notebook_order(id) else { return false };
    let target: Vec<_> = pages.iter().map(|page| page.id.clone()).collect();
    if local == target || local != view.before || target.is_empty() {
        return false;
    }
    if cloud.native_page_projections.contains_key(id) {
        return false;
    }
    let retired: Vec<_> = local.iter().filter(|page| !target.contains(page)).collect();
    if retired.iter().any(|page| !view.retired.contains(page)
        || !can_project_retirement(&state.store, cloud, id, page))
    {
        return false;
    }
    // Materialize and verify sidecars first. An unpublished new page must
    // never show up as an empty page in the private stock library.
    for page in target.iter().filter(|page| !local.contains(page)) {
        if !pull_page_inner(state, client, config, cloud, id, page, PullMode::Catalogue).await {
            return false;
        }
    }
    let actor = crate::store::sha256_hex(format!("weft-page-catalogue|{}", cloud.cloud_identity).as_bytes());
    let actor = format!("{}-{}-{}-{}-{}", &actor[..8], &actor[8..12], &actor[12..16], &actor[16..20], &actor[20..32]);
    let mut prepared = false;
    let applied = state.store.project_notebook_catalogue(id, &view, &pages, &actor, |projection| {
        prepared = true;
        cloud.native_page_projections.insert(id.to_owned(), projection);
        cloud.page_projection_pending = true;
        if retired.iter().any(|page| !can_project_retirement(&state.store, cloud, id, page)) {
            return Err(std::io::Error::other("retired page has pending local changes"));
        }
        save(state_path, cloud).then_some(()).ok_or_else(|| std::io::Error::other("could not record notebook projection"))
    });
    match applied {
        Ok(durable) => durable,
        Err(error) => {
            if prepared {
                // Errors before the rename cannot have installed this view.
                settle_notebook_projections(&state.store, state_path, cloud, [id]);
            }
            eprintln!("cloud: notebook projection {id} deferred ({error})");
            false
        }
    }
}

fn can_project_retirement(store: &Store, cloud: &CloudState, doc: &str, page: &str) -> bool {
    let key = format!("{doc}/{page}");
    if stock_observation_pending(cloud, &key) || cloud.deferred_pages.contains_key(&key)
        || cloud.pages_needing_revision_check.contains(&key)
        || cloud.page_install_intents_unavailable || cloud.asset_install_intents_unavailable
        || cloud.page_install_intents.as_ref().is_some_and(|intents| intents.is_pending(&key))
    {
        return false;
    }
    match store.read_page(doc, page) {
        Some((_, digest)) if cloud.pushed.get(&key) == Some(&digest) => (),
        None if store.page_path(doc, page).symlink_metadata().is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) => (),
        _ => return false,
    }
    let directory = store.xochitl_dir.join(doc).join(page);
    let entries = match std::fs::read_dir(&directory) {
        Ok(entries) => entries,
        Err(error) => return error.kind() == std::io::ErrorKind::NotFound,
    };
    entries.into_iter().all(|entry| {
        let Ok(entry) = entry else { return false };
        let name = entry.file_name();
        let Some(name) = name.to_str().filter(|name| crate::store::valid_asset_filename(name)) else { return true };
        let asset = format!("{key}/{name}");
        if cloud.asset_install_intents.as_ref().is_some_and(|intents| intents.is_pending(&asset)) {
            return false;
        }
        let Some((path, _)) = linked_live_asset(&entry.path()) else { return false };
        let Some(bytes) = read_live_asset(&path) else { return false };
        let digest = crate::store::sha256_hex(&bytes);
        cloud.asset_digests.get(&asset) == Some(&digest)
    })
}

/// Apply cloud doc-list edits (web renames/moves) back to the device metadata.
/// Per-doc last-writer-wins by lastModified; rename/move only — never creates
/// or deletes a local doc (delete-by-absence would risk data loss on a partial
/// list). xochitl refreshes its grid from its own metadata watch.
async fn pull_documents(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    state_path: &PathBuf,
) -> bool {
    let url = format!("{}/api/documents", config.url);
    let mut request = client.get(&url).header("x-device-token", &config.token);
    if cloud.paired_catalogues {
        request = request.header("x-weft-page-catalogue", "1");
    }
    let Ok(r) = request
        .send()
        .await
    else {
        return false;
    };
    let Ok(body) = r.json::<serde_json::Value>().await else {
        return false;
    };
    let Some(docs) = body.get("documents").and_then(|v| v.as_array()) else {
        return false;
    };
    let mut created_any = false;
    for d in docs {
        let id = d.get("id").and_then(|v| v.as_str()).unwrap_or_default();
        let name = d.get("name").and_then(|v| v.as_str()).unwrap_or_default();
        let parent = d.get("parent").and_then(|v| v.as_str()).unwrap_or("");
        // lastModified may arrive as a JSON number (daemon push) or string (web)
        let lm = d
            .get("lastModified")
            .and_then(|v| {
                v.as_u64()
                    .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
            })
            .unwrap_or(0);
        // empty name = almost certainly a malformed record, not an intentional
        // rename to "" — never blank a local doc's title.
        if id.is_empty() || name.is_empty() || lm == 0 {
            continue;
        }
        // MULTI-TABLET: a sibling device deleted this doc; the cloud carries
        // it as a tombstone (deleted:true). Move OUR copy to xochitl's trash
        // (recoverable, exactly the device's own delete flow) under LWW, and
        // never run the create/meta/template applies for a tombstone.
        if d.get("deleted").and_then(|v| v.as_bool()).unwrap_or(false) {
            if state.store.apply_doc_trash(id, lm) {
                eprintln!("cloud: trashed {id} ({name}) - deleted on a sibling device");
            }
            continue;
        }
        // #54: materialize a doc the WEB created that isn't on the tablet yet.
        // The create endpoint stamps `create: true`; the daemon writes a valid
        // .metadata (+ .content for notebooks) once, then its own next push
        // re-serializes the doc WITHOUT the flag so this never re-fires.
        // create_notebook/create_folder are idempotent (no-op if it exists), so
        // a repeated `create: true` before that push is harmless.
        if d.get("create").and_then(|v| v.as_bool()).unwrap_or(false) {
            // doc "type" is the daemon's own kind field (serde-renamed): the web
            // create endpoint sets it to "folder" or "notebook".
            let kind = d.get("type").and_then(|v| v.as_str()).unwrap_or("notebook");
            let created = match kind {
                "folder" => state.store.create_folder(id, name, parent),
                "notebook" => {
                    // Decode as one catalogue; never make a partial list by
                    // dropping invalid entries or selecting only the first.
                    match d.get("pages").cloned().and_then(|pages| {
                        serde_json::from_value::<Vec<crate::store::PageEntry>>(pages).ok()
                    }) {
                        Some(pages) => state.store.create_notebook(id, name, parent, lm, &pages),
                        None => false,
                    }
                }
                "pdf" => match pdf_import::materialize(&state.store, client, config, d, lm).await {
                    Ok(created) => created,
                    Err(error) => {
                        eprintln!("cloud: PDF import {id} deferred: {error}");
                        continue;
                    }
                },
                // Other document types cannot be materialized from a catalogue alone.
                _ => false,
            };
            if created {
                created_any = true;
                eprintln!("cloud: created {kind} {id} ({name})");
            }
        }
        if cloud.paired_catalogues && project_cloud_page_list(state, client, config, cloud, state_path, id, d).await {
            created_any = true;
        }
        let unstamped = |field: &str| {
            !d.get("fieldStamps")
                .and_then(|stamps| stamps.get(field))
                .and_then(|value| value.as_u64())
                .is_some_and(|stamp| stamp > 0)
        };
        if state.store.apply_doc_meta(
            id,
            unstamped("name").then_some(name),
            unstamped("parent").then_some(parent),
            lm,
        ) {
            eprintln!("cloud: applied doc meta {id} ({name})");
        }
        // Page templates (#60/C): the web picker PATCHes them into the cloud
        // doc list; apply device-ward under the same per-doc LWW. Empty =
        // untouched (the daemon's own pushes omit template for Blank pages).
        if let Some(pages) = d.get("pages").and_then(|v| v.as_array()) {
            for p in pages {
                let pid = p.get("id").and_then(|v| v.as_str()).unwrap_or_default();
                let tpl = p
                    .get("template")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default();
                if pid.is_empty() || tpl.is_empty() {
                    continue;
                }
                // A stamped template follows its own acknowledgment path.
                let stamp = format!("t:{pid}");
                if d.get("fieldStamps")
                    .and_then(|stamps| stamps.get(&stamp))
                    .and_then(|stamp| stamp.as_u64())
                    .is_some_and(|stamp| stamp > 0)
                {
                    continue;
                }
                if matches!(state.store.apply_page_template(id, pid, tpl, lm), Ok(true)) {
                    eprintln!("cloud: applied page template {id}/{pid} -> {tpl}");
                }
            }
        }
        apply_stamped_metadata(&state.store, cloud, d, id, name, parent);
    }
    // Finish a document wake with durable acknowledgments even if no
    // page work or periodic tick runs before the next process restart.
    if cloud.applied_meta_pending.is_some() {
        save(state_path, cloud);
    }
    retry_document_reloads(state).await;
    created_any
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn one_relay_socket_wakes_each_replica() {
        use futures_util::SinkExt;
        use tokio_tungstenite::{accept_async, tungstenite::Message};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", listener.local_addr().unwrap()),
            token: "test".into(),
        };
        let wakes = vec![Arc::new(RelayWake::default()), Arc::new(RelayWake::default())];
        let epoch = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let socket = tokio::spawn(ws_wake_loop(
            config, wakes.clone(), Arc::default(), epoch.clone(),
        ));
        tokio::time::timeout(Duration::from_secs(5), async {
            let (conn, _) = listener.accept().await.unwrap();
            let mut relay = accept_async(conn).await.unwrap();
            relay.send(Message::Text(r#"{"type":"page.changed"}"#.into())).await.unwrap();
            for wake in wakes {
                wake.pages.notified().await;
            }
            assert_eq!(epoch.load(std::sync::atomic::Ordering::Acquire), 1);
        }).await.unwrap();
        socket.abort();
    }

    const STAMP_DOC: &str = "11111111-1111-4111-a111-111111111111";
    const STAMP_PAGE: &str = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn stock_replays_a_conflicting_page_and_same_name_image_after_restart() {
        use axum::{response::IntoResponse, routing::get, Json, Router};
        const REV: &str = "ops:2+1";
        const OLD: &[u8] = b"displaced page";
        const NEW: &[u8] = b"accepted page";
        let (dir, store) = stamped_store();
        let asset = store.xochitl_dir.join(STAMP_DOC).join(STAMP_PAGE).join("photo.png");
        store.write_asset(STAMP_DOC, STAMP_PAGE, "photo.png", b"old photo").unwrap();
        std::fs::write(store.page_path(STAMP_DOC, STAMP_PAGE), OLD).unwrap();
        let state_path = dir.path().join("state.json");
        let journal_path = dir.path().join("observations.json");
        let root = dir.path().join("stock-recovery");
        let state = AppState {
            store, dbus: None, events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(), model: String::new(), templates_dir: PathBuf::new(),
        };
        let bad_image = Arc::new(AtomicBool::new(true));
        let response = bad_image.clone();
        let relay = Router::new()
            .route("/api/documents/{doc}/pages/{page}/rm", get(|| async {
                ([("x-rm-revision", REV), (NATIVE_SYNC_PROOF, "1")], NEW)
            }))
            .route("/api/documents/{doc}/pages/{page}/assets", get(|| async {
                ([("x-weft-initial-assets", "1")], Json(serde_json::json!({
                    "revision": REV, "nativeSha256": crate::store::sha256_hex(NEW),
                    "status": "verified", "missingAssets": [],
                    "assets": [{"name": "photo.png", "sha256": crate::store::sha256_hex(b"new photo")}],
                })))
            }))
            .route("/api/documents/{doc}/pages/{page}/assets/photo.png", get(move || async move {
                if response.load(Ordering::Acquire) { "wrong photo" } else { "new photo" }.into_response()
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig { url: format!("http://{}", listener.local_addr().unwrap()), token: String::new() };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let client = reqwest::Client::new();
        let held = Arc::new(AtomicBool::new(false));
        let stock_state = || CloudState {
            partial_inventory: true,
            stock_recovery_dir: Some(root.clone()),
            stock_observations: Some(ObservationJournal::open(journal_path.clone(), "scope".into()).unwrap()),
            stock_recovery_held: Some(held.clone()),
            cloud_identity: "fixture".into(),
            ..CloudState::default()
        };
        let mut cloud = stock_state();
        load_page_install_intents(&state_path, &state.store, &mut cloud);
        let key = format!("{STAMP_DOC}/{STAMP_PAGE}");
        cloud.deferred_pages.insert(key.clone(), DeferredPage {
            local_sha256: crate::store::sha256_hex(OLD),
            base_revision: String::new(),
            refusal: PageMergeRefusal {
                revision: REV.into(), reason: PageMergeRefusalReason::MissingTabletBase,
                recovery_id: Some(STAMP_PAGE.into()), recovery_assets: Vec::new(),
            },
            confirmed_this_attempt: true,
        });
        assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert!(!held.load(Ordering::Acquire));
        assert_eq!(std::fs::read(&asset).unwrap(), b"old photo");

        bad_image.store(false, Ordering::Release);
        crate::store::fail_directory_sync_once(asset.parent().unwrap());
        assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert!(held.load(Ordering::Acquire));
        assert!(stock_install_pending(&cloud));
        assert_eq!(state.store.read_page(STAMP_DOC, STAMP_PAGE).unwrap().0, OLD);
        assert_eq!(std::fs::read(&asset).unwrap(), b"new photo");
        let archived = std::fs::read_dir(root.join("detached")).unwrap().next().unwrap().unwrap().path();
        assert_eq!(std::fs::read(archived.join(format!("{STAMP_PAGE}.rm"))).unwrap(), OLD);
        assert_eq!(std::fs::read(archived.join("photo.png")).unwrap(), b"old photo");

        server.abort();
        let mut restarted = stock_state();
        crate::store::fail_directory_sync_once(&stock_install_root(&restarted).unwrap());
        assert!(!finish_stock_install(&state, &mut restarted, &state_path).await);
        assert!(held.load(Ordering::Acquire));
        assert_eq!(state.store.read_page(STAMP_DOC, STAMP_PAGE).unwrap().0, OLD);

        std::fs::write(&asset, b"unrelated image").unwrap();
        assert!(!finish_stock_install(&state, &mut restarted, &state_path).await);
        assert!(held.load(Ordering::Acquire));
        assert_eq!(std::fs::read(&asset).unwrap(), b"unrelated image");
        std::fs::write(&asset, b"new photo").unwrap();
        assert!(finish_stock_install(&state, &mut restarted, &state_path).await);
        assert!(!held.load(Ordering::Acquire));
        assert!(!stock_install_pending(&restarted));
        assert_eq!(state.store.read_page(STAMP_DOC, STAMP_PAGE).unwrap().0, NEW);
        assert_eq!(std::fs::read(&asset).unwrap(), b"new photo");
        let saved: CloudState = serde_json::from_slice(&std::fs::read(state_path).unwrap()).unwrap();
        assert_eq!(saved.revisions[&key], REV);
        assert_eq!(saved.asset_digests[&format!("{key}/photo.png")], crate::store::sha256_hex(b"new photo"));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn parked_stock_scan_recovers_changes_without_watcher_events() {
        use axum::{body::Bytes, http::StatusCode, response::IntoResponse, routing::{get, head, put}, Json, Router};
        let (dir, store) = stamped_store();
        std::fs::create_dir(store.xochitl_dir.join(STAMP_DOC)).unwrap();
        let path = store.page_path(STAMP_DOC, STAMP_PAGE);
        std::fs::write(&path, b"first generation").unwrap();
        let journal = dir.path().join("journal.json");
        let state_path = dir.path().join("state.json");
        let state = AppState {
            store, dbus: None, events: tokio::sync::broadcast::channel(8).0,
            firmware: String::new(), model: String::new(), templates_dir: PathBuf::new(),
        };
        let writes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = writes.clone();
        let inventories = Arc::new(std::sync::Mutex::new(Vec::new()));
        let reported = inventories.clone();
        let relay = Router::new()
            .route("/api/sync-exclusions", get(|| async { Json(serde_json::json!({ "docs": [] })) }))
            .route("/api/documents", head(|| async { (StatusCode::NO_CONTENT, [(INVENTORY_REVISION, "0")]) })
                .patch(move |Json(body): Json<serde_json::Value>| {
                    let reported = reported.clone();
                    async move {
                        reported.lock().unwrap().push(body["documents"].clone());
                        (StatusCode::OK, [(INVENTORY_REVISION, STAMP_DOC)])
                    }
                }))
            .route("/api/documents/{doc}/pages/{page}/rm-observed", put(move |body: Bytes| {
                let attempt = count.fetch_add(1, Ordering::Relaxed);
                async move {
                    if attempt == 1 { return StatusCode::SERVICE_UNAVAILABLE.into_response(); }
                    let digest = crate::store::sha256_hex(&body);
                    ([(NATIVE_SYNC_PROOF, "1"), (NATIVE_HISTORY, "1")], Json(serde_json::json!({
                        "revision": digest, "nativeSha256": digest, "observedAssets": [],
                    }))).into_response()
                }
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig { url: format!("http://{}", listener.local_addr().unwrap()), token: "device".into() };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let client = reqwest::Client::new();
        let online = std::sync::atomic::AtomicU64::new(0);
        let mut cloud = CloudState { partial_inventory: true,
            stock_recovery_dir: Some(dir.path().join("stock-recovery")),
            stock_observations: Some(ObservationJournal::open(journal.clone(), "paired".into()).unwrap()),
            ..CloudState::default() };
        let mut stamps = HashMap::new();
        assert!(capture_stock_generation(&state, &client, &config, &mut cloud, &state_path, &online, &mut stamps).await);
        assert!(capture_stock_generation(&state, &client, &config, &mut cloud, &state_path, &online, &mut stamps).await);
        assert_eq!(writes.load(Ordering::Relaxed), 1);
        std::fs::write(&path, b"a page left by an interrupted batch").unwrap();
        assert!(!capture_stock_generation(&state, &client, &config, &mut cloud, &state_path, &online, &mut stamps).await);
        drop(cloud);
        let mut cloud: CloudState = serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
        cloud.partial_inventory = true;
        cloud.stock_recovery_dir = Some(dir.path().join("stock-recovery"));
        cloud.stock_observations = Some(ObservationJournal::open(journal, "paired".into()).unwrap());
        assert_eq!(pending_stock_pages(&cloud).len(), 1);
        assert!(capture_stock_generation(&state, &client, &config, &mut cloud, &state_path, &online, &mut HashMap::new()).await);
        assert!(pending_stock_pages(&cloud).is_empty());
        assert_eq!(writes.load(Ordering::Relaxed), 3);

        // Keep uncatalogued bytes and stock's conflict siblings locally.
        let detached_doc = "22222222-2222-4222-a222-222222222222";
        let detached_page = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
        let remote_only = "cccccccc-cccc-4ccc-accc-cccccccccccc";
        let orphan = state.store.page_path(detached_doc, STAMP_PAGE);
        let detached_remote = state.store.page_path(detached_doc, remote_only).with_extension("rm.remote");
        let live_remote = path.with_extension("rm.remote");
        let remote_catalogue = state.store.xochitl_dir.join(format!("{STAMP_DOC}.metadata.remote"));
        let sidecar = state.store.xochitl_dir.join(detached_doc).join(detached_page);
        let alternate_metadata = br#"{"visibleName":"Stock conflict","parent":"","type":"DocumentType"}"#;
        std::fs::create_dir_all(&sidecar).unwrap();
        std::fs::write(&orphan, b"uncatalogued native bytes").unwrap();
        std::fs::write(sidecar.join("image.png"), b"uncatalogued image bytes").unwrap();
        std::fs::write(&detached_remote, b"uncatalogued remote version").unwrap();
        std::fs::write(&live_remote, b"catalogued remote version").unwrap();
        std::fs::write(&remote_catalogue, alternate_metadata).unwrap();
        let archive = dir.path().join("stock-recovery/detached");
        let reported_before = inventories.lock().unwrap().len();
        cloud.accepted_inventory_body = None;
        crate::store::fail_directory_sync_once(&archive);
        assert!(!capture_stock_generation(&state, &client, &config, &mut cloud, &state_path, &online, &mut HashMap::new()).await);
        assert_eq!(inventories.lock().unwrap().len(), reported_before);
        assert!(capture_stock_generation(&state, &client, &config, &mut cloud, &state_path, &online, &mut HashMap::new()).await);
        let reported = inventories.lock().unwrap();
        assert_eq!(reported.len(), reported_before + 1);
        let docs = reported.last().unwrap().as_array().unwrap();
        assert_eq!(docs.len(), 1);
        assert_eq!(docs[0]["id"], STAMP_DOC);
        assert_eq!(docs[0]["name"], "Original");
        assert_eq!(writes.load(Ordering::Relaxed), 3);
        let captures = std::fs::read_dir(&archive).unwrap().map(|entry| entry.unwrap().path()).collect::<Vec<_>>();
        assert_eq!(captures.len(), 5);
        std::fs::write(orphan, b"later stock data").unwrap();
        std::fs::remove_file(sidecar.join("image.png")).unwrap();
        std::fs::remove_file(detached_remote).unwrap();
        std::fs::remove_file(live_remote).unwrap();
        std::fs::remove_file(remote_catalogue).unwrap();
        for (name, expected) in [(format!("{STAMP_PAGE}.rm"), b"uncatalogued native bytes".as_slice()),
            ("image.png".to_owned(), b"uncatalogued image bytes".as_slice()),
            (format!("{remote_only}.rm.remote"), b"uncatalogued remote version".as_slice()),
            (format!("{STAMP_PAGE}.rm.remote"), b"catalogued remote version".as_slice()),
            (format!("{STAMP_DOC}.metadata.remote"), alternate_metadata.as_slice())] {
            assert!(captures.iter().any(|capture| std::fs::read(capture.join(&name)).ok().as_deref() == Some(expected)));
        }
        server.abort();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn stock_capture_delivers_sidecar_only_images_through_the_scene_bundle() {
        exercise_stock_image_capture(None).await;
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn stock_capture_retries_canonical_images_after_capacity_refusal_and_restart() {
        for (status, reason) in [(507, "quota"), (503, "capacity")] {
            exercise_stock_image_capture(Some((status, reason))).await;
        }
    }

    #[cfg(target_os = "linux")]
    async fn exercise_stock_image_capture(refusal: Option<(u16, &'static str)>) {
        use axum::{body::Bytes, extract::Path as RoutePath, http::{HeaderMap, StatusCode}, response::IntoResponse,
            routing::{get, head, put}, Json, Router};

        const CANONICAL: &[u8] = b"canonical stock page";
        const CONFLICT: &[u8] = b"stock conflict sibling";
        let (dir, store) = stamped_store();
        let page = store.page_path(STAMP_DOC, STAMP_PAGE);
        std::fs::create_dir(page.parent().unwrap()).unwrap();
        std::fs::write(&page, CANONICAL).unwrap();
        std::fs::write(page.with_extension("rm.remote"), CONFLICT).unwrap();
        let canonical_image = b"canonical image";
        let sidecar_image = b"image belonging only to conflict sibling";
        store.write_asset(STAMP_DOC, STAMP_PAGE, "canonical.png", canonical_image).unwrap();
        store.write_asset(STAMP_DOC, STAMP_PAGE, "sidecar.png", sidecar_image).unwrap();
        store.write_asset(STAMP_DOC, STAMP_PAGE, "hosted.png", b"different stock bytes").unwrap();
        let state = AppState {
            store, dbus: None, events: tokio::sync::broadcast::channel(8).0,
            firmware: String::new(), model: String::new(), templates_dir: PathBuf::new(),
        };
        let writes = Arc::new(std::sync::Mutex::new(Vec::new()));
        let scene_writes = writes.clone();
        let asset_writes = writes.clone();
        let canonical_available = Arc::new(AtomicBool::new(false));
        let uploaded = canonical_available.clone();
        let file_available = canonical_available.clone();

        let router = Router::new()
            .route("/api/sync-exclusions", get(|| async { Json(serde_json::json!({ "docs": [] })) }))
            .route("/api/documents", head(|| async { (StatusCode::NO_CONTENT, [(INVENTORY_REVISION, "0")]) })
                .patch(|| async { (StatusCode::OK, [(INVENTORY_REVISION, STAMP_DOC)]) }))
            .route("/api/documents/{doc}/pages/{page}/rm-observed", put(|body: Bytes| async move {
                assert_eq!(body.as_ref(), CANONICAL);
                let digest = crate::store::sha256_hex(&body);
                ([(NATIVE_SYNC_PROOF, "1"), (NATIVE_HISTORY, "1")], Json(serde_json::json!({
                    "revision": digest, "nativeSha256": digest, "observedAssets": ["canonical.png", "hosted.png"],
                })))
            }))
            .route("/api/documents/{doc}/pages/{page}/assets/{name}/replace", put(
                move |RoutePath((_, _, name)): RoutePath<(String, String, String)>, headers: HeaderMap, body: Bytes| {
                    let asset_writes = asset_writes.clone();
                    let uploaded = uploaded.clone();
                    async move {
                        assert_eq!(headers.get("if-none-match").and_then(|value| value.to_str().ok()), Some("*"));
                        let mut writes = asset_writes.lock().unwrap();
                        if let Some((status, reason)) = refusal {
                            if writes.is_empty() {
                                writes.push("capacity-refused".to_owned());
                                return (StatusCode::from_u16(status).unwrap(), Json(serde_json::json!({ "reason": reason }))).into_response();
                            }
                        }
                        writes.push(name);
                        uploaded.store(true, Ordering::Release);
                        let etag = format!("{0}{1}{0}", '"', crate::store::sha256_hex(&body));
                        (StatusCode::OK, [("etag", etag)]).into_response()
                    }
                }))
            .route("/api/documents/{doc}/pages/{page}/assets/{name}", get(
                move |RoutePath((_, _, name)): RoutePath<(String, String, String)>| {
                    let file_available = file_available.clone();
                    async move {
                    if name == "canonical.png" && !file_available.load(Ordering::Acquire) {
                        return StatusCode::NOT_FOUND.into_response();
                    }
                    let bytes: &[u8] = match name.as_str() {
                        "canonical.png" => canonical_image,
                        "sidecar.png" => sidecar_image,
                        "hosted.png" => b"relay-owned bytes",
                        _ => unreachable!("unexpected asset {name}"),
                    };
                    (StatusCode::OK, [("etag", format!("{0}{1}{0}", '"', crate::store::sha256_hex(bytes)))]).into_response()
                    }
                }))
            .route("/api/documents/{doc}/pages/{page}/rm-scene", put(|headers: HeaderMap, body: Bytes| async move {
                assert_eq!(body.as_ref(), CONFLICT);
                let id = headers["x-weft-stock-capture-id"].clone();
                (StatusCode::UNPROCESSABLE_ENTITY, [("x-weft-stock-capture-id", id)],
                    Json(serde_json::json!({ "recoveryAssets": ["sidecar.png"] }))).into_response()
            }))
            .route("/api/documents/{doc}/pages/{page}/rm-scene-bundle", put(
                move |headers: HeaderMap, Json(bundle): Json<serde_json::Value>| {
                    let scene_writes = scene_writes.clone();
                    async move {
                        assert_eq!(bundle["pages"][0]["assets"][0]["name"], "sidecar.png");
                        assert_eq!(bundle["pages"][0]["assets"][0]["sha256"], crate::store::sha256_hex(sidecar_image));
                        assert_eq!(bundle["pages"][0]["nativeSha256"], crate::store::sha256_hex(CONFLICT));
                        scene_writes.lock().unwrap().push("scene-bundle".to_owned());
                        let id = headers["x-weft-stock-capture-id"].to_str().unwrap().to_owned();
                        ([(NATIVE_SYNC_PROOF, "1".to_owned()), ("x-weft-stock-capture-id", id)], Json(serde_json::json!({
                            "revision": "ops:1+1", "nativeSha256": crate::store::sha256_hex(b"merged page"),
                            "merged": true, "observedAssets": ["sidecar.png"],
                        })))
                    }
                }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig { url: format!("http://{}", listener.local_addr().unwrap()), token: "device".into() };
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::new();
        let journal = dir.path().join("journal.json");
        let state_path = dir.path().join("state.json");
        let mut cloud = CloudState {
            partial_inventory: true,
            stock_recovery_dir: Some(dir.path().join("stock-recovery")),
            stock_observations: Some(ObservationJournal::open(journal, "paired".into()).unwrap()),
            ..CloudState::default()
        };
        load_asset_install_intents(&state_path, &state.store, &mut cloud);
        let key = format!("{STAMP_DOC}/{STAMP_PAGE}");
        let base = crate::store::sha256_hex(CANONICAL);
        cloud.remember_native(&key, base.clone(), Some(base.clone()));
        cloud.pushed.insert(key.clone(), base);
        cloud.asset_digests.insert(format!("{key}/hosted.png"), crate::store::sha256_hex(b"relay-owned bytes"));
        let online = std::sync::atomic::AtomicU64::new(0);
        assert!(capture_stock_generation(
            &state, &client, &config, &mut cloud, &state_path, &online, &mut HashMap::new(),
        ).await);
        if refusal.is_some() {
            assert_eq!(*writes.lock().unwrap(), ["capacity-refused", "scene-bundle"]);
            assert!(pending_stock_pages(&cloud).is_empty(), "the page was already acknowledged");
            assert!(!canonical_available.load(Ordering::Acquire));
            drop(cloud);
            let mut restarted: CloudState = serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
            restarted.partial_inventory = true;
            restarted.stock_recovery_dir = Some(dir.path().join("stock-recovery"));
            load_asset_install_intents(&state_path, &state.store, &mut restarted);
            assert!(restarted.asset_install_intents.as_ref().unwrap().pending_upload_pages().contains(&key));
            retry_asset_uploads(&state, &client, &config, &mut restarted).await;
            assert_eq!(*writes.lock().unwrap(), ["capacity-refused", "scene-bundle", "canonical.png"]);
            assert!(canonical_available.load(Ordering::Acquire));
            assert!(restarted.asset_install_intents.as_ref().unwrap().pending_upload_pages().is_empty());
            server.abort();
            return;
        }
        assert_eq!(*writes.lock().unwrap(), ["canonical.png", "scene-bundle"]);
        // The periodic and outstanding-intent paths must keep the same bound,
        // even after the canonical write has already been recorded in state.
        push_assets(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await;
        cloud.asset_upload_wakes.insert(key);
        retry_asset_uploads(&state, &client, &config, &mut cloud).await;
        assert_eq!(*writes.lock().unwrap(), ["canonical.png", "scene-bundle"]);
        assert!(cloud.stock_siblings_pending.is_empty());
        server.abort();
    }

    #[tokio::test]
    async fn stock_recovery_retries_the_frozen_image_until_the_relay_confirms_it() {
        use axum::{body::Bytes, routing::put, Json, Router};

        let temp = tempfile::tempdir().unwrap();
        let store = Store::new(temp.path().join("stock"));
        let image_dir = store.xochitl_dir.join(STAMP_DOC).join(STAMP_PAGE);
        std::fs::create_dir_all(image_dir.join("local")).unwrap();
        let true_path = image_dir.join("local/asset.png");
        std::os::unix::fs::symlink("local/asset.png", image_dir.join("image.png")).unwrap();
        std::fs::write(store.page_path(STAMP_DOC, STAMP_PAGE), b"native page").unwrap();
        let archive = temp.path().join("archive");
        let attempts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let attempt = attempts.clone();
        let accept_observation = Arc::new(AtomicBool::new(false));
        let accept = accept_observation.clone();
        let observed_puts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let puts = observed_puts.clone();
        let relay = Router::new().route(
            "/api/documents/{doc}/pages/{page}/rm-observed",
            put(move |body: Bytes| {
                puts.fetch_add(1, Ordering::Relaxed);
                let accept = accept.clone();
                async move {
                    use axum::response::IntoResponse;
                    if accept.load(Ordering::Acquire) {
                        let digest = crate::store::sha256_hex(&body);
                        ([(NATIVE_SYNC_PROOF, "1"), (NATIVE_HISTORY, "1")], Json(serde_json::json!({
                            "revision": digest, "nativeSha256": digest, "observedAssets": ["image.png"],
                        }))).into_response()
                    } else {
                        (axum::http::StatusCode::UNPROCESSABLE_ENTITY, Json(serde_json::json!({
                            "currentRevision": "ops:1+1", "reason": "missing-tablet-base",
                            "recoveryAssets": ["image.png"],
                        }))).into_response()
                    }
                }
            }),
        ).route(
            "/api/documents/{doc}/pages/{page}/rm-observed-recovery",
            put(move |body: Bytes| {
                let attempt = attempt.clone();
                async move {
                    let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
                    let image = value["pages"][0]["assets"][0]["base64"].as_str().unwrap();
                    assert_eq!(base64::engine::general_purpose::STANDARD.decode(image).unwrap(), b"original linked image");
                    let digest = crate::store::sha256_hex(&body);
                    let sha = if attempt.fetch_add(1, std::sync::atomic::Ordering::Relaxed) == 0 {
                        "wrong digest"
                    } else {
                        &digest
                    };
                    Json(serde_json::json!({ "recoveryId": STAMP_DOC, "sha256": sha }))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", listener.local_addr().unwrap()), token: "device".into(),
        };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let client = reqwest::Client::new();
        let state = AppState {
            store, dbus: None, events: tokio::sync::broadcast::channel(8).0,
            firmware: String::new(), model: String::new(), templates_dir: PathBuf::new(),
        };
        let journal_path = temp.path().join("stock-observations-v1.json");
        let scope = crate::store::sha256_hex(b"paired replica");
        let observations = ObservationJournal::open(journal_path.clone(), scope.clone()).unwrap();
        let mut cloud = CloudState {
            partial_inventory: true, stock_recovery_dir: Some(archive.clone()),
            stock_recovery_held: Some(Arc::new(AtomicBool::new(false))),
            stock_observations: Some(observations), ..CloudState::default()
        };
        crate::store::fail_directory_sync_once(temp.path());
        assert!(!push_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(observed_puts.load(Ordering::Relaxed), 0);
        assert!(!push_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert!(cloud.stock_recovery_held.as_ref().unwrap().load(Ordering::Acquire));
        assert!(!archive.exists());
        drop(cloud);
        let observations = ObservationJournal::open(journal_path.clone(), scope.clone()).unwrap();
        assert!(ObservationJournal::open(journal_path.clone(), "another pairing".into()).is_err());
        let held = Arc::new(AtomicBool::new(!observations.is_empty()));
        assert!(held.load(Ordering::Acquire));
        let mut cloud = CloudState {
            partial_inventory: true, stock_recovery_dir: Some(archive.clone()),
            stock_recovery_held: Some(held.clone()), stock_observations: Some(observations),
            ..CloudState::default()
        };
        let native = state.store.page_path(STAMP_DOC, STAMP_PAGE);
        std::fs::write(&native, b"unrelated replacement").unwrap();
        std::fs::write(&true_path, b"original linked image").unwrap();
        retry_pending_stock_pages(&state, &client, &config, &mut cloud).await;
        assert!(held.load(Ordering::Acquire));
        assert!(!archive.exists());
        std::fs::write(&native, b"native page").unwrap();
        retry_pending_stock_pages(&state, &client, &config, &mut cloud).await;
        assert!(!held.load(Ordering::Acquire));
        assert!(ObservationJournal::open(journal_path.clone(), scope.clone()).unwrap().is_empty());
        let path = std::fs::read_dir(&archive).unwrap().next().unwrap().unwrap().path();
        assert!(path.is_file());
        std::fs::write(&true_path, b"later vendor image").unwrap();
        retry_stock_recovery(&client, &config, &archive, &mut None).await;
        assert!(!path.exists());
        assert_eq!(attempts.load(std::sync::atomic::Ordering::Relaxed), 2);

        // The native PUT can succeed while its image upload fails. Keep the
        // worker parked until the image itself has a durable copy.
        accept_observation.store(true, Ordering::Release);
        std::fs::remove_file(&true_path).unwrap();
        assert!(!push_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert!(held.load(Ordering::Acquire));
        assert!(!ObservationJournal::open(journal_path.clone(), scope.clone()).unwrap().is_empty());
        std::fs::write(&true_path, b"later vendor image").unwrap();
        retry_pending_stock_pages(&state, &client, &config, &mut cloud).await;
        assert!(!held.load(Ordering::Acquire));
        assert!(ObservationJournal::open(journal_path, scope).unwrap().is_empty());
        assert_eq!(std::fs::read_dir(&archive).unwrap().count(), 1);
        server.abort();
    }

    fn stamped_store() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(format!("{STAMP_DOC}.metadata")),
            br#"{"visibleName":"Original","parent":"","lastModified":"9000","version":3}"#,
        )
        .unwrap();
        std::fs::write(
            dir.path().join(format!("{STAMP_DOC}.content")),
            serde_json::to_vec(&serde_json::json!({
                "cPages": {"pages": [{"id": STAMP_PAGE, "template": {"value": "Blank"}}]}
            }))
            .unwrap(),
        )
        .unwrap();
        let store = Store::new(dir.path().into());
        (dir, store)
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn bootstrap_freezes_before_lookup_and_keeps_a_later_photo_across_legacy_ack() {
        use axum::{body::Bytes, http::StatusCode, routing::{get, put}, Json, Router};
        use std::sync::atomic::AtomicUsize;
        use stock_recovery::editor_outbox::Submission;
        let (dir, store) = stamped_store();
        let root = dir.path().join("editor-outbox");
        let native = store.page_path(STAMP_DOC, STAMP_PAGE);
        let photos = native.with_extension("");
        std::fs::create_dir_all(&photos).unwrap();
        std::fs::write(&native, b"same page").unwrap();
        let photo = photos.join("photo.png");
        std::fs::write(&photo, b"first photo").unwrap();
        let sha = crate::store::sha256_hex(b"same page");
        let lookups = Arc::new(AtomicUsize::new(0));
        let relay = Router::new()
            .route("/api/documents/{doc}/pages/{page}/rm-editor-result", get(move || {
                let first = lookups.fetch_add(1, Ordering::SeqCst) == 0;
                let photo = photo.clone();
                async move {
                    if first {
                        std::fs::write(photo, b"newer photo").unwrap();
                        StatusCode::SERVICE_UNAVAILABLE
                    } else { StatusCode::NOT_FOUND }
                }
            }))
            .route("/api/documents/{doc}/pages/{page}/rm", put(move |body: Bytes| {
                let sha = sha.clone();
                async move {
                    assert_eq!(body.as_ref(), b"same page");
                    ([(NATIVE_SYNC_PROOF, "1")], Json(serde_json::json!({
                        "revision": sha, "nativeSha256": sha, "merged": false
                    })))
                }
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig { url: format!("http://{}", listener.local_addr().unwrap()), token: "editor".into() };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let state = AppState { store, dbus: None, events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(), model: String::new(), templates_dir: PathBuf::new() };
        let client = reqwest::Client::new();
        let mut cloud = CloudState { editor_archive: Some(root.clone()), ..CloudState::default() };
        assert!(!push_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        let load = || Submission::load(&root, STAMP_DOC, STAMP_PAGE).unwrap();
        let first = load().unwrap();
        assert!(first.basis.is_none());
        assert_eq!(std::fs::read(first.directory(&root).join("photo.png")).unwrap(), b"first photo");
        assert!(!push_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(std::fs::read(load().unwrap().directory(&root).join("photo.png")).unwrap(), b"newer photo");
        assert!(push_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert!(load().is_none());
        assert_eq!(std::fs::read(first.directory(&root).join("photo.png")).unwrap(), b"first photo");
        server.abort();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pending_editor_upload_survives_a_later_save_and_restart() {
        use stock_recovery::editor_outbox::Submission;
        let (dir, store) = stamped_store();
        let root = dir.path().join("editor-outbox");
        let native = store.page_path(STAMP_DOC, STAMP_PAGE);
        std::fs::create_dir_all(native.parent().unwrap()).unwrap();
        std::fs::write(&native, b"first save").unwrap();
        let state = AppState { store, dbus: None, events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(), model: String::new(), templates_dir: PathBuf::new() };
        let basis = NativeBasis { revision: "ops:1+1".into(), sha256: crate::store::sha256_hex(b"before") };
        let assets = std::collections::BTreeMap::new();
        let mut unbased = Submission::stage(&state, &root, STAMP_DOC, STAMP_PAGE, None, false, crate::store::sha256_hex(b"first save"),
            assets.clone(), assets).unwrap();
        unbased.observe(&root, STAMP_DOC, STAMP_PAGE, basis).unwrap();
        std::fs::write(&native, b"newer save").unwrap();
        let frozen = Submission::load(&root, STAMP_DOC, STAMP_PAGE).unwrap().unwrap();
        assert!(frozen.first_observed);
        assert_eq!(frozen.basis.as_ref().unwrap().revision, "ops:1+1");
        assert_eq!(frozen.bytes(&root, STAMP_PAGE).unwrap(), b"first save");
        frozen.finish(&root, STAMP_DOC, STAMP_PAGE, true).unwrap();
        assert!(Submission::load(&root, STAMP_DOC, STAMP_PAGE).unwrap().is_none());
        assert_eq!(std::fs::read(native).unwrap(), b"newer save");
    }

    #[test]
    fn stamped_metadata_retries_failed_publications_and_completes_equal_content() {
        let (dir, store) = stamped_store();
        assert!(store.create_folder("folder", "Projects", ""));
        let marker_temp = dir.path().join(format!(".weft-tmp-{STAMP_DOC}.metadata"));
        std::fs::create_dir(&marker_temp).unwrap();
        let document = serde_json::json!({
            "pages": [{"id": STAMP_PAGE, "template": "Grid"}],
            "fieldStamps": {"name": 1, "parent": 2, (format!("t:{STAMP_PAGE}")): 3}
        });
        let mut cloud = CloudState::default();
        let apply = |cloud: &mut CloudState| {
            apply_stamped_metadata(&store, cloud, &document, STAMP_DOC, "Title", "folder")
        };
        assert_eq!(apply(&mut cloud), (false, false));
        assert!(cloud.applied_meta.is_empty());
        let content = dir.path().join(format!("{STAMP_DOC}.content"));
        assert!(std::fs::read_to_string(&content).unwrap().contains("Grid"));

        std::fs::remove_dir(marker_temp).unwrap();
        assert_eq!(apply(&mut cloud), (true, true));
        assert_eq!(cloud.applied_meta[&format!("{STAMP_DOC}:name")], 1);
        assert_eq!(cloud.applied_meta[&format!("{STAMP_DOC}:parent")], 2);
        assert_eq!(
            cloud.applied_meta[&format!("{STAMP_DOC}:t:{STAMP_PAGE}")],
            3
        );
        let metadata = dir.path().join(format!("{STAMP_DOC}.metadata"));
        let published = std::fs::read(&metadata).unwrap();
        let fields: serde_json::Value = serde_json::from_slice(&published).unwrap();
        assert_eq!(fields["visibleName"], "Title");
        assert_eq!(fields["parent"], "folder");
        assert_eq!(fields["version"], 5);
        assert_eq!(fields["lastModified"], "9000");
        assert_eq!(apply(&mut cloud), (false, false));
        assert_eq!(std::fs::read(metadata).unwrap(), published);
    }

    #[test]
    fn stamped_folder_move_waits_until_native_descendant_is_detached() {
        let (dir, store) = stamped_store();
        let folder = dir.path().join("folder.metadata");
        std::fs::write(
            &folder,
            serde_json::to_vec(&serde_json::json!({
                "parent": STAMP_DOC, "type": "CollectionType"
            })).unwrap(),
        ).unwrap();
        let document = serde_json::json!({"fieldStamps": {"name": 4, "parent": 5}});
        let mut cloud = CloudState::default();
        let apply = |cloud: &mut CloudState| {
            apply_stamped_metadata(&store, cloud, &document, STAMP_DOC, "Renamed", "folder")
        };
        assert_eq!(apply(&mut cloud), (true, false));
        assert_eq!(cloud.applied_meta[&format!("{STAMP_DOC}:name")], 4);
        assert!(!cloud.applied_meta.contains_key(&format!("{STAMP_DOC}:parent")));

        for unsafe_folder in [
            r#"{"parent":"","type":"DocumentType"}"#,
            r#"{"parent":"","type":"CollectionType","deleted":true}"#,
            r#"{"parent":"trash","type":"CollectionType"}"#,
            r#"{"parent":"missing","type":"CollectionType"}"#,
        ] {
            std::fs::write(&folder, unsafe_folder).unwrap();
            assert_eq!(apply(&mut cloud), (false, false));
            assert!(!cloud.applied_meta.contains_key(&format!("{STAMP_DOC}:parent")));
        }

        std::fs::write(&folder, br#"{"parent":"","type":"CollectionType"}"#).unwrap();
        assert_eq!(apply(&mut cloud), (true, false));
        assert_eq!(cloud.applied_meta[&format!("{STAMP_DOC}:parent")], 5);
    }

    #[tokio::test]
    async fn inventory_revision_pins_before_capture_and_never_reuses_rejected_body() {
        use axum::{http::{HeaderMap, StatusCode}, response::IntoResponse, routing::head, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};
        const R1: &str = "10000000-0000-4000-a000-000000000000";
        const R2: &str = "20000000-0000-4000-a000-000000000000";
        const R3: &str = "30000000-0000-4000-a000-000000000000";
        const R4: &str = "40000000-0000-4000-a000-000000000000";
        let disk = tempfile::tempdir().unwrap();
        let metadata = disk.path().join("guarded-inventory.metadata");
        let write = move |name: &str| {
            let value = serde_json::json!({"type":"CollectionType","parent":"","visibleName":name});
            std::fs::write(&metadata, value.to_string()).unwrap();
        };
        write("Original");
        let read_write = write.clone();
        let heads = Arc::new(AtomicUsize::new(0));
        let observed_heads = heads.clone();
        let uploads = Arc::new(AtomicUsize::new(0));
        let observed_uploads = uploads.clone();
        let relay = Router::new().route("/api/documents", head(move || {
            let step = observed_heads.fetch_add(1, Ordering::SeqCst);
            let write = read_write.clone();
            async move {
                if let Some((name, revision)) = [
                    ("Captured", "0"), ("After conflict", R1), ("After unconfirmed commit", R2),
                ].get(step) {
                    write(name);
                    (StatusCode::NO_CONTENT, [(INVENTORY_REVISION, *revision)]).into_response()
                } else {
                    StatusCode::METHOD_NOT_ALLOWED.into_response()
                }
            }
        }).put(move |headers: HeaderMap, Json(body): Json<serde_json::Value>| {
            let step = observed_uploads.fetch_add(1, Ordering::SeqCst);
            async move {
                let expected = ["Captured", "After conflict", "After unconfirmed commit", "Later", "Later"][step];
                assert_eq!(body["documents"][0]["name"], expected);
                if let Some(base) = ["0", R1, R2, R3].get(step) {
                    assert_eq!(headers[INVENTORY_BASE], *base);
                    assert_eq!(headers["x-device-token"], "paired");
                } else {
                    assert!(!headers.contains_key(INVENTORY_BASE));
                    assert_eq!(headers["x-device-token"], "repaired");
                }
                match step {
                    0 => (StatusCode::CONFLICT, Json(serde_json::json!({"reason":"stale-inventory"}))).into_response(),
                    1 => StatusCode::OK.into_response(), // Commit occurred, revision acknowledgment was lost.
                    2 => (StatusCode::OK, [(INVENTORY_REVISION, R3)]).into_response(),
                    3 => (StatusCode::OK, [(INVENTORY_REVISION, R4)]).into_response(),
                    _ => StatusCode::OK.into_response(),
                }
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut config = CloudConfig {
            url: format!("http://{}", listener.local_addr().unwrap()),
            token: "paired".into(),
        };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let state = AppState {
            store: Store::new(disk.path().into()), dbus: None,
            events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(), model: String::new(), templates_dir: disk.path().into(),
        };
        let state_path = disk.path().join("cloud-state.json");
        let client = reqwest::Client::new();
        let identity = cloud_identity(&config);
        let mut cloud = reconcile_state_identity(CloudState::default(), &identity);

        for expected in 1..=2 {
            assert!(!push_documents(&state, &client, &config, &mut cloud, &state_path, None).await);
            assert_eq!(uploads.load(Ordering::SeqCst), expected);
        }
        assert!(push_documents(&state, &client, &config, &mut cloud, &state_path, None).await);
        assert!(push_documents(&state, &client, &config, &mut cloud, &state_path, None).await);
        assert_eq!(uploads.load(Ordering::SeqCst), 3);
        assert_eq!(heads.load(Ordering::SeqCst), 3);

        write("Later");
        assert!(push_documents(&state, &client, &config, &mut cloud, &state_path, None).await);
        assert_eq!(heads.load(Ordering::SeqCst), 3);
        let disk_state = serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
        let mut restarted = reconcile_state_identity(disk_state, &identity);
        assert!(restarted.inventory_revision_required);
        assert!(!push_documents(&state, &client, &config, &mut restarted, &state_path, None).await);
        assert_eq!(uploads.load(Ordering::SeqCst), 4);

        config.token = "repaired".into();
        let mut repaired = reconcile_state_identity(restarted, &cloud_identity(&config));
        assert!(!repaired.inventory_revision_required);
        assert!(push_documents(&state, &client, &config, &mut repaired, &state_path, None).await);
        assert_eq!(uploads.load(Ordering::SeqCst), 5);
        server.abort();
    }

    #[tokio::test]
    async fn inventory_push_waits_for_complete_acyclic_native_catalogue() {
        use axum::{routing::put, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let uploads = Arc::new(AtomicUsize::new(0));
        let seen = uploads.clone();
        let relay = Router::new().route("/api/documents", put(move |Json(body): Json<serde_json::Value>| {
            let expected = ["First", "Renamed"][seen.fetch_add(1, Ordering::SeqCst)];
            async move {
                let docs = body["documents"].as_array().unwrap();
                assert!(docs.iter().any(|doc| doc["id"] == "inventory-first" && doc["name"] == expected));
                assert!(docs.iter().any(|doc| doc["id"] == "inventory-second"));
                assert!(docs.iter().any(|doc| doc["id"] == "inventory-unsupported"));
                assert!(!docs.iter().any(|doc| doc["id"] == "inventory-deleted" || doc["id"] == "inventory-trashed"));
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", listener.local_addr().unwrap()),
            token: "inventory-fixture".into(),
        };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let disk = tempfile::tempdir().unwrap();
        let write = |id: &str, bytes: &str| std::fs::write(
            disk.path().join(format!("{id}.metadata")), bytes,
        ).unwrap();
        write("inventory-first", r#"{"type":"CollectionType","parent":"","visibleName":"First"}"#);
        write("inventory-second", r#"{"type":"CollectionType","parent":"inventory-first"}"#);
        write("inventory-unsupported", r#"{"type":"FutureType","parent":""}"#);
        write("inventory-deleted", r#"{"type":"DocumentType","deleted":true}"#);
        write("inventory-trashed", r#"{"type":"DocumentType","parent":"trash"}"#);
        write(".weft-tmp-inventory-first", "incomplete staging");
        let state = AppState {
            store: Store::new(disk.path().into()), dbus: None,
            events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(), model: String::new(), templates_dir: disk.path().into(),
        };
        let state_path = disk.path().join("cloud-state.json");
        let client = reqwest::Client::new();
        let mut cloud = reconcile_state_identity(CloudState::default(), &cloud_identity(&config));
        let key = "inventory-first:name";
        cloud.applied_meta_values.insert(key.into(), "First".into());
        cloud.applied_meta.insert(key.into(), 5);

        assert!(push_documents(&state, &client, &config, &mut cloud, &state_path, None).await);

        write("inventory-first", r#"{"type":"CollectionType","parent":"inventory-second","visibleName":"Renamed"}"#);
        let excluded = ["inventory-second".to_owned()].into_iter().collect();
        assert!(!push_documents(&state, &client, &config, &mut cloud, &state_path, Some(&excluded)).await);
        assert_eq!(cloud.applied_meta_values[key], "First");

        write("inventory-first", r#"{"type":"CollectionType","parent":"","visibleName":"Renamed"}"#);
        write("inventory-second", "{");
        assert!(!push_documents(&state, &client, &config, &mut cloud, &state_path, None).await);
        assert_eq!(cloud.applied_meta_values[key], "First");
        assert_eq!(uploads.load(Ordering::SeqCst), 1);

        let obstruction = disk.path().join("inventory-second.metadata");
        std::fs::remove_file(&obstruction).unwrap();
        std::fs::create_dir(&obstruction).unwrap();
        assert!(!push_documents(&state, &client, &config, &mut cloud, &state_path, None).await);
        assert_eq!(uploads.load(Ordering::SeqCst), 1);
        std::fs::remove_dir(obstruction).unwrap();

        write("inventory-second", r#"{"type":"CollectionType","parent":"inventory-first"}"#);
        assert!(push_documents(&state, &client, &config, &mut cloud, &state_path, None).await);
        assert_eq!(uploads.load(Ordering::SeqCst), 2);
        server.abort();
    }

    #[tokio::test]
    async fn document_wake_persists_stamps_for_restart_but_not_repair() {
        use axum::{http::StatusCode, routing::get, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let pushes = Arc::new(AtomicUsize::new(0));
        let observations = pushes.clone();
        let reads = pushes.clone();
        let relay = Router::new().route(
            "/api/documents",
            get(move || {
                let newer = reads.load(Ordering::SeqCst) >= 4;
                async move {
                    Json(serde_json::json!({"documents": [{
                        "id": STAMP_DOC,
                        "name": "Weft title",
                        "parent": if newer { "" } else { "weft-folder" },
                        "lastModified": 20_000,
                        "fieldStamps": {"name": 1, "parent": if newer { 3 } else { 2 }}
                    }]}))
                }
            })
            .put(move |Json(body): Json<serde_json::Value>| {
                let step = observations.fetch_add(1, Ordering::SeqCst);
                async move {
                    let doc = body["documents"].as_array().unwrap()
                        .iter().find(|doc| doc["id"] == STAMP_DOC).unwrap();
                    assert_eq!(doc["name"], "Offline title");
                    assert_eq!(doc["lastModified"], 21_000);
                    match step {
                        0 => {
                            assert_eq!(doc["parent"], "weft-folder");
                            assert_eq!(body["nativeMetadataEchoes"][STAMP_DOC], serde_json::json!({"parent": 2}));
                            assert_eq!(body["nativeMetadataBases"][STAMP_DOC], serde_json::json!({"name": ["Weft title", 1]}));
                        }
                        1 | 2 => {
                            assert_eq!(doc["parent"], "offline-folder");
                            assert!(body.get("nativeMetadataEchoes").is_none());
                            assert_eq!(body["nativeMetadataBases"][STAMP_DOC], serde_json::json!({"parent": ["weft-folder", 2]}));
                        }
                        3 => {
                            assert_eq!(doc["parent"], "weft-folder");
                            assert!(body.get("nativeMetadataEchoes").is_none());
                            assert!(body.get("nativeMetadataBases").is_none());
                        }
                        _ => panic!("unexpected catalogue upload"),
                    }
                    if step == 1 { StatusCode::SERVICE_UNAVAILABLE } else { StatusCode::OK }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut config = CloudConfig {
            url: format!("http://{}", listener.local_addr().unwrap()),
            token: "first-pairing".into(),
        };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let (dir, store) = stamped_store();
        assert!(store.create_folder("weft-folder", "Weft destination", ""));
        assert!(store.create_folder("offline-folder", "Offline destination", ""));
        let state = AppState {
            store, dbus: None, events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(), model: String::new(), templates_dir: dir.path().to_path_buf(),
        };
        let state_path = dir.path().join("cloud-state.json");
        let client = reqwest::Client::new();
        let mut cloud = reconcile_state_identity(CloudState::default(), &cloud_identity(&config));

        // A successful native apply is remembered even while saving state fails.
        std::fs::create_dir(&state_path).unwrap();
        pull_documents(&state, &client, &config, &mut cloud, &state_path).await;
        assert!(cloud.applied_meta_pending.is_some());
        assert!(!push_documents(&state, &client, &config, &mut cloud, &state_path, None).await);
        std::fs::remove_dir(&state_path).unwrap();
        pull_documents(&state, &client, &config, &mut cloud, &state_path).await;
        assert!(cloud.applied_meta_pending.is_none());

        let metadata = dir.path().join(format!("{STAMP_DOC}.metadata"));
        let restored = || serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
        let mut restarted = reconcile_state_identity(restored(), &cloud_identity(&config));

        // A prior Weft move is still on disk after a newer native rename.
        // Report the raw parent but flag its exact applied stamp.
        std::fs::write(
            &metadata,
            br#"{"visibleName":"Offline title","parent":"weft-folder","lastModified":"21000","version":9}"#,
        ).unwrap();
        assert!(push_documents(&state, &client, &config, &mut restarted, &state_path, None).await);
        let native = br#"{"visibleName":"Offline title","parent":"offline-folder","lastModified":"21000","version":9}"#;
        std::fs::write(&metadata, native).unwrap();
        assert!(!push_documents(&state, &client, &config, &mut restarted, &state_path, None).await);
        // The failed PUT has not changed the relay, but the original echo was
        // invalidated durably. Pulling the already acknowledged stamp cannot
        // reinstate it before retry or a genuine move back to the first folder.
        let mut restarted = reconcile_state_identity(restored(), &cloud_identity(&config));
        assert!(!restarted.applied_meta_values.contains_key(&format!("{STAMP_DOC}:parent")));
        assert_eq!(restarted.applied_meta[&format!("{STAMP_DOC}:parent")], 2);
        assert_eq!(restarted.native_meta_bases[&format!("{STAMP_DOC}:parent")], ("weft-folder".into(), 2));
        pull_documents(&state, &client, &config, &mut restarted, &state_path).await;
        assert_eq!(std::fs::read(&metadata).unwrap(), native);
        assert!(push_documents(&state, &client, &config, &mut restarted, &state_path, None).await);
        std::fs::write(
            &metadata,
            br#"{"visibleName":"Offline title","parent":"weft-folder","lastModified":"21000","version":10}"#,
        ).unwrap();
        assert!(push_documents(&state, &client, &config, &mut restarted, &state_path, None).await);
        assert_eq!(pushes.load(Ordering::SeqCst), 4);
        let saved: CloudState = restored();
        assert!(saved.native_meta_bases.is_empty());

        // A higher relay stamp still supersedes the local divergence.
        pull_documents(&state, &client, &config, &mut restarted, &state_path).await;
        let fields: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&metadata).unwrap()).unwrap();
        assert_eq!(fields["parent"], "");
        assert_eq!(fields["visibleName"], "Offline title");

        config.token = "second-pairing".into();
        let mut repaired = reconcile_state_identity(restored(), &cloud_identity(&config));
        assert!(repaired.applied_meta.is_empty());
        assert!(repaired.applied_meta_values.is_empty());
        pull_documents(&state, &client, &config, &mut repaired, &state_path).await;
        let fields: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&metadata).unwrap()).unwrap();
        assert_eq!(fields["parent"], "");
        assert_eq!(fields["visibleName"], "Weft title");
        assert_eq!(fields["lastModified"], "21000");
        server.abort();
    }

    #[test]
    fn successful_no_change_acknowledges_a_stamp_without_mutation() {
        let (dir, store) = stamped_store();
        let metadata = dir.path().join(format!("{STAMP_DOC}.metadata"));
        let before = std::fs::read(&metadata).unwrap();
        let document = serde_json::json!({"fieldStamps": {"name": 4, "parent": 5}});
        let mut cloud = CloudState::default();
        assert_eq!(
            apply_stamped_metadata(&store, &mut cloud, &document, STAMP_DOC, "Original", ""),
            (false, false)
        );
        assert_eq!(cloud.applied_meta[&format!("{STAMP_DOC}:name")], 4);
        assert_eq!(cloud.applied_meta[&format!("{STAMP_DOC}:parent")], 5);
        assert_eq!(cloud.applied_meta_values[&format!("{STAMP_DOC}:name")], "Original");
        assert_eq!(cloud.applied_meta_values[&format!("{STAMP_DOC}:parent")], "");
        assert_eq!(std::fs::read(metadata).unwrap(), before);
    }

    #[tokio::test]
    async fn ordinary_pull_keeps_the_accepted_basis_until_the_relay_proves_it() {
        use axum::{http::{HeaderMap, StatusCode}, response::IntoResponse, routing::get, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        const OLD: &[u8] = b"accepted native page";
        const NEW: &str = "next native page";
        const OLD_MARKER: &str = "ops:0+1";
        const NEW_MARKER: &str = "ops:0+2";
        let old_digest = crate::store::sha256_hex(OLD);
        let wanted_digest = old_digest.clone();
        let stage = Arc::new(AtomicUsize::new(0));
        let relay_stage = stage.clone();
        let relay = Router::new()
            .route("/api/documents/{doc}/pages/{page}/rm", get(move |headers: HeaderMap| {
                assert_eq!(headers[NATIVE_HISTORY], "1");
                assert_eq!(headers["x-base-revision"], OLD_MARKER);
                assert_eq!(headers["x-weft-native-base-sha256"], wanted_digest.as_str());
                let stage = relay_stage.load(Ordering::SeqCst);
                async move {
                    match stage {
                        0 => (StatusCode::PRECONDITION_FAILED, [(NATIVE_HISTORY, "1")]).into_response(),
                        1 => ([("x-rm-revision", NEW_MARKER), (NATIVE_HISTORY, "1"), (NATIVE_SYNC_PROOF, "1")], NEW).into_response(),
                        _ => ([("x-rm-revision", NEW_MARKER), (NATIVE_HISTORY, "1"), (NATIVE_SYNC_PROOF, "1"),
                            (NATIVE_BASE_VERIFIED, "1")], NEW).into_response(),
                    }
                }
            }))
            .route("/api/documents/{doc}/pages/{page}/assets", get(|| async {
                ([(NATIVE_SYNC_PROOF, "1")], Json(serde_json::json!({
                    "files": [], "digests": {},
                    "nativeBasis": { "revision": NEW_MARKER, "sha256": crate::store::sha256_hex(NEW.as_bytes()) },
                })))
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig { url: format!("http://{}", listener.local_addr().unwrap()), token: String::new() };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let (dir, store) = stamped_store();
        let disk = store.page_path(STAMP_DOC, STAMP_PAGE);
        std::fs::create_dir(disk.parent().unwrap()).unwrap();
        std::fs::write(&disk, OLD).unwrap();
        let state = AppState {
            store, dbus: None, events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(), model: String::new(), templates_dir: dir.path().to_path_buf(),
        };
        let client = reqwest::Client::new();
        let key = format!("{STAMP_DOC}/{STAMP_PAGE}");
        let mut cloud = CloudState::default();
        cloud.remember_native(&key, OLD_MARKER.into(), Some(old_digest.clone()));
        cloud.pushed.insert(key.clone(), old_digest);

        for phase in [0, 1] {
            stage.store(phase, Ordering::SeqCst);
            assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
            assert!(cloud.pages_needing_revision_check.contains(&key));
            assert_eq!(cloud.revisions[&key], OLD_MARKER);
            assert_eq!(std::fs::read(&disk).unwrap(), OLD);
        }
        stage.store(2, Ordering::SeqCst);
        assert!(pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(cloud.revisions[&key], NEW_MARKER);
        assert!(!cloud.pages_needing_revision_check.contains(&key));
        assert_eq!(std::fs::read(&disk).unwrap(), NEW.as_bytes());
        server.abort();
    }

    #[tokio::test]
    async fn ordinary_uploads_keep_the_canonical_relay_digest_separate_from_local_bytes() {
        use axum::{http::{HeaderMap, StatusCode}, response::IntoResponse, routing::get, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        const BASE: &str = "current raw page";
        const CANONICAL: &str = "relay canonical serialization of first edit";
        const MERGED: &str = "relay union after second edit";
        let stage = Arc::new(AtomicUsize::new(0));
        let get_stage = stage.clone();
        let put_stage = stage.clone();
        let puts = Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = puts.clone();
        let relay = Router::new().route(
            "/api/documents/{doc}/pages/{page}/rm",
            get(move || async move {
                match get_stage.load(Ordering::SeqCst) {
                    2 => StatusCode::SERVICE_UNAVAILABLE.into_response(),
                    3 => ([("x-rm-revision", "ops:2+2"), (NATIVE_SYNC_PROOF, "1")], "restored alias").into_response(),
                    _ => ([("x-rm-revision", "ops:1+1"), (NATIVE_SYNC_PROOF, "1")], BASE).into_response(),
                }
            }).put(move |headers: HeaderMap| {
                observed.lock().unwrap().push((
                    headers[NATIVE_SYNC_PROOF].to_str().unwrap().to_owned(),
                    headers["x-base-revision"].to_str().unwrap().to_owned(),
                    headers["x-weft-native-base-sha256"].to_str().unwrap().to_owned(),
                ));
                let stage = put_stage.load(Ordering::SeqCst);
                let (revision, canonical, merged) = if stage == 2 {
                    ("ops:4+2", MERGED, true)
                } else {
                    ("ops:2+2", CANONICAL, false)
                };
                async move {
                    let ack = Json(serde_json::json!({ "revision": revision, "merged": merged,
                        "nativeSha256": crate::store::sha256_hex(canonical.as_bytes()) }));
                    if stage == 4 { ack.into_response() }
                    else { ([(NATIVE_SYNC_PROOF, "1")], ack).into_response() }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig { url: format!("http://{}", listener.local_addr().unwrap()), token: String::new() };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let (dir, store) = stamped_store();
        let disk = store.page_path(STAMP_DOC, STAMP_PAGE);
        std::fs::create_dir(disk.parent().unwrap()).unwrap();
        std::fs::write(&disk, BASE).unwrap();
        let state = AppState {
            store, dbus: None, events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(), model: String::new(), templates_dir: dir.path().to_path_buf(),
        };
        let client = reqwest::Client::new();
        let key = format!("{STAMP_DOC}/{STAMP_PAGE}");
        let mut cloud = CloudState { cloud_identity: cloud_identity(&config), ..CloudState::default() };
        let base = crate::store::sha256_hex(BASE.as_bytes());
        let canonical = crate::store::sha256_hex(CANONICAL.as_bytes());
        assert!(pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert!(cloud.native_sync_proof);
        assert_eq!(cloud.accepted_native_sha(&key, "ops:1+1"), Some(base.as_str()));

        stage.store(1, Ordering::SeqCst);
        std::fs::write(&disk, b"first local edit").unwrap();
        assert!(push_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(cloud.accepted_native_sha(&key, "ops:2+2"), Some(canonical.as_str()));
        assert_eq!(cloud.pushed[&key], crate::store::sha256_hex(b"first local edit"));

        let saved = serde_json::to_vec(&cloud).unwrap();
        let mut cloud: CloudState = serde_json::from_slice(&saved).unwrap();
        stage.store(2, Ordering::SeqCst);
        std::fs::write(&disk, b"second local edit").unwrap();
        assert!(!push_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(cloud.revisions[&key], "ops:2+2");
        assert_eq!(cloud.accepted_native_sha(&key, "ops:2+2"), Some(canonical.as_str()));
        assert_eq!(cloud.pushed[&key], crate::store::sha256_hex(b"second local edit"));

        stage.store(3, Ordering::SeqCst);
        assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert!(cloud.pages_needing_revision_check.contains(&key));
        assert_eq!(std::fs::read(&disk).unwrap(), b"second local edit");
        assert_eq!(cloud.accepted_native_sha(&key, "ops:2+2"), Some(canonical.as_str()));

        stage.store(4, Ordering::SeqCst);
        std::fs::write(&disk, b"another tablet edit").unwrap();
        assert!(!push_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(cloud.pushed[&key], crate::store::sha256_hex(b"second local edit"));
        assert_eq!(cloud.accepted_native_sha(&key, "ops:2+2"), Some(canonical.as_str()));
        assert_eq!(*puts.lock().unwrap(), vec![
            ("1".into(), "ops:1+1".into(), base),
            ("1".into(), "ops:2+2".into(), canonical.clone()),
            ("1".into(), "ops:2+2".into(), canonical),
        ]);
        assert!(!reconcile_state_identity(cloud, "new pairing").native_sync_proof);
        server.abort();
    }

    #[tokio::test]
    async fn live_assets_require_the_confirmed_native_basis_and_download_digest() {
        use axum::{extract::Query, http::{HeaderMap, StatusCode}, response::IntoResponse, routing::get, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        const MARKER: &str = "ops:3+7";
        const PAGE: &str = "older state has these exact page bytes";
        const OLD: &[u8] = b"confirmed local image";
        const NEW: &[u8] = b"new image from the same native basis";
        const FILE: &str = "photo.png";
        let mode = Arc::new(AtomicUsize::new(0));
        let catalogue_mode = mode.clone();
        let download_mode = mode.clone();
        let downloads = Arc::new(AtomicUsize::new(0));
        let asset_gets = downloads.clone();
        let page_sha = crate::store::sha256_hex(PAGE.as_bytes());
        let check_sha = page_sha.clone();
        let relay = Router::new().route(
            "/api/documents/{doc}/pages/{page}/assets",
            get(move |Query(query): Query<HashMap<String, String>>, headers: HeaderMap| {
                assert_eq!(query["live-rm-proof"], "1");
                assert_eq!(headers["x-base-revision"], MARKER);
                let mode = catalogue_mode.load(Ordering::SeqCst);
                let expected = check_sha.clone();
                async move {
                    if mode == 0 {
                        assert!(!headers.contains_key("x-weft-native-base-sha256"));
                        return (StatusCode::PRECONDITION_REQUIRED, [(NATIVE_SYNC_PROOF, "1")]).into_response();
                    }
                    assert_eq!(headers["x-weft-native-base-sha256"], expected.as_str());
                    if mode >= 4 {
                        return Json(serde_json::json!({ "files": [FILE], "digests": {
                            (FILE): crate::store::sha256_hex(OLD),
                        } })).into_response();
                    }
                    let echoed = if mode == 1 { crate::store::sha256_hex(b"different page at same marker") } else { expected };
                    ([(NATIVE_SYNC_PROOF, "1")], Json(serde_json::json!({ "files": [FILE], "digests": {
                        (FILE): crate::store::sha256_hex(NEW),
                    }, "nativeBasis": { "revision": MARKER, "sha256": echoed } }))).into_response()
                }
            }),
        ).route(
            "/api/documents/{doc}/pages/{page}/assets/photo.png",
            get(move || {
                asset_gets.fetch_add(1, Ordering::SeqCst);
                let mode = download_mode.load(Ordering::SeqCst);
                async move { if mode == 2 || mode >= 4 { OLD } else { NEW } }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig { url: format!("http://{}", listener.local_addr().unwrap()), token: String::new() };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let (dir, store) = stamped_store();
        let disk = store.page_path(STAMP_DOC, STAMP_PAGE);
        store.write_asset(STAMP_DOC, STAMP_PAGE, FILE, OLD).unwrap();
        let photo = store.xochitl_dir.join(STAMP_DOC).join(STAMP_PAGE).join(FILE);
        std::fs::write(&disk, b"independent local page edit").unwrap();
        let state = AppState {
            store, dbus: None, events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(), model: String::new(), templates_dir: dir.path().to_path_buf(),
        };
        let client = reqwest::Client::new();
        let key = format!("{STAMP_DOC}/{STAMP_PAGE}");
        let photo_key = format!("{key}/{FILE}");
        let mut cloud = CloudState::default();
        cloud.revisions.insert(key.clone(), MARKER.to_owned());
        cloud.pushed.insert(key.clone(), page_sha.clone());
        cloud.asset_digests.insert(photo_key.clone(), crate::store::sha256_hex(OLD));

        assert!(!reconcile_live_assets(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert!(cloud.native_sync_proof);
        assert!(cloud.accepted_native_sha(&key, MARKER).is_none());
        std::fs::write(&disk, PAGE).unwrap();
        for variant in 1..=2 {
            mode.store(variant, Ordering::SeqCst);
            assert!(!reconcile_live_assets(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
            assert_eq!(std::fs::read(&photo).unwrap(), OLD);
        }
        assert_eq!(downloads.load(Ordering::SeqCst), 1);
        mode.store(3, Ordering::SeqCst);
        assert!(reconcile_live_assets(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(cloud.accepted_native_sha(&key, MARKER), Some(page_sha.as_str()));
        assert_eq!(std::fs::read(&photo).unwrap(), NEW);

        mode.store(4, Ordering::SeqCst);
        assert!(!reconcile_live_assets(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(downloads.load(Ordering::SeqCst), 2);
        assert_eq!(std::fs::read(&photo).unwrap(), NEW);
        cloud.native_sync_proof = false;
        assert!(reconcile_live_assets(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(std::fs::read(&photo).unwrap(), OLD);
        server.abort();
    }

    #[tokio::test]
    async fn a_noninitial_native_pull_binds_missing_images_to_the_bytes_it_will_install() {
        use axum::{extract::Query, http::HeaderMap, routing::get, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        const OLD: &str = "the installed native page";
        const FETCHED: &str = "the newly fetched native page";
        const NEW_MARKER: &str = "ops:2+3";
        const IMAGE: &[u8] = b"exact supporting image";
        let mode = Arc::new(AtomicUsize::new(0));
        let catalogue_mode = mode.clone();
        let body_mode = mode.clone();
        let gets = Arc::new(AtomicUsize::new(0));
        let missing_gets = gets.clone();
        let relay = Router::new()
            .route("/api/documents/{doc}/pages/{page}/rm", get(|| async {
                ([(NATIVE_SYNC_PROOF, "1"), ("x-rm-revision", NEW_MARKER)], FETCHED)
            }))
            .route("/api/documents/{doc}/pages/{page}/assets", get(move |
                Query(query): Query<HashMap<String, String>>, headers: HeaderMap,
            | {
                assert_eq!(query["live-rm-proof"], "1");
                assert_eq!(headers["x-base-revision"], NEW_MARKER);
                let expected = crate::store::sha256_hex(FETCHED.as_bytes());
                assert_eq!(headers["x-weft-native-base-sha256"], expected.as_str());
                let mode = catalogue_mode.load(Ordering::SeqCst);
                async move {
                    let echoed = if mode == 0 { crate::store::sha256_hex(b"other raw page") } else { expected };
                    ([(NATIVE_SYNC_PROOF, "1")], Json(serde_json::json!({
                        "files": ["existing.png", "missing.png"],
                        "digests": { "existing.png": crate::store::sha256_hex(b"remote pixels"),
                            "missing.png": crate::store::sha256_hex(IMAGE) },
                        "nativeBasis": { "revision": NEW_MARKER, "sha256": echoed },
                    })))
                }
            }))
            .route("/api/documents/{doc}/pages/{page}/assets/missing.png", get(move || {
                missing_gets.fetch_add(1, Ordering::SeqCst);
                let mode = body_mode.load(Ordering::SeqCst);
                async move { if mode == 1 { b"wrong image".as_slice() } else { IMAGE } }
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig { url: format!("http://{}", listener.local_addr().unwrap()), token: String::new() };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let (dir, store) = stamped_store();
        let disk = store.page_path(STAMP_DOC, STAMP_PAGE);
        store.write_asset(STAMP_DOC, STAMP_PAGE, "existing.png", b"existing local image").unwrap();
        let photo_dir = store.xochitl_dir.join(STAMP_DOC).join(STAMP_PAGE);
        std::fs::write(&disk, OLD).unwrap();
        let state = AppState {
            store, dbus: None, events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(), model: String::new(), templates_dir: dir.path().to_path_buf(),
        };
        let client = reqwest::Client::new();
        let key = format!("{STAMP_DOC}/{STAMP_PAGE}");
        let mut cloud = CloudState::default();
        let old_sha = crate::store::sha256_hex(OLD.as_bytes());
        cloud.remember_native(&key, "ops:1+2".into(), Some(old_sha.clone()));
        cloud.pushed.insert(key.clone(), old_sha.clone());
        cloud.asset_digests.insert(format!("{key}/existing.png"), crate::store::sha256_hex(b"existing local image"));

        for variant in 0..=1 {
            mode.store(variant, Ordering::SeqCst);
            assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
            assert_eq!(gets.load(Ordering::SeqCst), variant);
            assert_eq!(cloud.revisions[&key], "ops:1+2");
            assert_eq!(cloud.accepted_native_sha(&key, "ops:1+2"), Some(old_sha.as_str()));
            assert!(cloud.accepted_native_sha(&key, NEW_MARKER).is_none());
            assert!(cloud.pages_needing_revision_check.contains(&key));
            assert_eq!(std::fs::read(&disk).unwrap(), OLD.as_bytes());
            assert!(!photo_dir.join("missing.png").exists());
        }

        mode.store(2, Ordering::SeqCst);
        assert!(pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(gets.load(Ordering::SeqCst), 2);
        assert_eq!(cloud.revisions[&key], NEW_MARKER);
        assert_eq!(cloud.accepted_native[&key].sha256, crate::store::sha256_hex(FETCHED.as_bytes()));
        assert_eq!(std::fs::read(&disk).unwrap(), FETCHED.as_bytes());
        assert_eq!(std::fs::read(photo_dir.join("missing.png")).unwrap(), IMAGE);
        assert_eq!(std::fs::read(photo_dir.join("existing.png")).unwrap(), b"existing local image");
        server.abort();
    }

    #[tokio::test]
    async fn an_unverified_native_head_keeps_the_page_assets_and_cursor_pending() {
        use axum::{http::{HeaderMap, HeaderValue, StatusCode}, response::IntoResponse, routing::get, Json, Router};
        use std::sync::{atomic::{AtomicUsize, Ordering}, Arc};

        let mode = Arc::new(AtomicUsize::new(0));
        let read_mode = mode.clone();
        let inventory_mode = mode.clone();
        let asset_reads = Arc::new(AtomicUsize::new(0));
        let count_assets = asset_reads.clone();
        let key = format!("{STAMP_DOC}/{STAMP_PAGE}");
        let inventory_key = key.clone();
        let relay = Router::new()
            .route("/api/changes", get(|| async {
                Json(serde_json::json!({"changes": [{"seq": 3, "doc": STAMP_DOC,
                    "page": STAMP_PAGE, "revision": "ops:0+1"}]}))
            }))
            .route("/api/revisions", get(move || {
                let key = inventory_key.clone();
                let revision = if inventory_mode.load(Ordering::Relaxed) == 4 { "ops:0+2" } else { "ops:1+3" };
                async move {
                    Json(serde_json::json!({"pages": {(&key): revision}, "assets": {(key): "photos"}}))
                }
            }))
            .route("/api/documents/{doc}/pages/{page}/rm",
                get(move || {
                    let mode = read_mode.load(Ordering::Relaxed);
                    async move {
                        if mode == 2 || mode == 4 {
                            return StatusCode::SERVICE_UNAVAILABLE.into_response();
                        }
                        let revision = match mode {
                            0 => Some("ops:0+1"),
                            1 => None,
                            _ => Some("ops:1+3"),
                        };
                        let mut headers = HeaderMap::new();
                        if let Some(revision) = revision {
                            headers.insert("x-rm-revision", HeaderValue::from_static(revision));
                        }
                        (headers, "earlier native bytes").into_response()
                    }
                }).put(|| async { Json(serde_json::json!({"revision": "ops:9+2", "merged": false})) }))
            .route("/api/documents/{doc}/pages/{page}/assets", get(move || {
                count_assets.fetch_add(1, Ordering::Relaxed);
                async { Json(serde_json::json!({"files": []})) }
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig { url: format!("http://{}", listener.local_addr().unwrap()), token: String::new() };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let (dir, store) = stamped_store();
        let disk = store.page_path(STAMP_DOC, STAMP_PAGE);
        std::fs::create_dir(disk.parent().unwrap()).unwrap();
        let local = b"newer native bytes";
        std::fs::write(&disk, local).unwrap();
        let docs = store.list_documents();
        let state = AppState {
            store, dbus: None, events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(), model: String::new(), templates_dir: dir.path().to_path_buf(),
        };
        let state_path = dir.path().join("cloud-state.json");
        let client = reqwest::Client::new();
        let local_digest = crate::store::sha256_hex(local);
        let mut cloud = CloudState { since: 2, ..CloudState::default() };
        cloud.revisions.insert(key.clone(), "ops:0+2".into());
        cloud.pushed.insert(key.clone(), local_digest.clone());

        pull_changes(&state, &client, &config, &mut cloud, &state_path).await;
        assert_eq!(cloud.since, 2);
        assert!(cloud.pages_needing_revision_check.contains(&key));
        let mut etag = None;
        // The inventory claims a newer head, but the direct read is unmarked.
        mode.store(1, Ordering::Relaxed);
        reconcile_pulls(&state, &client, &config, &mut cloud, &docs, &mut etag, true).await;
        assert_eq!(cloud.revisions[&key], "ops:0+2");
        assert_eq!(cloud.pushed[&key], local_digest);
        assert_eq!(std::fs::read(&disk).unwrap(), local);
        assert_eq!(asset_reads.load(Ordering::Relaxed), 0);

        // A transient native read failure holds assets even before any
        // missing or regressed marker has been observed in this process.
        cloud.pages_needing_revision_check.clear();
        mode.store(2, Ordering::Relaxed);
        reconcile_pulls(&state, &client, &config, &mut cloud, &docs, &mut etag, true).await;
        assert_eq!(asset_reads.load(Ordering::Relaxed), 0);
        assert!(cloud.live_assets_pending);

        // A feed failure also holds a later asset sweep whose inventory
        // still advertises the saved native head.
        cloud.pages_needing_revision_check.clear();
        mode.store(4, Ordering::Relaxed);
        pull_changes(&state, &client, &config, &mut cloud, &state_path).await;
        reconcile_pulls(&state, &client, &config, &mut cloud, &docs, &mut etag, true).await;
        assert!(cloud.pages_needing_revision_check.contains(&key));
        assert_eq!(cloud.since, 2);
        assert_eq!(asset_reads.load(Ordering::Relaxed), 0);

        // A deliberate rewind can contain older bytes under a newer head.
        mode.store(3, Ordering::Relaxed);
        reconcile_pulls(&state, &client, &config, &mut cloud, &docs, &mut etag, true).await;
        assert_eq!(cloud.revisions[&key], "ops:1+3");
        assert_eq!(std::fs::read(&disk).unwrap(), b"earlier native bytes");
        assert!(!cloud.pages_needing_revision_check.contains(&key));
        assert!(!cloud.live_assets_pending);

        // An older relay can reply with more operations but a lower snapshot.
        let last_pushed = cloud.pushed[&key].clone();
        std::fs::write(&disk, b"new local edit").unwrap();
        assert!(!push_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(cloud.revisions[&key], "ops:1+3");
        assert_eq!(cloud.pushed[&key], last_pushed);
        assert_eq!(std::fs::read(&disk).unwrap(), b"new local edit");
        assert!(cloud.pages_needing_revision_check.contains(&key));
        assert!(cloud.live_assets_pending);
        server.abort();
    }

    #[tokio::test]
    async fn divergent_legacy_page_stays_pending_after_one_conflicted_upload() {
        use axum::{http::StatusCode, routing::put, Router};
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let gets = Arc::new(AtomicUsize::new(0));
        let puts = Arc::new(AtomicUsize::new(0));
        let get_count = gets.clone();
        let put_count = puts.clone();
        let local = b"synthetic local";
        let remote = b"synthetic remote";
        let remote_rev = crate::store::sha256_hex(remote);
        let local_rev = crate::store::sha256_hex(local);
        let remote_revision = remote_rev.clone();
        let converged_revision = local_rev.clone();
        let relay = Router::new().route(
            "/api/documents/{doc}/pages/{page}/rm",
            put(move || {
                put_count.fetch_add(1, Ordering::Relaxed);
                async { StatusCode::CONFLICT }
            })
            .get(move || {
                let attempt = get_count.fetch_add(1, Ordering::Relaxed);
                let (bytes, revision) = if attempt == 0 {
                    (remote.as_slice(), remote_revision.clone())
                } else {
                    (local.as_slice(), converged_revision.clone())
                };
                async move {
                    (
                        [
                            ("content-type", "application/octet-stream".to_owned()),
                            ("x-rm-revision", revision),
                        ],
                        bytes,
                    )
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", listener.local_addr().unwrap()),
            token: String::new(),
        };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let doc = "11111111-1111-4111-a111-111111111111";
        let page = "22222222-2222-4222-a222-222222222222";
        std::fs::create_dir(dir.path().join(doc)).unwrap();
        let disk = dir.path().join(doc).join(format!("{page}.rm"));
        std::fs::write(&disk, local).unwrap();
        let state = AppState {
            store: Store::new(dir.path().to_path_buf()),
            dbus: None,
            events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(),
            model: String::new(),
            templates_dir: dir.path().to_path_buf(),
        };
        let client = reqwest::Client::new();
        let mut cloud = CloudState::default();
        let key = format!("{doc}/{page}");

        assert!(!push_page(&state, &client, &config, &mut cloud, doc, page).await);
        assert_eq!(puts.load(Ordering::Relaxed), 1);
        assert_eq!(gets.load(Ordering::Relaxed), 1);
        assert_eq!(std::fs::read(&disk).unwrap(), local);
        assert!(!cloud.revisions.contains_key(&key));
        assert!(!cloud.pushed.contains_key(&key));

        // A scheduled retry may acknowledge identical bytes without writing the file.
        assert!(push_page(&state, &client, &config, &mut cloud, doc, page).await);
        assert_eq!(puts.load(Ordering::Relaxed), 2);
        assert_eq!(gets.load(Ordering::Relaxed), 2);
        assert_eq!(cloud.revisions[&key], local_rev);
        assert_eq!(cloud.pushed[&key], local_rev);
        assert_eq!(std::fs::read(&disk).unwrap(), local);
        server.abort();
    }

    #[tokio::test]
    async fn missing_acknowledgment_leaves_page_pending_for_a_retry() {
        use axum::{extract::Request, response::IntoResponse, routing::put, Router};
        use std::sync::{Arc, Mutex};

        let captures = Arc::new(Mutex::new(Vec::new()));
        let uploads = captures.clone();
        let relay = Router::new().route(
            "/api/documents/{doc}/pages/{page}/rm",
            put(move |request: Request| {
                let uploads = uploads.clone();
                async move {
                    let base = request.headers()["x-base-revision"]
                        .to_str()
                        .unwrap()
                        .to_owned();
                    let body = axum::body::to_bytes(request.into_body(), 1024)
                        .await
                        .unwrap();
                    let mut received = uploads.lock().unwrap();
                    received.push((base, body.to_vec()));
                    if received.len() == 1 {
                        return r#"{"revision":"#.into_response();
                    }
                    axum::Json(serde_json::json!({ "revision": "ops:3+4", "merged": false }))
                        .into_response()
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", listener.local_addr().unwrap()),
            token: String::new(),
        };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let doc = "11111111-1111-4111-a111-111111111111";
        let page = "22222222-2222-4222-a222-222222222222";
        std::fs::create_dir(dir.path().join(doc)).unwrap();
        let bytes = b"local drawing data";
        std::fs::write(dir.path().join(doc).join(format!("{page}.rm")), bytes).unwrap();
        let state = AppState {
            store: Store::new(dir.path().to_path_buf()),
            dbus: None,
            events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(),
            model: String::new(),
            templates_dir: dir.path().to_path_buf(),
        };
        let client = reqwest::Client::new();
        let mut cloud = CloudState::default();
        let key = format!("{doc}/{page}");
        cloud.revisions.insert(key.clone(), "ops:1+2".into());
        assert!(!push_page(&state, &client, &config, &mut cloud, doc, page).await);
        assert_eq!(cloud.revisions[&key], "ops:1+2");
        assert!(!cloud.pushed.contains_key(&key));
        assert!(push_page(&state, &client, &config, &mut cloud, doc, page).await);
        assert_eq!(cloud.revisions[&key], "ops:3+4");
        assert!(cloud.pushed.contains_key(&key));
        assert_eq!(
            *captures.lock().unwrap(),
            vec![("ops:1+2".into(), bytes.to_vec()); 2]
        );
        server.abort();
    }

    #[tokio::test]
    async fn only_confirmed_persisted_refusals_release_the_feed_without_acking() {
        use axum::{http::StatusCode, response::IntoResponse, routing::get, Router};
        use std::sync::{atomic::{AtomicUsize, Ordering}, Arc};

        let doc = "11111111-1111-4111-a111-111111111111";
        let page = "22222222-2222-4222-a222-222222222222";
        let key = format!("{doc}/{page}");
        let local = b"offline pen edit";
        let stage = Arc::new(AtomicUsize::new(0));
        let gets = Arc::new(AtomicUsize::new(0));
        let puts = Arc::new(AtomicUsize::new(0));
        let rows = stage.clone();
        let get_head = stage.clone();
        let put_result = stage.clone();
        let get_count = gets.clone();
        let put_count = puts.clone();
        let relay = Router::new()
            .route("/api/changes", get(move || {
                let s = rows.load(Ordering::Relaxed);
                let changes = if s < 4 {
                    (1..=500).map(|seq| serde_json::json!({
                        "seq": seq, "doc": doc, "page": page,
                        "revision": if seq == 500 { "ops:2+1".to_string() } else { format!("ops:1+{seq}") }
                    })).collect::<Vec<_>>()
                } else {
                    vec![serde_json::json!({
                        "seq": 501, "doc": doc, "page": page, "revision": "ops:3+1"
                    })]
                };
                async move { axum::Json(serde_json::json!({ "changes": changes })) }
            }))
            .route(&format!("/api/documents/{doc}/pages/{page}/rm"),
                get(move || {
                    get_count.fetch_add(1, Ordering::Relaxed);
                    let s = get_head.load(Ordering::Relaxed);
                    async move {
                        match s {
                            4 => StatusCode::SERVICE_UNAVAILABLE.into_response(),
                            5 => ([("x-rm-revision", "ops:3+1")], &b"new relay ink"[..]).into_response(),
                            6 => ([("x-rm-revision", "ops:3+1")], &local[..]).into_response(),
                            _ => ([("x-rm-revision", "ops:2+1")], &b"prior relay ink"[..]).into_response(),
                        }
                    }
                }).put(move || {
                    put_count.fetch_add(1, Ordering::Relaxed);
                    let s = put_result.load(Ordering::Relaxed);
                    async move {
                        match s {
                            0 | 4 | 5 => StatusCode::SERVICE_UNAVAILABLE.into_response(),
                            1 => (StatusCode::UNPROCESSABLE_ENTITY,
                                axum::Json(serde_json::json!({
                                    "reason": "unrecognized-future-reason", "currentRevision": "ops:2+1"
                                }))).into_response(),
                            2 => (StatusCode::UNPROCESSABLE_ENTITY,
                                axum::Json(serde_json::json!({ "reason": "ambiguous-tablet-ink" }))).into_response(),
                            _ => (StatusCode::UNPROCESSABLE_ENTITY,
                                axum::Json(serde_json::json!({
                                    "reason": "unresolved-text-identity", "currentRevision": "ops:2+1"
                                }))).into_response(),
                        }
                    }
                }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", listener.local_addr().unwrap()), token: "test".into(),
        };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let state_path = dir.path().join("cloud-state.json");
        let state = AppState {
            store: Store::new(dir.path().to_path_buf()),
            dbus: None, events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(), model: String::new(), templates_dir: dir.path().to_path_buf(),
        };
        std::fs::create_dir_all(dir.path().join(doc)).unwrap();
        std::fs::write(state.store.page_path(doc, page), local).unwrap();
        let client = reqwest::Client::new();
        let mut cloud = CloudState {
            cloud_identity: "current".into(),
            revisions: [(key.clone(), "ops:1+1".into())].into(),
            ..CloudState::default()
        };
        for s in 0..3 {
            stage.store(s, Ordering::Relaxed);
            pull_changes(&state, &client, &config, &mut cloud, &state_path).await;
            assert_eq!(cloud.since, 0);
            assert!(cloud.deferred_pages.is_empty());
        }

        stage.store(3, Ordering::Relaxed);
        let obstructed = dir.path().join(".weft-tmp-cloud-state.json");
        std::fs::create_dir(&obstructed).unwrap();
        pull_changes(&state, &client, &config, &mut cloud, &state_path).await;
        assert_eq!(cloud.since, 0, "the durable cursor must wait for successful persistence");
        assert!(!state_path.exists());
        assert_eq!(gets.load(Ordering::Relaxed), 4, "one GET per 500-row attempt");
        assert_eq!(puts.load(Ordering::Relaxed), 4, "one PUT per 500-row attempt");
        std::fs::remove_dir(obstructed).unwrap();
        pull_changes(&state, &client, &config, &mut cloud, &state_path).await;
        assert_eq!(gets.load(Ordering::Relaxed), 4, "no GET for a matching receipt");
        assert_eq!(puts.load(Ordering::Relaxed), 4, "no PUT for a matching receipt");
        let mut saved: CloudState = serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
        assert_eq!(saved.since, 500);
        assert_eq!(saved.deferred_pages[&key].refusal.revision, "ops:2+1");
        assert_eq!(saved.revisions[&key], "ops:1+1");
        assert!(!saved.pushed.contains_key(&key));
        assert_eq!(std::fs::read(state.store.page_path(doc, page)).unwrap(), local);
        assert!(reconcile_state_identity(
            serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap(), "changed"
        ).deferred_pages.is_empty());

        for s in 4..=5 {
            // Restart after crossing the old rows; the new head cannot
            // borrow the old refusal if either a read or upload times out.
            stage.store(s, Ordering::Relaxed);
            pull_changes(&state, &client, &config, &mut saved, &state_path).await;
            assert_eq!(saved.since, 500, "a new revision still needs a confirmed outcome");
            assert!(save(&state_path, &mut saved));
            saved = serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
            assert_eq!(saved.deferred_pages[&key].refusal.revision, "ops:2+1");
            assert_eq!(saved.revisions[&key], "ops:1+1");
            assert!(!saved.pushed.contains_key(&key));
            assert_eq!(std::fs::read(state.store.page_path(doc, page)).unwrap(), local);
        }
        assert_eq!(gets.load(Ordering::Relaxed), 6);
        assert_eq!(puts.load(Ordering::Relaxed), 5);

        stage.store(6, Ordering::Relaxed);
        pull_changes(&state, &client, &config, &mut saved, &state_path).await;
        assert_eq!(saved.since, 501);
        assert_eq!(saved.revisions[&key], "ops:3+1");
        assert!(saved.deferred_pages.is_empty());
        server.abort();
    }

    #[tokio::test]
    async fn failed_feed_page_does_not_block_an_unrelated_page_or_advance_the_cursor() {
        use axum::{http::StatusCode, response::IntoResponse, routing::get, Router};
        use std::sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            Arc,
        };

        let doc = "11111111-1111-4111-a111-111111111111";
        let first = "22222222-2222-4222-a222-222222222222";
        let second = "33333333-3333-4333-a333-333333333333";
        let first_requests = Arc::new(AtomicUsize::new(0));
        let second_requests = Arc::new(AtomicUsize::new(0));
        let fail_first = Arc::new(AtomicBool::new(true));
        let first_hits = first_requests.clone();
        let second_hits = second_requests.clone();
        let fail = fail_first.clone();
        let relay = Router::new()
            .route(
                "/api/changes",
                get(move || async move {
                    axum::Json(serde_json::json!({ "changes": [
                    { "seq": 1, "doc": doc, "page": first, "revision": "ops:1+1" },
                    { "seq": 2, "doc": doc, "page": second, "revision": "ops:2+2" },
                    { "seq": 3, "doc": doc, "page": first, "revision": "ops:1+2" }
                ] }))
                }),
            )
            .route(
                &format!("/api/documents/{doc}/pages/{first}/rm"),
                get(move || {
                    let fail = fail.clone();
                    let hits = first_hits.clone();
                    async move {
                        hits.fetch_add(1, Ordering::Relaxed);
                        if fail.load(Ordering::Relaxed) {
                            return StatusCode::SERVICE_UNAVAILABLE.into_response();
                        }
                        ([("x-rm-revision", "ops:1+2")], "first drawing").into_response()
                    }
                }),
            )
            .route(
                &format!("/api/documents/{doc}/pages/{second}/rm"),
                get(move || {
                    let requests = second_hits.clone();
                    async move {
                        requests.fetch_add(1, Ordering::Relaxed);
                        ([("x-rm-revision", "ops:2+2")], "second drawing")
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", listener.local_addr().unwrap()),
            token: String::new(),
        };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let state = AppState {
            store: Store::new(dir.path().to_path_buf()),
            dbus: None,
            events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(),
            model: String::new(),
            templates_dir: dir.path().to_path_buf(),
        };
        let client = reqwest::Client::new();
        let mut cloud = CloudState::default();

        pull_changes(&state, &client, &config, &mut cloud, &state.store.xochitl_dir.join("cloud-state.json")).await;
        assert!(state.store.read_page(doc, first).is_none());
        assert_eq!(
            state
                .store
                .read_page(doc, second)
                .expect("later page must sync")
                .0,
            b"second drawing"
        );
        assert_eq!(cloud.since, 0);
        assert_eq!(first_requests.load(Ordering::Relaxed), 1);

        fail_first.store(false, Ordering::Relaxed);
        pull_changes(&state, &client, &config, &mut cloud, &state.store.xochitl_dir.join("cloud-state.json")).await;
        assert_eq!(
            state.store.read_page(doc, first).unwrap().0,
            b"first drawing"
        );
        assert_eq!(cloud.since, 3);
        assert_eq!(first_requests.load(Ordering::Relaxed), 2);
        assert_eq!(second_requests.load(Ordering::Relaxed), 1);
        server.abort();
    }

    #[tokio::test]
    async fn stale_pull_keeps_feed_cursor_until_the_merged_page_is_on_disk() {
        stale_pull_retries(false).await;
    }

    #[tokio::test]
    async fn stale_pull_keeps_sweep_validator_until_the_merged_page_is_on_disk() {
        stale_pull_retries(true).await;
    }

    async fn stale_pull_retries(sweep: bool) {
        use axum::{
            body::Bytes,
            extract::Query,
            http::{HeaderMap, StatusCode},
            response::IntoResponse,
            routing::get,
            Json, Router,
        };
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };

        const BASE: &[u8] = b"original drawing";
        const LOCAL: &[u8] = b"original drawing and tablet stroke";
        const REMOTE: &[u8] = b"original drawing and browser stroke";
        const MERGED: &[u8] = b"original drawing and tablet stroke and browser stroke";
        const OLD_REV: &str = "ops:1+1";
        const REMOTE_REV: &str = "ops:2+1";
        const MERGED_REV: &str = "ops:3+1";
        const OLD_ETAG: &str = "\"previous-inventory\"";
        const ETAG: &str = "\"drawing-inventory\"";

        let (_dir, store) = stamped_store();
        let key = format!("{STAMP_DOC}/{STAMP_PAGE}");
        let page_path = store.page_path(STAMP_DOC, STAMP_PAGE);
        std::fs::create_dir_all(page_path.parent().unwrap()).unwrap();
        std::fs::write(&page_path, BASE).unwrap();
        let inventory = serde_json::json!({ "pages": { (key.clone()): REMOTE_REV } });
        let local_write_pending = Arc::new(AtomicBool::new(true));
        let merged = Arc::new(AtomicBool::new(false));
        let merged_on_get = merged.clone();
        let merged_on_put = merged.clone();
        let relay = Router::new()
            .route(
                "/api/changes",
                get(|Query(query): Query<HashMap<String, u64>>| async move {
                    let changes = if query["since"] == 0 {
                        vec![serde_json::json!({
                            "seq": 1, "doc": STAMP_DOC, "page": STAMP_PAGE, "revision": REMOTE_REV,
                        })]
                    } else {
                        Vec::new()
                    };
                    Json(serde_json::json!({ "changes": changes }))
                }),
            )
            .route(
                "/api/revisions",
                get(move |headers: HeaderMap| {
                    let inventory = inventory.clone();
                    async move {
                        if headers.get("if-none-match").is_some_and(|tag| tag == ETAG) {
                            return StatusCode::NOT_MODIFIED.into_response();
                        }
                        ([("etag", ETAG)], Json(inventory)).into_response()
                    }
                }),
            )
            .route(
                "/api/documents/{doc}/pages/{page}/rm",
                get(move || {
                    // The pull reads and hashes the page before requesting it.
                    // Flush a local stroke before releasing the relay response.
                    if local_write_pending.swap(false, Ordering::SeqCst) {
                        std::fs::write(&page_path, LOCAL).unwrap();
                    }
                    let (revision, bytes) = if merged_on_get.load(Ordering::SeqCst) {
                        (MERGED_REV, MERGED)
                    } else {
                        (REMOTE_REV, REMOTE)
                    };
                    async move { ([("x-rm-revision", revision)], bytes) }
                })
                .put(move |headers: HeaderMap, body: Bytes| {
                    assert_eq!(headers["x-base-revision"], OLD_REV);
                    assert_eq!(body.as_ref(), LOCAL);
                    merged_on_put.store(true, Ordering::SeqCst);
                    async {
                        Json(serde_json::json!({ "revision": MERGED_REV, "merged": true }))
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", listener.local_addr().unwrap()),
            token: String::new(),
        };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let docs = store.list_documents();
        assert_eq!(docs[0].pages[0].id, STAMP_PAGE);
        let state_path = store.xochitl_dir.join("cloud-state.json");
        let state = AppState {
            templates_dir: store.xochitl_dir.clone(),
            store,
            dbus: None,
            events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(),
            model: String::new(),
        };
        let client = reqwest::Client::new();
        let mut cloud = CloudState::default();
        let mut etag = sweep.then(|| OLD_ETAG.to_owned());
        let original_hash = crate::store::sha256_hex(BASE);
        cloud.revisions.insert(key.clone(), OLD_REV.into());
        cloud.pushed.insert(key.clone(), original_hash.clone());

        for expected_bytes in [LOCAL, MERGED] {
            if sweep {
                reconcile_pulls(&state, &client, &config, &mut cloud, &docs, &mut etag, false).await;
            } else {
                pull_changes(&state, &client, &config, &mut cloud, &state_path).await;
                assert!(save(&state_path, &mut cloud));
                cloud = serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
            }
            let (bytes, hash) = state.store.read_page(STAMP_DOC, STAMP_PAGE).unwrap();
            assert_eq!(bytes, expected_bytes);
            if expected_bytes == LOCAL {
                assert_eq!(cloud.revisions[&key], OLD_REV);
                assert_eq!(cloud.pushed[&key], original_hash);
                assert_eq!(cloud.since, 0, "feed must keep the unwritten revision pending");
                assert_eq!(
                    etag.as_deref(),
                    sweep.then_some(OLD_ETAG),
                    "sweep must keep the unwritten revision pending"
                );
                assert!(!merged.load(Ordering::SeqCst));
            } else {
                assert_eq!(cloud.revisions[&key], MERGED_REV);
                assert_eq!(cloud.pushed[&key], hash);
                assert_eq!(cloud.since, u64::from(!sweep));
                assert_eq!(etag.as_deref(), sweep.then_some(ETAG));
                assert!(merged.load(Ordering::SeqCst));
            }
        }
        server.abort();
    }

    #[tokio::test]
    async fn ordinary_pull_retries_an_unavailable_photo_before_acknowledging_page() {
        use axum::{http::StatusCode, response::IntoResponse, routing::get, Router};
        use std::sync::atomic::{AtomicBool, Ordering};

        let unavailable = Arc::new(AtomicBool::new(true));
        let fail = unavailable.clone();
        let page_url = format!("/api/documents/{STAMP_DOC}/pages/{STAMP_PAGE}");
        let relay = Router::new()
            .route(
                &format!("{page_url}/rm"),
                get(|| async { ([("x-rm-revision", "ops:1+1")], "page with photo") }),
            )
            .route(
                &format!("{page_url}/assets"),
                get(|| async {
                    axum::Json(serde_json::json!({"files": ["photo.png", "obsolete.png"]}))
                }),
            )
            .route(
                &format!("{page_url}/assets/photo.png"),
                get(move || async move {
                    if fail.load(Ordering::Relaxed) {
                        return StatusCode::SERVICE_UNAVAILABLE.into_response();
                    }
                    "photo bytes".into_response()
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", listener.local_addr().unwrap()),
            token: String::new(),
        };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let disk = tempfile::tempdir().unwrap();
        let state = AppState {
            store: Store::new(disk.path().to_path_buf()),
            dbus: None,
            events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(),
            model: String::new(),
            templates_dir: disk.path().to_path_buf(),
        };
        let client = reqwest::Client::new();
        let mut cloud = CloudState::default();
        let key = format!("{STAMP_DOC}/{STAMP_PAGE}");
        let asset_dir = disk.path().join(STAMP_DOC).join(STAMP_PAGE);

        assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert!(state.store.read_page(STAMP_DOC, STAMP_PAGE).is_none());
        assert!(!cloud.revisions.contains_key(&key));
        assert!(!cloud.pushed.contains_key(&key));

        unavailable.store(false, Ordering::Relaxed);
        assert!(pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(
            state.store.read_page(STAMP_DOC, STAMP_PAGE).unwrap().0,
            b"page with photo"
        );
        assert_eq!(
            std::fs::read(asset_dir.join("photo.png")).unwrap(),
            b"photo bytes"
        );
        assert!(!asset_dir.join("obsolete.png").exists());
        assert_eq!(cloud.revisions[&key], "ops:1+1");
        server.abort();
    }

    #[tokio::test]
    async fn first_install_requires_the_exact_manifest_and_preserves_existing_assets() {
        use axum::{extract::Query, response::IntoResponse, routing::get, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        const URL: &str = "/api/documents/{doc}/pages/{page}";
        const NATIVE: &str = "page referencing photo";
        const EDIT: &str = "another edit of the installed page";
        const ASSET: &str = "photo.png";
        const PHOTO: &[u8] = b"confirmed photo";
        const SECOND: &str = "second.png";
        const DIRTY: &[u8] = b"independent local photo";
        const REVISION: &str = "ops:5+1";
        const LATER_REVISION: &str = "ops:6+2";
        let disk = tempfile::tempdir().unwrap();
        let path = disk.path().join(STAMP_DOC).join(STAMP_PAGE).join(ASSET);
        let retarget = path.clone();
        let step = Arc::new(AtomicUsize::new(0));
        let asset_gets = Arc::new(AtomicUsize::new(0));
        let asset_puts = Arc::new(AtomicUsize::new(0));
        let page_step = step.clone();
        let list_step = step.clone();
        let photo_step = step.clone();
        let downloads = asset_gets.clone();
        let uploads = asset_puts.clone();
        let relay = Router::new()
            .route(&format!("{URL}/rm"), get(move || {
                let step = page_step.load(Ordering::SeqCst);
                async move {
                    match step {
                        5 => ([("x-rm-revision", "ops:6+1")], EDIT),
                        6 | 7 | 9 => ([("x-rm-revision", LATER_REVISION)], NATIVE),
                        _ => ([("x-rm-revision", REVISION)], NATIVE),
                    }
                }
            }))
            .route(&format!("{URL}/assets"), get(move |Query(query): Query<HashMap<String, String>>| {
                let step = list_step.load(Ordering::SeqCst);
                async move {
                    if step == 5 {
                        assert_eq!(query.get("live-rm-proof").map(String::as_str), Some("1"));
                        return Json(serde_json::json!({ "files": [ASSET] })).into_response();
                    }
                    let current = if matches!(step, 6 | 7 | 9) { LATER_REVISION } else { REVISION };
                    assert_eq!(query.get("for-rm-revision").map(String::as_str), Some(current));
                    if step == 6 {
                        return ([("x-weft-initial-assets", "1")], Json(serde_json::json!({
                            "revision": current, "nativeSha256": crate::store::sha256_hex(NATIVE.as_bytes()),
                            "status": "unsupported", "files": [ASSET],
                        }))).into_response();
                    }
                    let revision = if step == 0 { "ops:3+1" } else { current };
                    let native = if step == 1 { EDIT } else { NATIVE };
                    let sha = crate::store::sha256_hex(if step == 8 { DIRTY } else { PHOTO });
                    let mut assets = vec![serde_json::json!({ "name": ASSET, "sha256": sha })];
                    if step == 2 { assets.push(assets[0].clone()); }
                    if step == 7 {
                        assets.push(serde_json::json!({ "name": SECOND, "sha256": sha }));
                    }
                    ([("x-weft-initial-assets", "1")], Json(serde_json::json!({
                        "revision": revision, "nativeSha256": crate::store::sha256_hex(native.as_bytes()),
                        "status": "verified", "assets": assets, "missingAssets": [],
                    }))).into_response()
                }
            }))
            .route(&format!("{URL}/assets/{ASSET}"), get(move || {
                let step = photo_step.load(Ordering::SeqCst);
                downloads.fetch_add(1, Ordering::SeqCst);
                async move { if matches!(step, 3 | 8) { DIRTY } else { PHOTO } }
            }))
            .route(&format!("{URL}/assets/{SECOND}"), get(move || {
                let link = retarget.clone();
                async move {
                    std::fs::remove_file(&link).unwrap();
                    std::os::unix::fs::symlink(format!("alternate/{ASSET}"), link).unwrap();
                    PHOTO
                }
            }))
            .route(&format!("{URL}/assets/{{name}}/replace"), axum::routing::put(move || {
                uploads.fetch_add(1, Ordering::SeqCst);
                async { axum::http::StatusCode::CONFLICT }
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig { url: format!("http://{}", listener.local_addr().unwrap()), token: String::new() };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let state = AppState {
            store: Store::new(disk.path().to_path_buf()), dbus: None, events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(), model: String::new(), templates_dir: disk.path().to_path_buf(),
        };
        let client = reqwest::Client::new();
        let mut cloud = CloudState::default();
        let key = format!("{STAMP_DOC}/{STAMP_PAGE}");
        for variant in 0..=3 {
            step.store(variant, Ordering::SeqCst);
            assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
            assert!(state.store.read_page(STAMP_DOC, STAMP_PAGE).is_none());
            assert!(!cloud.revisions.contains_key(&key));
            assert!(!path.exists());
        }
        assert_eq!(asset_gets.load(Ordering::SeqCst), 1, "only the valid wire manifest reaches the asset GET");

        step.store(4, Ordering::SeqCst);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, DIRTY).unwrap();
        assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(std::fs::read(&path).unwrap(), DIRTY);
        assert!(!cloud.revisions.contains_key(&key));
        std::fs::remove_file(&path).unwrap();
        let state_path = disk.path().join("cloud-state.json");
        cloud.cloud_identity = "test".to_owned();
        load_asset_install_intents(&state_path, &state.store, &mut cloud);
        crate::store::fail_directory_sync_once(path.parent().unwrap());
        assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(std::fs::read(&path).unwrap(), PHOTO, "rename happened before directory failure");
        let asset_key = format!("{key}/{ASSET}");
        assert!(!cloud.asset_digests.contains_key(&asset_key));
        assert!(save(&state_path, &mut cloud));
        assert!(cloud.asset_install_intents.as_ref().unwrap().proves(
            &asset_key, &crate::store::sha256_hex(PHOTO), None,
        ));

        step.store(8, Ordering::SeqCst);
        crate::store::fail_directory_sync_once(path.parent().unwrap());
        assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(std::fs::read(&path).unwrap(), PHOTO, "do not replace the proof until its predecessor is durable");
        assert_eq!(asset_gets.load(Ordering::SeqCst), 2);
        step.store(4, Ordering::SeqCst);

        // Startup also retries certification before its first push. If that
        // fails, the downloaded bytes must not look like a tablet upload.
        cloud = serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
        let journal = state_path.with_file_name("initial-asset-installs-v1");
        let inaccessible = journal.with_extension("offline");
        std::fs::rename(&journal, &inaccessible).unwrap();
        std::fs::write(&journal, b"storage unavailable").unwrap();
        load_asset_install_intents(&state_path, &state.store, &mut cloud);
        assert!(cloud.asset_install_intents_unavailable);
        push_assets(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await;
        assert_eq!(asset_puts.load(Ordering::SeqCst), 0, "an unreadable journal must hold asset uploads");
        std::fs::remove_file(&journal).unwrap();
        std::fs::rename(inaccessible, journal).unwrap();
        crate::store::fail_directory_sync_once(path.parent().unwrap());
        load_asset_install_intents(&state_path, &state.store, &mut cloud);
        assert!(!cloud.asset_install_intents_unavailable);
        assert!(!cloud.asset_digests.contains_key(&asset_key));
        push_assets(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await;
        assert_eq!(asset_puts.load(Ordering::SeqCst), 0, "startup must not echo an uncertified pull");
        let unrelated = path.with_file_name("local.png");
        std::fs::write(&unrelated, DIRTY).unwrap();
        push_assets(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await;
        assert_eq!(asset_puts.load(Ordering::SeqCst), 1, "a real local photo must still upload");
        std::fs::remove_file(unrelated).unwrap();

        // A retry that sees the exact image still needs to certify the
        // directory before it can advance the digest or install the page.
        crate::store::fail_directory_sync_once(path.parent().unwrap());
        assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert!(!cloud.asset_digests.contains_key(&asset_key));
        assert!(!cloud.revisions.contains_key(&key));
        assert!(pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(state.store.read_page(STAMP_DOC, STAMP_PAGE).unwrap().0, NATIVE.as_bytes());
        assert_eq!(cloud.revisions[&key], REVISION);
        assert_eq!(asset_gets.load(Ordering::SeqCst), 2, "the matching cached image requires no download");

        step.store(5, Ordering::SeqCst);
        std::fs::write(&path, DIRTY).unwrap();
        assert!(pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(state.store.read_page(STAMP_DOC, STAMP_PAGE).unwrap().0, EDIT.as_bytes());
        assert_eq!(std::fs::read(&path).unwrap(), DIRTY);
        assert_eq!(asset_gets.load(Ordering::SeqCst), 2);

        step.store(6, Ordering::SeqCst);
        std::fs::remove_file(state.store.page_path(STAMP_DOC, STAMP_PAGE)).unwrap();
        assert!(pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(state.store.read_page(STAMP_DOC, STAMP_PAGE).unwrap().0, NATIVE.as_bytes());
        assert_eq!(std::fs::read(&path).unwrap(), DIRTY, "unsupported native formats retain legacy behavior");
        assert_eq!(asset_gets.load(Ordering::SeqCst), 2);

        step.store(9, Ordering::SeqCst);
        std::fs::remove_file(state.store.page_path(STAMP_DOC, STAMP_PAGE)).unwrap();
        std::fs::remove_file(&path).unwrap();
        let nested = path.parent().unwrap().join("originals");
        std::fs::create_dir(&nested).unwrap();
        std::fs::write(nested.join(ASSET), PHOTO).unwrap();
        std::os::unix::fs::symlink(format!("originals/{ASSET}"), &path).unwrap();
        crate::store::fail_directory_sync_once(&nested.canonicalize().unwrap());
        assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert!(state.store.read_page(STAMP_DOC, STAMP_PAGE).is_none());
        assert!(pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(std::fs::read(&path).unwrap(), PHOTO);
        assert_eq!(asset_gets.load(Ordering::SeqCst), 2, "certify matching linked bytes without downloading");

        std::fs::remove_file(state.store.page_path(STAMP_DOC, STAMP_PAGE)).unwrap();
        std::fs::remove_file(&path).unwrap();
        let alternate = path.parent().unwrap().join("staging");
        std::fs::create_dir(&alternate).unwrap();
        std::os::unix::fs::symlink(format!("../originals/{ASSET}"), alternate.join(ASSET)).unwrap();
        std::os::unix::fs::symlink(format!("staging/{ASSET}"), &path).unwrap();
        assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert!(state.store.read_page(STAMP_DOC, STAMP_PAGE).is_none());
        assert_eq!(std::fs::read(&path).unwrap(), PHOTO, "a deferred linked asset remains intact");

        step.store(7, Ordering::SeqCst);
        std::fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink(format!("originals/{ASSET}"), &path).unwrap();
        let alternate = path.parent().unwrap().join("alternate");
        std::fs::create_dir(&alternate).unwrap();
        std::fs::write(alternate.join(ASSET), PHOTO).unwrap();
        crate::store::fail_directory_sync_once(&alternate.canonicalize().unwrap());
        // The second download replaces the first link with identical bytes.
        // Its target still needs to be flushed before the page is installed.
        assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert!(state.store.read_page(STAMP_DOC, STAMP_PAGE).is_none());
        assert_eq!(std::fs::read(path.with_file_name(SECOND)).unwrap(), PHOTO);
        assert!(pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        server.abort();
    }

    #[tokio::test]
    async fn first_page_rename_failure_keeps_the_pull_and_revision_pending_across_restart() {
        use axum::{routing::get, Json, Router};
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        const NATIVE: &str = "downloaded native page";
        const LATEST: &str = "new relay version of the page";
        let advanced = Arc::new(AtomicBool::new(false));
        let puts = Arc::new(AtomicUsize::new(0));
        let page_version = advanced.clone();
        let requests = puts.clone();
        let relay = Router::new()
            .route("/api/documents/{doc}/pages/{page}/rm", get(move || {
                let advanced = page_version.load(Ordering::SeqCst);
                async move {
                    if advanced { ([("x-rm-revision", "ops:5+1")], LATEST) }
                    else { ([("x-rm-revision", "ops:4+1")], NATIVE) }
                }
            }).put(move || {
                requests.fetch_add(1, Ordering::SeqCst);
                async { axum::http::StatusCode::SERVICE_UNAVAILABLE }
            }))
            .route("/api/documents/{doc}/pages/{page}/assets", get(|| async {
                Json(serde_json::json!({"files": []}))
            }));
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig { url: format!("http://{}", socket.local_addr().unwrap()), token: String::new() };
        let server = tokio::spawn(async move { axum::serve(socket, relay).await.unwrap() });
        let disk = tempfile::tempdir().unwrap();
        let state = AppState {
            store: Store::new(disk.path().to_path_buf()), dbus: None, events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(), model: String::new(), templates_dir: disk.path().to_path_buf(),
        };
        let state_path = disk.path().join("cloud-state.json");
        let document = disk.path().join(STAMP_DOC);
        let key = format!("{STAMP_DOC}/{STAMP_PAGE}");
        let client = reqwest::Client::new();
        let mut cloud = CloudState { cloud_identity: "paired relay".to_owned(), ..CloudState::default() };
        load_page_install_intents(&state_path, &state.store, &mut cloud);
        crate::store::fail_directory_sync_once(&document);
        assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(state.store.read_page(STAMP_DOC, STAMP_PAGE).unwrap().0, NATIVE.as_bytes());
        assert!(!cloud.revisions.contains_key(&key));
        assert!(save(&state_path, &mut cloud));

        cloud = serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
        load_page_install_intents(&state_path, &state.store, &mut cloud);
        assert!(!push_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(puts.load(Ordering::SeqCst), 0);
        crate::store::fail_directory_sync_once(&document);
        assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert!(!cloud.revisions.contains_key(&key));

        advanced.store(true, Ordering::SeqCst);
        crate::store::fail_directory_sync_once(&document);
        assert!(!pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(state.store.read_page(STAMP_DOC, STAMP_PAGE).unwrap().0, NATIVE.as_bytes(),
            "a later download must keep the predecessor while its rename is still uncertain");
        assert!(pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(state.store.read_page(STAMP_DOC, STAMP_PAGE).unwrap().0, LATEST.as_bytes());
        assert_eq!(cloud.revisions[&key], "ops:5+1");
        assert_eq!(puts.load(Ordering::SeqCst), 0);
        assert!(save(&state_path, &mut cloud));
        assert!(!cloud.page_install_intents.as_ref().unwrap().needs_retirement());
        server.abort();
    }

    #[tokio::test]
    async fn interrupted_existing_page_pull_stays_pending_after_restart() {
        use axum::{extract::RawQuery, routing::get, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        const OLD_BODY: &[u8] = b"old page still open in the editor";
        const NEW_BODY: &[u8] = b"new page received from the relay";
        const OLD_REVISION: &str = "ops:4+1";
        const NEW_REVISION: &str = "ops:5+1";
        let puts = Arc::new(AtomicUsize::new(0));
        let observed_puts = puts.clone();
        let relay = Router::new()
            .route(
                "/api/documents/{doc}/pages/{page}/rm",
                get(|| async { ([("x-rm-revision", NEW_REVISION)], NEW_BODY) }).put(
                    move |body: axum::body::Bytes| {
                        observed_puts.fetch_add(1, Ordering::SeqCst);
                        async move {
                            assert_eq!(body.as_ref(), NEW_BODY);
                            Json(serde_json::json!({"revision": NEW_REVISION, "merged": false}))
                        }
                    },
                ),
            )
            .route(
                "/api/documents/{doc}/pages/{page}/assets",
                get(|RawQuery(query): RawQuery| async move {
                    assert_eq!(query.as_deref(), Some("live-rm-proof=1"),
                        "an ordinary page retry uses the live catalogue rather than a first-install manifest");
                    Json(serde_json::json!({"files": []}))
                }),
            );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", socket.local_addr().unwrap()),
            token: "synthetic-restart-test".to_owned(),
        };
        let server = tokio::spawn(async move { axum::serve(socket, relay).await.unwrap() });
        let disk = tempfile::tempdir().unwrap();
        let state = AppState {
            store: Store::new(disk.path().to_path_buf()),
            dbus: None,
            events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(),
            model: String::new(),
            templates_dir: disk.path().to_path_buf(),
        };
        let state_path = disk.path().join("cloud-state.json");
        let key = format!("{STAMP_DOC}/{STAMP_PAGE}");
        let client = reqwest::Client::new();
        let previous = state.store.write_page(STAMP_DOC, STAMP_PAGE, "", OLD_BODY).await.unwrap();
        let mut cloud = CloudState { cloud_identity: cloud_identity(&config), ..CloudState::default() };
        cloud.revisions.insert(key.clone(), OLD_REVISION.to_owned());
        cloud.pushed.insert(key.clone(), previous);
        load_page_install_intents(&state_path, &state.store, &mut cloud);
        assert!(save(&state_path, &mut cloud));

        // Run the actual incoming write without an editor connection. Drop its
        // in-memory state before saving, at the same disk boundary as a restart
        // after page installation but before the refresh and state save.
        assert!(pull_page(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(state.store.read_page(STAMP_DOC, STAMP_PAGE).unwrap().0, NEW_BODY);
        assert_eq!(puts.load(Ordering::SeqCst), 0);
        drop(cloud);

        let mut restarted: CloudState = serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
        load_page_install_intents(&state_path, &state.store, &mut restarted);
        assert_eq!(restarted.revisions[&key], OLD_REVISION);
        let previous = crate::store::sha256_hex(OLD_BODY);
        let installed = crate::store::sha256_hex(NEW_BODY);
        let intents = restarted.page_install_intents.as_mut().unwrap();
        assert_eq!(intents.installed_page_refreshes(), [(key.clone(), Some(previous.clone()), installed.clone())]);
        let page_path = state.store.page_path(STAMP_DOC, STAMP_PAGE);
        for bytes in [OLD_BODY, b"independent tablet edit".as_slice()] {
            std::fs::write(&page_path, bytes).unwrap();
            assert!(matches!(state.store.certify_page_for_refresh(STAMP_DOC, STAMP_PAGE, Some(&previous), &installed).await,
                Err(WriteError::StaleRevision { .. })));
        }
        std::fs::write(&page_path, NEW_BODY).unwrap();
        let tree_path = disk.path().join(".tree");
        let mut tree = format!("{key}.rm").into_bytes();
        tree.extend_from_slice(&[0x00, 0x00, 0x20]);
        let hash_offset = tree.len();
        tree.extend_from_slice(&hex::decode(&previous).unwrap());
        std::fs::write(&tree_path, &tree).unwrap();
        state.store.certify_page_for_refresh(STAMP_DOC, STAMP_PAGE, Some(&previous), &installed).await.unwrap();
        tree[hash_offset..].copy_from_slice(&hex::decode(&installed).unwrap());
        assert_eq!(std::fs::read(&tree_path).unwrap(), tree);
        tree[hash_offset..].fill(0xFF);
        std::fs::write(&tree_path, &tree).unwrap();
        assert!(matches!(state.store.certify_page_for_refresh(STAMP_DOC, STAMP_PAGE, Some(&previous), &installed).await,
            Err(WriteError::Io(error)) if error.kind() == std::io::ErrorKind::WouldBlock));
        assert_eq!(std::fs::read(&tree_path).unwrap(), tree);
        intents.mark_local_page_refresh_checked(&key);
        assert!(intents.installed_page_refreshes().is_empty());
        assert!(intents.is_pending(&key));
        assert_eq!(restarted.revisions[&key], OLD_REVISION);
        // Startup pushes local edits before it attempts to pull. The relay's
        // interrupted install must still go through the pull and reload path.
        let uploaded = push_page(&state, &client, &config, &mut restarted, STAMP_DOC, STAMP_PAGE).await;
        assert_eq!(puts.load(Ordering::SeqCst), 0, "restart re-uploaded a relay-installed page before retrying its reload");
        assert!(!uploaded);
        assert!(pull_page(&state, &client, &config, &mut restarted, STAMP_DOC, STAMP_PAGE).await);
        assert_eq!(restarted.revisions[&key], NEW_REVISION);
        assert_eq!(puts.load(Ordering::SeqCst), 0);
        assert!(save(&state_path, &mut restarted));
        load_page_install_intents(&state_path, &state.store, &mut restarted);
        assert!(!restarted.page_install_intents.as_ref().unwrap().is_pending(&key));
        server.abort();
    }

    #[tokio::test]
    async fn asset_replacement_requires_a_confirmed_base_and_matching_catalogue() {
        use axum::{routing::get, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let disk = tempfile::tempdir().unwrap();
        let store = Store::new(disk.path().to_path_buf());
        let name = "photo.png";
        let local = disk.path().join(STAMP_DOC).join(STAMP_PAGE).join(name);
        store.write_asset(STAMP_DOC, STAMP_PAGE, name, b"original").unwrap();
        let downloads = Arc::new(AtomicUsize::new(0));
        let relay = Router::new().route(
            &format!("/api/documents/{STAMP_DOC}/pages/{STAMP_PAGE}/assets/{name}"),
            get({
                let local = local.clone();
                let downloads = downloads.clone();
                move || async move {
                    if downloads.fetch_add(1, Ordering::Relaxed) == 1 {
                        std::fs::write(local, b"local edit during fetch").unwrap();
                    }
                    "replacement"
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig { url: format!("http://{}", listener.local_addr().unwrap()), token: String::new() };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let client = reqwest::Client::new();
        let old = crate::store::sha256_hex(b"original");
        let current = crate::store::sha256_hex(b"replacement");
        let stale = crate::store::sha256_hex(b"different catalogue bytes");
        let mut cloud = CloudState::default();
        for (confirmed, remote, success, expected) in [
            (None, current.as_str(), true, b"original".as_slice()),
            (Some(old.as_str()), stale.as_str(), false, b"original".as_slice()),
            (Some(old.as_str()), current.as_str(), false, b"local edit during fetch".as_slice()),
        ] {
            if let Some(confirmed) = confirmed {
                cloud.asset_digests.insert(format!("{STAMP_DOC}/{STAMP_PAGE}/{name}"), confirmed.to_owned());
            }
            let result = pull_asset(
                &store, &client, &config, STAMP_DOC, STAMP_PAGE, name, None,
                AssetRefresh::VerifyExisting { remote: Some(remote), reload: false }, None, None, None, &mut cloud, None,
            ).await;
            assert_eq!(result.is_some(), success);
            assert_eq!(std::fs::read(&local).unwrap(), expected);
        }
        assert_eq!(downloads.load(Ordering::Relaxed), 2);
        assert!(!local.with_file_name(".weft-tmp-photo.png").exists());
        server.abort();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_legacy_relay_cannot_overwrite_an_asset_created_after_the_probe() {
        use axum::{body::Bytes, extract::Path, http::StatusCode, response::IntoResponse, routing::get, Router};
        use std::sync::Mutex;

        let disk = tempfile::tempdir().unwrap();
        let store = Store::new(disk.path().to_path_buf());
        store.write_asset(STAMP_DOC, STAMP_PAGE, "confirmed.png", b"updated file").unwrap();
        store.write_asset(STAMP_DOC, STAMP_PAGE, "old-state.png", b"no verified predecessor").unwrap();
        store.write_asset(STAMP_DOC, STAMP_PAGE, "remote.png", b"local conflict").unwrap();
        store.write_asset(STAMP_DOC, STAMP_PAGE, "same.png", b"already shared").unwrap();
        let dir = disk.path().join(STAMP_DOC).join(STAMP_PAGE);
        std::fs::write(dir.join(".resource"), b"new file").unwrap();
        std::os::unix::fs::symlink(".resource", dir.join("new.png")).unwrap();
        let state = AppState {
            templates_dir: disk.path().to_path_buf(),
            store,
            dbus: None,
            events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(),
            model: String::new(),
        };

        let gets = Arc::new(Mutex::new(Vec::new()));
        let received = Arc::new(Mutex::new(HashMap::from([
            ("remote.png".to_owned(), b"existing relay asset".to_vec()),
            ("same.png".to_owned(), b"already shared".to_vec()),
        ])));
        let relay = Router::new().route(
            "/api/documents/{doc}/pages/{page}/assets/{file}",
            get({
                let gets = gets.clone();
                let received = received.clone();
                move |Path((_, _, file)): Path<(String, String, String)>| {
                    let received = received.clone();
                    gets.lock().unwrap().push(file.clone());
                    async move {
                        let mut received = received.lock().unwrap();
                        if let Some(bytes) = received.get(&file) {
                            let etag = format!("\"{}\"", crate::store::sha256_hex(bytes));
                            return (StatusCode::OK, [("etag", etag)]).into_response();
                        }
                        if file == "new.png" {
                            // A competing writer creates it while this request still
                            // returns the previously observed missing status.
                            received.insert(file, b"competing relay asset".to_vec());
                        }
                        StatusCode::NOT_FOUND.into_response()
                    }
                }
            }).put({
                let received = received.clone();
                move |Path((_, _, file)): Path<(String, String, String)>, bytes: Bytes| {
                    let received = received.clone();
                    async move {
                        received.lock().unwrap().insert(file, bytes.to_vec());
                        StatusCode::OK
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig { url: format!("http://{}", listener.local_addr().unwrap()), token: String::new() };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let client = reqwest::Client::new();
        let mut cloud = CloudState::default();
        let key = |file| format!("{STAMP_DOC}/{STAMP_PAGE}/{file}");
        let old = crate::store::sha256_hex(b"confirmed file");
        cloud.asset_digests.insert(key("confirmed.png"), old.clone());
        cloud.assets.insert(key("old-state.png"), 1);

        push_assets(&state, &client, &config, &mut cloud, STAMP_DOC, STAMP_PAGE).await;
        let mut read_names = gets.lock().unwrap().clone();
        read_names.sort();
        assert_eq!(read_names, ["new.png", "old-state.png", "remote.png", "same.png"]);
        assert_eq!(received.lock().unwrap()["new.png"], b"competing relay asset");
        assert!(!received.lock().unwrap().contains_key("old-state.png"));
        assert!(!cloud.asset_digests.contains_key(&key("new.png")));
        assert_eq!(cloud.asset_digests[&key("confirmed.png")], old);
        assert!(!cloud.asset_digests.contains_key(&key("remote.png")));
        assert_eq!(cloud.asset_digests[&key("same.png")], crate::store::sha256_hex(b"already shared"));

        let remote = crate::store::sha256_hex(b"remote replacement");
        let linked = pull_asset(
            &state.store, &client, &config, STAMP_DOC, STAMP_PAGE, "new.png", None,
            AssetRefresh::VerifyExisting { remote: Some(&remote), reload: false }, None, None, None, &mut cloud, None,
        ).await;
        assert!(matches!(linked, Some((false, None))));
        assert!(std::fs::symlink_metadata(dir.join("new.png")).unwrap().is_symlink());
        assert_eq!(std::fs::read(dir.join("new.png")).unwrap(), b"new file");
        server.abort();
    }

    #[tokio::test]
    async fn recovery_sweep_keeps_same_name_assets_in_sidecar_and_never_changes_local_bytes() {
        use axum::{
            http::{HeaderMap, StatusCode},
            response::IntoResponse,
            routing::get,
            Router,
        };
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let native = b"native page already on tablet";
        let native_sha = crate::store::sha256_hex(native);
        let old = b"first image";
        let new = b"replacement image";
        let fname = "resource.png";
        let variant = Arc::new(AtomicUsize::new(1));
        let stale_asset = Arc::new(AtomicBool::new(false));
        let revision_variant = variant.clone();
        let page_variant = variant.clone();
        let asset_variant = variant.clone();
        let asset_stale = stale_asset.clone();
        let advertised_native = native_sha.clone();
        let page_hits = Arc::new(AtomicUsize::new(0));
        let pages_seen = page_hits.clone();
        let page_not_modified = Arc::new(AtomicUsize::new(0));
        let page_not_modified_seen = page_not_modified.clone();
        let key = format!("{STAMP_DOC}/{STAMP_PAGE}");
        let revision_key = key.clone();
        let relay = Router::new()
            .route("/api/changes", get(|| async {
                axum::Json(serde_json::json!({ "changes": [{
                    "seq": 10, "doc": STAMP_DOC, "page": STAMP_PAGE, "revision": "ops:3+5"
                }] }))
            }))
            .route("/api/revisions", get(move |headers: HeaderMap| {
                let v = revision_variant.load(Ordering::Relaxed);
                let tag = format!(r#""inventory-{v}""#);
                let key = revision_key.clone();
                async move {
                    assert_eq!(headers["x-weft-recovery"], "1");
                    if headers.get("if-none-match").is_some_and(|h| h == &tag) {
                        return (StatusCode::NOT_MODIFIED, "").into_response();
                    }
                    ([("etag", tag)], axum::Json(serde_json::json!({
                        "pages": { (&key): "ops:3+4" },
                        "assets": { (&key): format!("assets-{v}") },
                    }))).into_response()
                }
            }))
            .route("/api/documents/{doc}/pages/{page}/rm", get(move |headers: HeaderMap| {
                let v = page_variant.load(Ordering::Relaxed);
                let sha = advertised_native.clone();
                let page_not_modified_seen = page_not_modified_seen.clone();
                pages_seen.fetch_add(1, Ordering::Relaxed);
                async move {
                    if !headers.contains_key("x-weft-recovery") {
                        return ([("x-rm-revision", "ops:3+5")], native.as_slice()).into_response();
                    }
                    assert_eq!(headers["x-weft-recovery"], "1");
                    assert_eq!(headers["x-weft-native-sha256"].to_str().unwrap(), sha);
                    let digest = crate::store::sha256_hex(if v == 1 { old } else { new });
                    let tag = format!(r#""checkpoint-{v}""#);
                    if headers.get("if-none-match").is_some_and(|h| h == &tag) {
                        page_not_modified_seen.fetch_add(1, Ordering::Relaxed);
                        return (StatusCode::NOT_MODIFIED, "").into_response();
                    }
                    ([("etag", tag)], axum::Json(serde_json::json!({
                        "revision": if v == 3 { "ops:3+5" } else { "ops:3+4" },
                        "snapshotSeq": if v == 3 { 5 } else { 4 }, "opSeq": 3,
                        "nativeSha256": sha, "nativeBase64": null,
                        "overlay": {"shapes": [{"props":{"weftArrowLinks":[{"toId":"shape:target"}]}}]},
                        "assetRevision": format!("assets-{v}"),
                        "assets": [{"name": fname, "sha256": digest}],
                        "missingAssets": if v == 3 { vec!["missing.png"] } else { vec![] },
                    }))).into_response()
                }
            }))
            .route("/api/documents/{doc}/pages/{page}/assets", get(move || async move {
                axum::Json(serde_json::json!({"files": [fname]}))
            }))
            .route("/api/documents/{doc}/pages/{page}/assets/{name}", get(move || {
                let v = asset_variant.load(Ordering::Relaxed);
                let stale = asset_stale.load(Ordering::Relaxed);
                async move {
                    let bytes: &[u8] = if v == 1 || stale { old } else { new };
                    let hash = crate::store::sha256_hex(bytes);
                    ([("etag", format!(r#""{hash}""#))], bytes)
                }
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", listener.local_addr().unwrap()),
            token: "test-device".into(),
        };
        let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
        let disk = tempfile::tempdir().unwrap();
        let state = AppState {
            store: Store::new(disk.path().to_path_buf()),
            dbus: None,
            events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(),
            model: String::new(),
            templates_dir: disk.path().to_path_buf(),
        };
        let page = serde_json::from_value(serde_json::json!({"id": STAMP_PAGE})).unwrap();
        assert!(state.store.create_notebook(STAMP_DOC, "Recovery", "", 1234, &[page]));
        state
            .store
            .write_page(STAMP_DOC, STAMP_PAGE, "", native)
            .await
            .unwrap();
        let root = disk.path().join("recovery").join(cloud_identity(&config));
        let path = recovery::page_dir(&root, STAMP_DOC, STAMP_PAGE).unwrap();
        let native_asset = disk.path().join(STAMP_DOC).join(STAMP_PAGE).join(fname);
        let client = reqwest::Client::new();
        let mut cloud = CloudState {
            recovery_budget: Some(recovery::Budget::open(root.parent().unwrap()).unwrap()),
            recovery_root: Some(root),
            revisions: [(key.clone(), "ops:3+4".into())].into(),
            ..CloudState::default()
        };
        let docs = state.store.list_documents();
        // First backfill must capture the relay bytes without modifying or
        // acknowledging an unsent same-name local resource.
        state
            .store
            .write_asset(STAMP_DOC, STAMP_PAGE, fname, b"unsent local")
            .unwrap();
        let mut etag = None;
        reconcile_pulls(&state, &client, &config, &mut cloud, &docs, &mut etag, false).await;
        let fallback = path.join(format!("{}.asset", crate::store::sha256_hex(old)));
        assert_eq!(std::fs::read(&fallback).unwrap(), old);
        let protected = recovery::load(&path).unwrap();
        assert_eq!(protected.etag, "\"checkpoint-1\"");
        assert_eq!(
            protected.head.overlay["shapes"][0]["props"]["weftArrowLinks"][0]["toId"],
            "shape:target"
        );
        assert_eq!(
            std::fs::read(path.join(format!("{native_sha}.rm"))).unwrap(),
            native
        );
        assert_eq!(std::fs::read(&native_asset).unwrap(), b"unsent local");
        assert!(!cloud.assets.contains_key(&format!("{key}/{fname}")));

        // No new page fetch when only the sweep request revalidates.
        reconcile_pulls(&state, &client, &config, &mut cloud, &docs, &mut etag, false).await;
        assert_eq!(page_hits.load(Ordering::Relaxed), 1);

        // Valid JSON can silently lose overlay data without affecting the
        // native/asset hashes or stored validator. Simulate a restart and
        // prove that the exact manifest checksum forces a full refetch.
        let manifest_path = path.join("checkpoint.json");
        let original = std::fs::read_to_string(&manifest_path).unwrap();
        let corrupt = original.replace("shape:target", "shape:changed");
        assert_ne!(original, corrupt);
        let parsed = serde_json::from_str::<serde_json::Value>(&corrupt).unwrap();
        assert_eq!(parsed["etag"], "\"checkpoint-1\"");
        std::fs::write(&manifest_path, corrupt).unwrap();
        assert!(recovery::load(&path).is_none());
        // Reuse matching live bytes as a source but retain an independent
        // copy, so deleting or editing that live file cannot break restore.
        std::fs::remove_file(&fallback).unwrap();
        state
            .store
            .write_asset(STAMP_DOC, STAMP_PAGE, fname, old)
            .unwrap();
        cloud.protected.clear();
        cloud.pulled_asset_revisions.clear();
        etag = None;
        reconcile_pulls(&state, &client, &config, &mut cloud, &docs, &mut etag, false).await;
        assert_eq!(page_hits.load(Ordering::Relaxed), 2);
        assert_eq!(std::fs::read_to_string(&manifest_path).unwrap(), original);
        state
            .store
            .write_asset(STAMP_DOC, STAMP_PAGE, fname, b"another local edit")
            .unwrap();
        assert_eq!(std::fs::read(&fallback).unwrap(), old);
        assert!(recovery::verify_files(
            &path,
            &recovery::load(&path).unwrap()
        ));
        std::fs::remove_file(&native_asset).unwrap();
        assert!(recovery::verify_files(
            &path,
            &recovery::load(&path).unwrap()
        ));

        // Simulate recovery storage loss across a restart. A stale ETag cannot
        // mask a missing asset or a base file with the correct name but bad bytes.
        std::fs::write(&fallback, b"corrupt").unwrap();
        std::fs::write(path.join(format!("{native_sha}.rm")), b"corrupt").unwrap();
        cloud.protected.clear();
        cloud.pulled_asset_revisions.clear();
        etag = None;
        reconcile_pulls(&state, &client, &config, &mut cloud, &docs, &mut etag, false).await;
        assert_eq!(page_hits.load(Ordering::Relaxed), 3);
        assert!(!native_asset.exists());
        assert_eq!(std::fs::read(&fallback).unwrap(), old);
        assert_eq!(
            std::fs::read(path.join(format!("{native_sha}.rm"))).unwrap(),
            native
        );
        assert_eq!(cloud.protected[&key].0, "ops:3+4");

        // Same native and semantic revisions, but independently changed asset.
        variant.store(2, Ordering::Relaxed);
        stale_asset.store(true, Ordering::Relaxed);
        reconcile_pulls(&state, &client, &config, &mut cloud, &docs, &mut etag, false).await;
        assert!(!native_asset.exists());
        assert_eq!(std::fs::read(&fallback).unwrap(), old);
        assert_eq!(recovery::load(&path).unwrap().etag, "\"checkpoint-1\"");

        // Fail manifest commit after staging the replacement. The old
        // manifest still reads its original verified sidecar blob.
        stale_asset.store(false, Ordering::Relaxed);
        let blocked = path.join(".weft-tmp-checkpoint.json");
        std::fs::create_dir(&blocked).unwrap();
        reconcile_pulls(&state, &client, &config, &mut cloud, &docs, &mut etag, false).await;
        assert!(!native_asset.exists());
        assert_eq!(recovery::load(&path).unwrap().etag, "\"checkpoint-1\"");
        assert_eq!(std::fs::read(&fallback).unwrap(), old);

        let new_sidecar = path.join(format!("{}.asset", crate::store::sha256_hex(new)));
        assert!(
            !new_sidecar.exists(),
            "failed capture must retire its new budget charge"
        );

        std::fs::remove_dir(blocked).unwrap();
        // Fail after the new manifest is visible, but before its directory
        // entry is confirmed durable. Until repair, only generation 1 is protected.
        recovery::fail_next_directory_sync(&path);
        reconcile_pulls(&state, &client, &config, &mut cloud, &docs, &mut etag, false).await;
        assert_eq!(recovery::load(&path).unwrap().etag, "\"checkpoint-2\"");
        assert_eq!(cloud.protected[&key].1, "assets-1");
        assert_eq!(cloud.pulled_asset_revisions[&key], "assets-1");
        assert!(fallback.exists());
        let not_modified_before = page_not_modified.load(Ordering::Relaxed);
        // A real 304 must not acknowledge the renamed manifest if the
        // repairing fsync also fails. On the next 304 repair and acknowledge.
        recovery::fail_next_directory_sync(&path);
        reconcile_pulls(&state, &client, &config, &mut cloud, &docs, &mut etag, false).await;
        assert_eq!(
            page_not_modified.load(Ordering::Relaxed),
            not_modified_before + 1
        );
        assert_eq!(cloud.protected[&key].1, "assets-1");
        assert_eq!(cloud.pulled_asset_revisions[&key], "assets-1");
        reconcile_pulls(&state, &client, &config, &mut cloud, &docs, &mut etag, false).await;
        assert_eq!(
            page_not_modified.load(Ordering::Relaxed),
            not_modified_before + 2
        );
        assert_eq!(cloud.protected[&key].1, "assets-2");
        assert_eq!(cloud.pulled_asset_revisions[&key], "assets-2");
        let replacement = path.join(format!("{}.asset", crate::store::sha256_hex(new)));
        assert_eq!(std::fs::read(replacement).unwrap(), new);
        assert!(!native_asset.exists());
        assert_eq!(
            state.store.read_page(STAMP_DOC, STAMP_PAGE).unwrap().0,
            native
        );
        // A snapshot with a permanently missing dependency is not protected,
        // but it must not strand the device's native change-feed cursor.
        variant.store(3, Ordering::Relaxed);
        pull_changes(&state, &client, &config, &mut cloud, &state.store.xochitl_dir.join("cloud-state.json")).await;
        assert_eq!(cloud.since, 10);
        assert_eq!(cloud.revisions[&key], "ops:3+5");
        assert_eq!(recovery::load(&path).unwrap().head.revision, "ops:3+4");
        assert_eq!(cloud.protected[&key].0, "ops:3+4");

        assert!(!cloud.assets.contains_key(&format!("{key}/{fname}")));
        // Ordinary sync still downloads a missing resource and acknowledges
        // only that live install; it does not replace a present filename.
        let mut changed = Vec::new();
        pull_assets(
            &state,
            &client,
            &config,
            &mut cloud,
            STAMP_DOC,
            STAMP_PAGE,
            None,
            None,
            &mut changed,
            None,
            false,
            None,
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&native_asset).unwrap(), new);
        assert_eq!(changed.len(), 1);
        let ack = cloud.assets[&format!("{key}/{fname}")];
        state
            .store
            .write_asset(STAMP_DOC, STAMP_PAGE, fname, b"dirty")
            .unwrap();
        changed.clear();
        pull_assets(
            &state,
            &client,
            &config,
            &mut cloud,
            STAMP_DOC,
            STAMP_PAGE,
            None,
            None,
            &mut changed,
            None,
            false,
            None,
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&native_asset).unwrap(), b"dirty");
        assert!(changed.is_empty());
        assert_eq!(cloud.assets[&format!("{key}/{fname}")], ack);
        server.abort();
    }

    // F5: op-mode dedup. The cloud's op-mode revision is "ops:N", never a
    // content sha, so the daemon must dedup by the content hash it last pushed.

    #[test]
    fn op_mode_skips_when_content_unchanged() {
        // base is an op-head marker; we already pushed this exact content hash.
        assert!(should_skip_push("ops:7", Some("abc123"), "abc123"));
    }

    #[test]
    fn op_mode_pushes_when_content_changed() {
        // the tablet edited the file: on-disk sha differs from last-pushed.
        assert!(!should_skip_push("ops:7", Some("abc123"), "def456"));
    }

    #[test]
    fn op_mode_pushes_when_never_pushed() {
        // op-mode page we've never pushed (no recorded content hash) -> push.
        assert!(!should_skip_push("ops:1", None, "abc123"));
    }

    #[test]
    fn op_mode_marker_never_equals_content_sha_so_blob_check_would_loop() {
        // Regression guard: the OLD dedup compared base==local_rev. An op-head
        // marker never equals a sha, so that check ALWAYS re-pushes. Prove the
        // old predicate would loop while the new one settles on unchanged bytes.
        let base = "ops:42";
        let local = "0000000000000000000000000000000000000000000000000000000000000000";
        assert_ne!(base, local); // old check: never skips -> re-PUT every tick
        assert!(should_skip_push(base, Some(local), local)); // new check: skips
    }

    #[test]
    fn blob_mode_skips_when_revision_matches_content() {
        // legacy blob page: cloud revision IS the content sha (unchanged path).
        assert!(should_skip_push("abc123", None, "abc123"));
        // last_pushed is ignored in blob mode.
        assert!(should_skip_push("abc123", Some("stale"), "abc123"));
    }

    #[test]
    fn blob_mode_pushes_when_revision_differs() {
        assert!(!should_skip_push("abc123", None, "def456"));
    }

    #[test]
    fn empty_base_always_pushes_first_time() {
        // a page we've never synced: base is "", so it can't equal any real sha.
        assert!(!should_skip_push("", None, "abc123"));
        assert!(!is_op_mode(""));
    }

    #[test]
    fn pulled_op_mode_page_is_not_repushed() {
        // Models the pull->push seam (F5, finding 1). After pull_page writes a
        // web-authored op-mode page, it records BOTH the opaque cloud revision
        // ("ops:N") in `revisions` and the CONTENT hash of the bytes it wrote in
        // `pushed`. The immediate push trigger (the write's own page.changed
        // event, or reconcile_all) then reads back the same on-disk bytes, so
        // local_rev == pushed[key], and should_skip_push must be true — no
        // re-PUT of a file we just received.
        let mut cloud = CloudState::default();
        let key = "doc/page".to_string();
        // sha256 of the reconstructed .rm the daemon just wrote to disk.
        let written_rev = "a".repeat(64);
        // pull_page records these two on a successful write_page:
        cloud.revisions.insert(key.clone(), "ops:5".to_string()); // opaque op-head
        cloud.pushed.insert(key.clone(), written_rev.clone()); // content hash

        // Next push: read_page returns the same content hash for the unchanged
        // file. should_skip_push must skip (op-mode: last_pushed == local_rev).
        let base = cloud.revisions.get(&key).unwrap();
        let last_pushed = cloud.pushed.get(&key).map(String::as_str);
        let local_rev = &written_rev; // file unchanged since the pull
        assert!(
            should_skip_push(base, last_pushed, local_rev),
            "a just-pulled op-mode page must not be re-PUT",
        );

        // Regression guard: if pull_page had NOT recorded the content hash
        // (the bug), pushed[key] would be absent and the push would fire.
        cloud.pushed.remove(&key);
        let last_pushed_missing = cloud.pushed.get(&key).map(String::as_str);
        assert!(
            !should_skip_push(base, last_pushed_missing, local_rev),
            "without the recorded hash the daemon would spuriously re-PUT",
        );
    }

    #[test]
    fn compares_known_operation_and_snapshot_sequences_independently() {
        let legacy = "a".repeat(64);
        assert!(regressed_revision(Some("ops:9+5"), "ops:10+4"));
        assert!(regressed_revision(Some("ops:9+5"), "ops:8+6"));
        assert!(regressed_revision(Some("ops:9+5"), "ops:9"));
        assert!(regressed_revision(Some("ops:9+5"), &legacy));
        assert!(regressed_revision(Some("ops:9"), "ops:8"));
        assert!(!regressed_revision(Some("ops:9"), "ops:9+1"));
        assert!(!regressed_revision(Some("ops:9+5"), "ops:10+5"));
        assert!(!regressed_revision(Some(&legacy), "ops:0+1"));
    }

    #[test]
    fn is_op_mode_only_for_ops_marker() {
        assert!(is_op_mode("ops:0"));
        assert!(is_op_mode("ops:12345"));
        // the snapshot-aware marker (ops:<opSeq>+<snapSeq>) is still op-mode
        assert!(is_op_mode("ops:0+7"));
        assert!(!is_op_mode(""));
        assert!(!is_op_mode("deadbeef"));
    }

    // The reconcile sweep's pull decision (weft-cal15 healing): absolute
    // cloud-state compare, independent of the change feed cursor.

    #[test]
    fn sweep_pulls_when_cloud_marker_differs() {
        assert!(needs_pull(Some("ops:0+1"), "ops:0+3"));
        assert!(needs_pull(Some("ops:2+1"), "ops:3+1"));
        // a blob page whose sha moved
        assert!(needs_pull(Some("aaa"), "bbb"));
    }

    #[test]
    fn sweep_skips_when_in_sync() {
        assert!(!needs_pull(Some("ops:0+3"), "ops:0+3"));
        assert!(!needs_pull(Some("abc"), "abc"));
    }

    #[test]
    fn sweep_pulls_pages_the_daemon_never_tracked() {
        // cloud has real content, daemon remembers nothing -> pull
        assert!(needs_pull(None, "ops:0+1"));
    }

    #[test]
    fn unpushed_local_guard_semantics() {
        // fresh file the daemon never synced: UNPUSHED (a fresh install's
        // existing notes must reach the cloud before any pull can write)
        assert!(has_unpushed_local("abc", None));
        // file differs from the last pushed/pulled content: UNPUSHED
        assert!(has_unpushed_local("abc", Some("def")));
        // file is exactly what we pushed/pulled: safe to overwrite
        assert!(!has_unpushed_local("abc", Some("abc")));
        // no file on disk: nothing to protect
        assert!(!has_unpushed_local("", None));
    }

    #[test]
    fn sweep_never_pulls_empty_cloud_revisions() {
        assert!(!needs_pull(None, ""));
        assert!(!needs_pull(Some("abc"), ""));
    }

    #[test]
    fn snapshot_only_edit_changes_the_marker() {
        // THE weft-cal15 regression, daemon side: a device-text web edit
        // publishes a snapshot with zero ops. Under the old op-head-only
        // marker both sides read "ops:0" and the change was skipped forever.
        // The snapshot-aware marker differs, so the daemon pulls.
        let remembered = "ops:0+85";
        let after_text_edit = "ops:0+91";
        assert!(needs_pull(Some(remembered), after_text_edit));
    }

    fn state_with_data(identity: &str) -> CloudState {
        let mut s = CloudState {
            cloud_identity: identity.to_string(),
            ..CloudState::default()
        };
        s.revisions.insert("d/p".into(), "rev1".into());
        s.pushed.insert("d/p".into(), "hash1".into());
        s.since = 42;
        s
    }

    #[test]
    fn same_identity_keeps_state() {
        let s = reconcile_state_identity(state_with_data("id-A"), "id-A");
        assert_eq!(s.revisions.len(), 1);
        assert_eq!(s.pushed.len(), 1);
        assert_eq!(s.since, 42);
    }

    #[test]
    fn changed_identity_resets_state_for_full_repush() {
        // the E29 field bug: repointing cloud.json must NOT keep the old
        // cloud's dedup maps (they suppress every push to the new cloud)
        let s = reconcile_state_identity(state_with_data("id-A"), "id-B");
        assert!(s.revisions.is_empty());
        assert!(s.pushed.is_empty());
        assert_eq!(s.since, 0);
        assert_eq!(s.cloud_identity, "id-B");
    }

    #[test]
    fn pre_identity_state_files_are_reset() {
        // old state files have no identity field (deserializes to ""): reset,
        // since we cannot know which cloud they were built against
        let s = reconcile_state_identity(state_with_data(""), "id-A");
        assert!(s.revisions.is_empty());
        assert_eq!(s.cloud_identity, "id-A");
    }

    #[test]
    fn identity_differs_per_url_and_token() {
        let a = cloud_identity(&CloudConfig {
            url: "http://a".into(),
            token: "t1".into(),
        });
        let b = cloud_identity(&CloudConfig {
            url: "http://b".into(),
            token: "t1".into(),
        });
        let c = cloud_identity(&CloudConfig {
            url: "http://a".into(),
            token: "t2".into(),
        });
        assert_ne!(a, b);
        assert_ne!(a, c);
        // and it is a hash, not the raw token
        assert!(!a.contains("t1"));
    }
}

#[cfg(test)]
mod exclusion_tests {
    use super::*;
    use crate::store::DocEntry;

    fn doc(id: &str, parent: &str, kind: &str) -> DocEntry {
        DocEntry {
            id: id.into(),
            name: id.into(),
            parent: parent.into(),
            kind: kind.into(),
            pages: vec![],
            pdf_page_map_verified: None,
            orientation: None,
            native_deleted_pages: vec![],
            last_modified: None,
            created_time: None,
            last_opened: None,
            last_opened_page: None,
            cover_page: None,
            zoom: None,
        }
    }

    #[test]
    fn folder_exclusion_covers_descendants_transitively() {
        let docs = vec![
            doc("F", "", "folder"),
            doc("sub", "F", "folder"),
            doc("deep", "sub", "notebook"),
            doc("top", "", "notebook"),
        ];
        let raw = ["F".to_string()].into_iter().collect();
        let ex = expand_exclusions(&docs, &raw);
        assert!(ex.contains("F") && ex.contains("sub") && ex.contains("deep"));
        assert!(!ex.contains("top"));
    }

    #[test]
    fn direct_doc_exclusion_touches_only_that_doc() {
        let docs = vec![doc("a", "", "notebook"), doc("b", "", "notebook")];
        let raw = ["a".to_string()].into_iter().collect();
        let ex = expand_exclusions(&docs, &raw);
        assert_eq!(ex.len(), 1);
        assert!(ex.contains("a"));
    }

    #[test]
    fn parent_cycles_terminate() {
        // corrupt tree: A -> B -> A; must not hang, and an exclusion inside
        // the cycle still catches both
        let docs = vec![doc("A", "B", "folder"), doc("B", "A", "folder")];
        let raw = ["A".to_string()].into_iter().collect();
        let ex = expand_exclusions(&docs, &raw);
        assert!(ex.contains("A") && ex.contains("B"));
    }

    fn opened(id: &str, at: Option<u64>) -> DocEntry {
        let mut d = doc(id, "", "pdf");
        d.last_opened = at;
        d
    }

    #[test]
    fn sources_push_hottest_first_never_opened_last_folders_skipped() {
        let docs = vec![
            opened("cold", Some(100)),
            opened("never", None),
            opened("hot", Some(9_000)),
            doc("shelf", "", "folder"),
            opened("warm", Some(5_000)),
        ];
        assert_eq!(
            source_push_order(&docs),
            vec!["hot", "warm", "cold", "never"]
        );
    }

    #[test]
    fn sources_order_is_deterministic_on_ties() {
        let docs = vec![opened("b", None), opened("a", None)];
        assert_eq!(source_push_order(&docs), vec!["a", "b"]);
    }

    #[test]
    fn budget_fit_check_treats_none_as_unlimited() {
        assert!(fits_sources_budget(1_000_000, &None)); // unknown/unlimited: attempt
        assert!(fits_sources_budget(500, &Some(500))); // exactly fits
        assert!(fits_sources_budget(499, &Some(500)));
        assert!(!fits_sources_budget(501, &Some(500))); // over the remaining room
        assert!(!fits_sources_budget(1, &Some(0))); // budget exhausted
    }

    #[test]
    fn sources_quota_detection_is_class_specific() {
        let sources = serde_json::json!({"error":"storage quota exceeded","reason":"quota","class":"sources"});
        let created = serde_json::json!({"error":"storage quota exceeded","reason":"quota","class":"created"});
        let capacity = serde_json::json!({"error":"at capacity","reason":"capacity"});
        assert!(is_sources_quota_full(507, &sources));
        assert!(!is_sources_quota_full(507, &created)); // created 507 ≠ stop sources
        assert!(!is_sources_quota_full(507, &capacity)); // capacity ≠ sources budget
        assert!(!is_sources_quota_full(403, &sources)); // exclusion backstop ≠ quota
        assert!(!is_sources_quota_full(507, &serde_json::Value::Null)); // unparsable body
    }
}
