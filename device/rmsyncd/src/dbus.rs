//! Tablet editor D-Bus compatibility, including nested types in signal bodies.

mod current;
#[cfg(test)]
pub(crate) mod tests;

use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use std::{fs, io, path::Path};
use zbus::{
    connection::Builder,
    interface,
    object_server::{DispatchResult, Interface, SignalContext},
};

const SERVICE: &str = "no.remarkable.sync";
const PATH: &str = "/Synchronizer";
const STOCK_INTERFACE: &str = "no.remarkable.sync.Synchronizer";
// Exact original RM1 3.30.0.119 rm-sync. Its Qt metadata advertises an
// extra integer, but the actual native serializer still sends (asasasb).
// Permit the exact build only in native experimental Weft-only runtime;
// installer and paired mode remain blocked until native signed qualification.
const RM1_3300119_EXECUTE_XML_DRIFT: &str =
    "4fd7ce01da760cac730dd64fe8c1256471e01fe4a410da9af8572503b82483f8";

fn verified_execute_xml_drift(digest: &str) -> bool {
    digest == RM1_3300119_EXECUTE_XML_DRIFT
}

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
    CurrentMetadataDrift,
}

impl Profile {
    /// Match the stock service's advertised contract. Qt's advertised types
    /// identify the interface family. The implementations below use their
    /// corresponding wire types, some of which have additional nesting.
    fn from_stock_interface(stock: &[u8]) -> Option<Self> {
        const OPEN: &[u8] = b"<interface";
        const CLOSE: &[u8] = b"</interface>";
        let verified_xml_drift = verified_execute_xml_drift(&hex::encode(Sha256::digest(stock)));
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
                let detected = Self::from_interface(node, verified_xml_drift)?;
                if profile.is_some_and(|previous| detected != previous) {
                    return None;
                }
                profile = Some(detected);
            }
        }
        profile
    }

    fn from_interface(node: roxmltree::Node<'_, '_>, verified_xml_drift: bool) -> Option<Self> {
        let has = |kind, name, types: &[&str]| member_matches(node, kind, name, types);
        let compatible_reload = has("signal", "documentFinished", &["(ay)", "a(ay)", "a(ay)"])
            || has("signal", "documentFinished", &["(ay)", "(aay)", "(aay)"]);
        if !compatible_reload {
            return None;
        }
        let execute = if has("method", "execute", &["(asasasb)"]) {
            Some(Self::Current)
        } else if verified_xml_drift && has("method", "execute", &["(asasasbi)"]) {
            Some(Self::CurrentMetadataDrift)
        } else {
            None
        };
        if execute.is_some()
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
            return execute;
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

    pub fn paired_supported(self) -> bool {
        self == Self::Current
    }

    pub fn preflight_receipt(self) -> &'static str {
        match self {
            Self::Current => "weft-dbus-profile=current",
            Self::Legacy => "weft-dbus-profile=legacy",
            // Neither the existing installer nor paired preflight accepts
            // this diagnostic receipt. Do not turn ABI evidence into deployment.
            Self::CurrentMetadataDrift => "weft-dbus-profile=current-metadata-drift",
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
    conn: zbus::Connection,
    profile: Profile,
}

impl Bus {
    pub fn connection(&self) -> &zbus::Connection {
        &self.conn
    }
}

type PendingReload = Option<(String, Vec<String>)>;

#[derive(Default)]
pub struct Synchronizer {
    pending: Arc<Mutex<PendingReload>>,
}

#[interface(name = "no.remarkable.sync.Synchronizer")]
impl Synchronizer {
    #[zbus(name = "setProtocolFlag")]
    fn set_protocol_flag(&mut self, flag: u32) {
        eprintln!("dbus <- setProtocolFlag({flag})");
    }

    #[zbus(name = "releaseEntryLock")]
    fn release_entry_lock(&mut self, _id: &str) {}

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

    /// Called by xochitl when it wants a sync pass. The registered Legacy
    /// dispatch wrapper starts the existing work only after the generated
    /// unit reply has been sent. Keep the original generated XML and reply.
    #[zbus(name = "execute")]
    fn execute(
        &mut self,
        _base_path: &str,
        _request: ExecuteRequest,
        #[zbus(connection)] _conn: &zbus::Connection,
    ) {
    }

    #[zbus(name = "triggerReload")]
    fn trigger_reload(
        &mut self,
        doc_id: &str,
        changed_paths: Vec<String>,
        #[zbus(connection)] conn: &zbus::Connection,
    ) {
        *self.pending.lock().unwrap() = Some((doc_id.to_owned(), changed_paths.clone()));
        let conn = conn.clone();
        let doc_id = doc_id.to_owned();
        tokio::spawn(async move {
            if let Err(e) = emit_full_sync_sequence(&conn, &doc_id, &changed_paths).await {
                eprintln!("dbus x triggerReload emit error: {e}");
            }
        });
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
    )
    .await
}

// zbus 4.4's ResponseDispatchNotifier<()> preserves an empty wire body,
// but its interface macro also advertises a spurious empty output arg.
// Delegate the generated Legacy interface unchanged, including XML and
// invalid-input replies; only schedule execute work after successful reply
// dispatch. The locked zbus version's Interface trait is the dispatch boundary.
#[derive(Default)]
struct LegacyResponseDispatch(Synchronizer);

#[zbus::export::async_trait::async_trait]
impl Interface for LegacyResponseDispatch {
    fn name() -> zbus::names::InterfaceName<'static> {
        <Synchronizer as Interface>::name()
    }

    fn spawn_tasks_for_methods(&self) -> bool {
        self.0.spawn_tasks_for_methods()
    }

    async fn get(&self, name: &str) -> Option<zbus::fdo::Result<zbus::zvariant::OwnedValue>> {
        self.0.get(name).await
    }

    async fn get_all(&self) -> zbus::fdo::Result<std::collections::HashMap<String, zbus::zvariant::OwnedValue>> {
        self.0.get_all().await
    }

    fn set<'call>(&'call self, name: &'call str, value: &'call zbus::zvariant::Value<'_>, ctxt: &'call SignalContext<'_>) -> DispatchResult<'call> {
        self.0.set(name, value, ctxt)
    }

    async fn set_mut(&mut self, name: &str, value: &zbus::zvariant::Value<'_>, ctxt: &SignalContext<'_>) -> Option<zbus::fdo::Result<()>> {
        self.0.set_mut(name, value, ctxt).await
    }

    fn call<'call>(&'call self, server: &'call zbus::ObjectServer, connection: &'call zbus::Connection, msg: &'call zbus::Message, name: zbus::names::MemberName<'call>) -> DispatchResult<'call> {
        self.0.call(server, connection, msg, name)
    }

    fn call_mut<'call>(&'call mut self, server: &'call zbus::ObjectServer, connection: &'call zbus::Connection, msg: &'call zbus::Message, name: zbus::names::MemberName<'call>) -> DispatchResult<'call> {
        // The generated method dispatch deserializes the same pair. Do not
        // schedule work for an invalid method call even if its error reply
        // was sent successfully.
        let valid_execute = name.as_str() == "execute"
            && msg.body().deserialize::<(&str, ExecuteRequest)>().is_ok();
        let pending = self.0.pending.clone();
        match self.0.call_mut(server, connection, msg, name) {
            DispatchResult::Async(reply) if valid_execute => {
                DispatchResult::Async(Box::pin(async move {
                    reply.await?;
                    let conn = connection.clone();
                    tokio::spawn(async move {
                        let reload = pending.lock().unwrap().take();
                        if let Some((doc_id, paths)) = reload {
                            if let Err(e) = emit_full_sync_sequence(&conn, &doc_id, &paths).await {
                                eprintln!("dbus x execute emit error: {e}");
                            }
                        } else {
                            let _ = emit_empty_sync(&conn).await;
                        }
                    });
                    Ok(())
                }))
            }
            other => other,
        }
    }

    fn introspect_to_writer(&self, writer: &mut dyn std::fmt::Write, level: usize) {
        self.0.introspect_to_writer(writer, level)
    }
}

