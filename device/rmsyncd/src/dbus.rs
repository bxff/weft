//! Tablet editor D-Bus compatibility, including nested types in signal bodies.

mod current;
#[cfg(test)]
mod tests;

use std::sync::Arc;
use std::time::Duration;
use std::{fs, io, path::Path};
use tokio::sync::Mutex;
use zbus::{connection::Builder, interface};

const SERVICE: &str = "no.remarkable.sync";
const PATH: &str = "/Synchronizer";
const STOCK_INTERFACE: &str = "no.remarkable.sync.Synchronizer";
type ExecuteRequest = (Vec<String>, Vec<String>, Vec<String>, bool);
type EntryId = (Vec<u8>,);
type Paths = (Vec<Vec<u8>>,);

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) enum StockControl {
    ReleaseEntryLock(EntryId),
    AbortAndCleanup,
    DiskSpace(i64),
    Network(bool),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Profile {
    Legacy,
    Current,
}

impl Profile {
    /// Match the stock service's advertised contract. Qt's advertised types
    /// identify the interface family. The implementations below use their
    /// corresponding wire types, some of which have additional nesting.
    fn from_stock_interface(stock: &[u8]) -> Option<Self> {
        const OPEN: &[u8] = b"<interface";
        const CLOSE: &[u8] = b"</interface>";
        let mut profile = None;
        for mut remaining in stock.split(|&byte| byte == 0) {
            while let Some(start) = remaining
                .windows(OPEN.len())
                .position(|bytes| bytes == OPEN)
            {
                let interface = &remaining[start..];
                let Some(close) = interface
                    .windows(CLOSE.len())
                    .position(|bytes| bytes == CLOSE)
                else {
                    break;
                };
                let (element, rest) = interface.split_at(close + CLOSE.len());
                remaining = &interface[OPEN.len()..];
                let Ok(xml) = std::str::from_utf8(element) else {
                    continue;
                };
                let Ok(parsed) = roxmltree::Document::parse(xml) else {
                    continue;
                };
                remaining = rest;
                let node = parsed.root_element();
                if !node.has_tag_name("interface")
                    || node.attribute("name") != Some(STOCK_INTERFACE)
                {
                    continue;
                }
                let detected = Self::from_interface(node)?;
                if profile.is_some_and(|previous| detected != previous) {
                    return None;
                }
                profile = Some(detected);
            }
        }
        profile
    }

    fn from_interface(node: roxmltree::Node<'_, '_>) -> Option<Self> {
        let has = |kind, name, types: &[&str]| member_matches(node, kind, name, types);
        let compatible_reload = has("signal", "documentFinished", &["(ay)", "a(ay)", "a(ay)"])
            || has("signal", "documentFinished", &["(ay)", "(aay)", "(aay)"]);
        if !compatible_reload {
            return None;
        }
        if has("method", "execute", &["(asasasb)"])
            && has("method", "releaseEntryLock", &["(ay)"])
            && (has("method", "authTokenChanged", &["(bay(is))"])
                || has("method", "authTokenChanged", &["(bay((i)s))"]))
            && has("method", "networkAvailabilityChanged", &["b"])
            && has("method", "setProtocolFlag", &["u"])
            && has("method", "setAvailableDiskSpace", &["x"])
            && has("method", "requestAbortAndCleanup", &[])
            && has("signal", "syncStatusChanged", &["(i)", "s"])
            && has("signal", "syncProgressChanged", &["(iidiibi)"])
            && has("signal", "documentProgress", &["(ay)", "d", "(i)"])
            && (has("signal", "pathsDeleted", &["a(ay)"])
                || has("signal", "pathsDeleted", &["(aay)"]))
            && has("signal", "inactiveEntriesChanged", &["a(ay)"])
            && has("signal", "entryFailed", &["(ay)"])
            && has("signal", "updateRequired", &[])
            && has("signal", "requestTokenRefresh", &[])
        {
            return Some(Self::Current);
        }
        if has("method", "execute", &["s", "(asasasb)"])
            && has("method", "releaseEntryLock", &["s"])
            && has("signal", "isSyncingChanged", &["b"])
        {
            return Some(Self::Legacy);
        }
        None
    }

    pub fn detect(stock_path: &Path) -> io::Result<Self> {
        let stock = fs::read(stock_path).map_err(|error| {
            io::Error::other(format!("cannot read stock sync service: {error}"))
        })?;
        Self::from_stock_interface(&stock)
            .ok_or_else(|| io::Error::other("unrecognized stock sync D-Bus interface"))
    }

    pub fn preflight_receipt(self) -> &'static str {
        match self {
            Self::Current => "weft-dbus-profile=current",
            Self::Legacy => "weft-dbus-profile=legacy",
        }
    }
}