async fn start_current(builder: Builder<'_>, service: current::Synchronizer) -> zbus::Result<Bus> {
    let conn = builder.serve_at(PATH, service)?.build().await?;
    Ok(Bus {
        conn,
        profile: Profile::Current,
    })
}

async fn start_on(builder: Builder<'_>, profile: Profile) -> zbus::Result<Bus> {
    let builder = builder.name(SERVICE)?;
    if matches!(profile, Profile::Current | Profile::CurrentMetadataDrift) {
        let mut bus = start_current(builder, current::Synchronizer::default()).await?;
        bus.profile = profile;
        return Ok(bus);
    }

    let conn = builder
        .serve_at(PATH, LegacyResponseDispatch::default())?
        .build()
        .await?;
    Ok(Bus { conn, profile })
}

/// Trigger a document reload (called by the cloud loop after it writes
/// pulled pages / metadata so an open doc repaints).
pub async fn trigger_reload(bus: &Bus, doc_id: &str, changed_paths: &[String]) -> bool {
    let _timing = crate::timing::RELOAD.start();
    let result = match bus.profile {
        Profile::Legacy => emit_full_sync_sequence(bus.connection(), doc_id, changed_paths).await,
        Profile::Current | Profile::CurrentMetadataDrift => {
            current::emit_reload(bus.connection(), doc_id, changed_paths).await
        }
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
    let ctxt = &zbus::SignalContext::new(conn, PATH)?;

    for step in 1..=4 {
        Synchronizer::is_syncing_changed(ctxt, true).await?;
        Synchronizer::sync_progress_changed(ctxt, (1, 0, 0.0, 0, 0, step)).await?;
    }
    Synchronizer::sync_progress_changed(ctxt, (1, 0, 1.0, 1, 0, 4)).await?;
    tokio::time::sleep(Duration::from_millis(50)).await;

    let id = doc_id.as_bytes().to_vec();
    let paths = std::iter::once(id.clone())
        .chain(changed_paths.iter().map(|p| p.as_bytes().to_vec()))
        .collect();
    Synchronizer::document_finished(ctxt, (id,), (paths,), (vec![],)).await?;

    Synchronizer::sync_progress_changed(ctxt, (1, 0, 1.0, 1, 1, 4)).await?;
    Synchronizer::is_syncing_changed(ctxt, true).await?;
    tokio::time::sleep(Duration::from_millis(50)).await;
    Synchronizer::is_syncing_changed(ctxt, false).await?;
    Synchronizer::sync_progress_changed(ctxt, (1, 0, 1.0, 1, 1, 0)).await?;
    Synchronizer::finished(ctxt, (true, false)).await?;
    Synchronizer::is_syncing_changed(ctxt, false).await?;
    Synchronizer::paths_deleted(ctxt, (vec![],)).await
}

async fn emit_empty_sync(conn: &zbus::Connection) -> zbus::Result<()> {
    let ctxt = &zbus::SignalContext::new(conn, PATH)?;
    Synchronizer::is_syncing_changed(ctxt, true).await?;
    Synchronizer::is_syncing_changed(ctxt, false).await?;
    Synchronizer::finished(ctxt, (true, false)).await?;
    Synchronizer::paths_deleted(ctxt, (vec![],)).await
}