fn member_matches(node: roxmltree::Node<'_, '_>, kind: &str, name: &str, types: &[&str]) -> bool {
    let mut members = node
        .children()
        .filter(|child| child.has_tag_name(kind) && child.attribute("name") == Some(name));
    let Some(member) = members.next() else {
        return false;
    };
    let direction = if kind == "method" { "in" } else { "out" };
    members.next().is_none()
        && member
            .children()
            .filter(|arg| arg.has_tag_name("arg"))
            .map(|arg| {
                (
                    arg.attribute("direction").unwrap_or(direction),
                    arg.attribute("type"),
                )
            })
            .eq(types.iter().map(|signature| (direction, Some(*signature))))
}

#[derive(Clone)]
pub struct Bus {
    conn: Arc<zbus::Connection>,
    profile: Profile,
}

impl Bus {
    pub fn connection(&self) -> &zbus::Connection {
        &self.conn
    }
}

pub struct Synchronizer {
    conn: Option<Arc<zbus::Connection>>,
    pending_doc_id: Arc<Mutex<Option<String>>>,
    pending_paths: Arc<Mutex<Vec<String>>>,
}

fn uuid_to_bytes(uuid: &str) -> Vec<u8> {
    uuid.as_bytes().to_vec()
}

#[interface(name = "no.remarkable.sync.Synchronizer")]
impl Synchronizer {
    #[zbus(name = "setProtocolFlag")]
    fn set_protocol_flag(&mut self, flag: u32) {
        eprintln!("dbus <- setProtocolFlag({flag})");
    }

    #[zbus(name = "releaseEntryLock")]
    fn release_entry_lock(&mut self, id: &str) {
        eprintln!("dbus <- releaseEntryLock({id})");
    }

    #[zbus(name = "requestAbortAndCleanup")]
    fn request_abort_and_cleanup(&mut self) {
        eprintln!("dbus <- requestAbortAndCleanup()");
    }

    #[zbus(name = "clearConnectionCache")]
    fn clear_connection_cache(&mut self) {
        eprintln!("dbus <- clearConnectionCache()");
    }

    #[zbus(name = "setAvailableDiskSpace")]
    fn set_available_disk_space(&mut self, available: i64) {
        eprintln!("dbus <- setAvailableDiskSpace({available})");
    }

    /// Called by xochitl when it wants a sync pass.
    #[zbus(name = "execute")]
    fn execute(&mut self, base_path: &str, _request: ExecuteRequest) {
        eprintln!("dbus <- execute({base_path})");
        if let Some(conn) = &self.conn {
            let conn = conn.clone();
            let pending = self.pending_doc_id.clone();
            let paths_arc = self.pending_paths.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let doc_id = pending.lock().await.take();
                if let Some(doc_id) = doc_id {
                    let paths = paths_arc.lock().await.clone();
                    if let Err(e) = emit_full_sync_sequence(&conn, &doc_id, &paths).await {
                        eprintln!("dbus x execute emit error: {e}");
                    }
                } else {
                    let _ = emit_empty_sync(&conn).await;
                }
            });
        }
    }

    /// External reload trigger from the cloud pull-apply paths (cloud.rs).
    #[zbus(name = "triggerReload")]
    fn trigger_reload(&mut self, doc_id: &str, changed_paths: Vec<String>) {
        eprintln!("dbus <- triggerReload({doc_id}, {changed_paths:?})");
        {
            let pending = self.pending_doc_id.clone();
            let paths_arc = self.pending_paths.clone();
            let doc = doc_id.to_string();
            let paths = changed_paths.clone();
            tokio::spawn(async move {
                *pending.lock().await = Some(doc);
                *paths_arc.lock().await = paths;
            });
        }
        if let Some(conn) = &self.conn {
            let conn = conn.clone();
            let doc_id = doc_id.to_string();
            tokio::spawn(async move {
                if let Err(e) = emit_full_sync_sequence(&conn, &doc_id, &changed_paths).await {
                    eprintln!("dbus x triggerReload emit error: {e}");
                }
            });
        }
    }

    // Signal declarations: required for Qt introspection-based signal wiring.

    #[zbus(signal, name = "failed")]
    async fn failed(ctxt: &zbus::SignalContext<'_>, message: &str) -> zbus::Result<()>;

    #[zbus(signal, name = "unauthorized")]
    async fn unauthorized(ctxt: &zbus::SignalContext<'_>) -> zbus::Result<()>;

    #[zbus(signal, name = "updateRequired")]
    async fn update_required(ctxt: &zbus::SignalContext<'_>) -> zbus::Result<()>;

    #[zbus(signal, name = "finished")]
    async fn finished(ctxt: &zbus::SignalContext<'_>, info: (bool, bool)) -> zbus::Result<()>;

    #[zbus(signal, name = "isSyncingChanged")]
    async fn is_syncing_changed(ctxt: &zbus::SignalContext<'_>, syncing: bool) -> zbus::Result<()>;

    #[zbus(signal, name = "documentProgress")]
    async fn document_progress(
        ctxt: &zbus::SignalContext<'_>,
        id: &str,
        progress: f64,
        upload: i32,
    ) -> zbus::Result<()>;

    /// Wire signature: (ay)(aay)(aay); do not change.
    #[zbus(signal, name = "documentFinished")]
    async fn document_finished(
        ctxt: &zbus::SignalContext<'_>,
        id: EntryId,
        paths: Paths,
        deleted_paths: Paths,
    ) -> zbus::Result<()>;

    #[zbus(signal, name = "pathsDeleted")]
    async fn paths_deleted(ctxt: &zbus::SignalContext<'_>, paths: Paths) -> zbus::Result<()>;

    #[zbus(signal, name = "syncProgressChanged")]
    async fn sync_progress_changed(
        ctxt: &zbus::SignalContext<'_>,
        stats: (i32, i32, f64, i32, i32, i32),
    ) -> zbus::Result<()>;

    #[zbus(signal, name = "entryFailed")]
    async fn entry_failed(ctxt: &zbus::SignalContext<'_>, entry_id: &str) -> zbus::Result<()>;

    #[zbus(signal, name = "inactiveEntriesChanged")]
    async fn inactive_entries_changed(
        ctxt: &zbus::SignalContext<'_>,
        inactive_entries: Vec<String>,
    ) -> zbus::Result<()>;
}

/// Claim the editor's sync service with the interface for this firmware.
pub async fn start(profile: Profile) -> zbus::Result<Bus> {
    let bus = start_on(Builder::system()?, profile).await?;
    eprintln!("dbus: claimed {SERVICE} with {:?} profile", bus.profile);
    Ok(bus)
}

#[cfg(target_os = "linux")]
pub(crate) async fn start_paired(peer: Arc<crate::paired::Peer>) -> zbus::Result<Bus> {
    start_current(
        Builder::system()?.name(SERVICE)?,
        current::Synchronizer { peer: Some(peer) },
    ).await
}

async fn start_current(builder: Builder<'_>, service: current::Synchronizer) -> zbus::Result<Bus> {
    let conn = builder.serve_at(PATH, service)?.build().await?;
    Ok(Bus { conn: Arc::new(conn), profile: Profile::Current })
}

async fn start_on(builder: Builder<'_>, profile: Profile) -> zbus::Result<Bus> {
    let builder = builder.name(SERVICE)?;
    if profile == Profile::Current {
        return start_current(builder, current::Synchronizer::default()).await;
    }

    let sync = Synchronizer {
        conn: None,
        pending_doc_id: Arc::new(Mutex::new(None)),
        pending_paths: Arc::new(Mutex::new(vec![])),
    };
    let conn = builder.serve_at(PATH, sync)?.build().await?;
    let conn = Arc::new(conn);
    {
        let iface = conn
            .object_server()
            .interface::<_, Synchronizer>(PATH)
            .await?;
        iface.get_mut().await.conn = Some(conn.clone());
    }
    Ok(Bus { conn, profile })
}

/// Trigger a document reload (called by the cloud loop after it writes
/// pulled pages / metadata so an open doc repaints).
pub async fn trigger_reload(bus: &Bus, doc_id: &str, changed_paths: &[String]) -> bool {
    let result = match bus.profile {
        Profile::Legacy => emit_full_sync_sequence(bus.connection(), doc_id, changed_paths).await,
        Profile::Current => current::emit_reload(bus.connection(), doc_id, changed_paths).await,
    };
    if let Err(e) = result {
        eprintln!("dbus x reload emit error: {e}");
        return false;
    }
    true
}

/// Reload sequence used by older editor versions.
async fn emit_full_sync_sequence(
    conn: &zbus::Connection,
    doc_id: &str,
    changed_paths: &[String],
) -> zbus::Result<()> {
    let iface = conn
        .object_server()
        .interface::<_, Synchronizer>(PATH)
        .await?;
    let ctxt = iface.signal_context();

    Synchronizer::is_syncing_changed(ctxt, true).await?;
    Synchronizer::sync_progress_changed(ctxt, (1, 0, 0.0, 0, 0, 1)).await?;
    Synchronizer::is_syncing_changed(ctxt, true).await?;
    Synchronizer::sync_progress_changed(ctxt, (1, 0, 0.0, 0, 0, 2)).await?;
    Synchronizer::is_syncing_changed(ctxt, true).await?;
    Synchronizer::sync_progress_changed(ctxt, (1, 0, 0.0, 0, 0, 3)).await?;
    Synchronizer::is_syncing_changed(ctxt, true).await?;
    Synchronizer::sync_progress_changed(ctxt, (1, 0, 0.0, 0, 0, 4)).await?;
    Synchronizer::sync_progress_changed(ctxt, (1, 0, 1.0, 1, 0, 4)).await?;
    tokio::time::sleep(Duration::from_millis(50)).await;

    let id_bytes: (Vec<u8>,) = (uuid_to_bytes(doc_id),);
    let mut path_list: Vec<Vec<u8>> = vec![uuid_to_bytes(doc_id)];
    for p in changed_paths {
        path_list.push(p.as_bytes().to_vec());
    }
    let paths_arg: (Vec<Vec<u8>>,) = (path_list,);
    let empty: (Vec<Vec<u8>>,) = (vec![],);

    Synchronizer::document_finished(ctxt, id_bytes, paths_arg, empty.clone()).await?;
    eprintln!("dbus -> documentFinished({doc_id}, {changed_paths:?})");

    Synchronizer::sync_progress_changed(ctxt, (1, 0, 1.0, 1, 1, 4)).await?;
    Synchronizer::is_syncing_changed(ctxt, true).await?;
    tokio::time::sleep(Duration::from_millis(50)).await;
    Synchronizer::is_syncing_changed(ctxt, false).await?;
    Synchronizer::sync_progress_changed(ctxt, (1, 0, 1.0, 1, 1, 0)).await?;
    Synchronizer::finished(ctxt, (true, false)).await?;
    Synchronizer::is_syncing_changed(ctxt, false).await?;
    Synchronizer::paths_deleted(ctxt, empty).await?;
    Ok(())
}

async fn emit_empty_sync(conn: &zbus::Connection) -> zbus::Result<()> {
    let iface = conn
        .object_server()
        .interface::<_, Synchronizer>(PATH)
        .await?;
    let ctxt = iface.signal_context();
    let empty: (Vec<Vec<u8>>,) = (vec![],);
    Synchronizer::is_syncing_changed(ctxt, true).await?;
    Synchronizer::is_syncing_changed(ctxt, false).await?;
    Synchronizer::finished(ctxt, (true, false)).await?;
    Synchronizer::paths_deleted(ctxt, empty).await?;
    Ok(())
}
