//! Keep the native editor and stock sync on separate local buses.
//! Authenticate the two process identities before relaying anything.

use futures_util::StreamExt;
use std::{
    io,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
pub(crate) mod cloud_link;
mod editor;
pub(crate) mod editor_startup;
mod library;
mod process;
mod relay_writes;
pub(crate) mod service;
mod stock_creations;
pub(crate) use stock_creations::{CreationProof, StockCreations};
pub(crate) enum StockWork {
    Page(StockWrite),
    Creation(String),
    Move(crate::cloud::paired::parent_moves::StockMove),
}
pub(crate) use relay_writes::{Anchor as StockAnchor, CaptureBasis, Job as StockJob, RelayWrites};
pub(crate) struct StockWrite {
    pub(crate) doc: String,
    pub(crate) page: String,
    pub(crate) job: StockJob,
    pub(crate) install: bool,
}
use editor::EditorPeer;
pub(crate) use editor::EditorProcess;
use crate::native_capture::migration::{admit_stock_cloud, apply_to_stock, recovery_seed, retained_document_ids, stock_epoch, StockMigration};
use crate::stock_observer::StockRecovery;
use library::StockLibrary;
use process::{Lease, Session};
use tokio::sync::{mpsc, watch, Mutex, RwLock, RwLockReadGuard, Semaphore};
use tokio::task::JoinHandle;
use zbus::{connection::Builder, fdo, interface, Connection, Proxy};
use zbus::{
    message::{Message, Type},
    names::{InterfaceName, MemberName},
    object_server::{DispatchResult, Interface, SignalContext},
    zvariant::{OwnedValue, Value},
    MessageStream, ObjectServer,
};

const NAME: &str = "no.remarkable.sync";
const IFACE: &str = "no.remarkable.sync.Synchronizer";
const PATH: &str = "/Synchronizer";
const FRONT_SETUP: Duration = Duration::from_secs(5);
type Bytes = (Vec<u8>,);
type Paths = (Vec<Vec<u8>>,);
type Work = (Vec<String>, Vec<String>, Vec<String>, bool);
type Status = (i32,);
type Stats = (i32, i32, f64, i32, i32, bool, i32);
type Auth = (bool, Vec<u8>, (i32, String));
type Progress = (i32,);

struct PendingMigration {
    work: StockMigration,
    journal: PathBuf,
    config: PathBuf,
    pairing: Vec<u8>,
    recover_to_relay: bool,
}

struct Isolation {
    library: StockLibrary,
    editor_wake: Box<dyn Fn(Option<String>, Option<String>) + Send + Sync>,
    cloud: Option<cloud_link::CloudLink>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Handoff {
    Pending,
    NoToken,
    Token,
}

impl Handoff {
    fn permits_work(self, needs_token: bool) -> bool {
        self == Self::Token || (!needs_token && self == Self::NoToken)
    }
}

struct StockEndpoint {
    connection: Connection,
    owner: zbus::names::OwnedUniqueName,
    auth_acknowledged: watch::Sender<Handoff>,
    cloud_ack: watch::Sender<Option<zbus::message::Sequence>>,
    resume_auth: Option<bool>,
    applied_protocol: Mutex<Option<u32>>,
}

enum Backend {
    Parked { resume_auth: Option<bool> },
    Transitioning,
    Running(StockEndpoint),
}

struct StockBroker {
    backend: Arc<RwLock<Backend>>,
    editor_peer: EditorPeer,
    admission: Arc<Semaphore>,
    auth_sequence: std::sync::Mutex<Option<zbus::message::Sequence>>,
    forward_auth: Mutex<()>,
    editor_protocol: std::sync::Mutex<Option<u32>>,
    isolation: Option<Arc<Isolation>>,
}

impl StockBroker {
    fn backend(&self) -> fdo::Result<RwLockReadGuard<'_, StockEndpoint>> {
        let unavailable = || fdo::Error::Failed("stock worker temporarily unavailable".into());
        let slot = self.backend.try_read().map_err(|_| unavailable())?;
        if self.admission.is_closed() {
            return Err(unavailable());
        }
        RwLockReadGuard::try_map(slot, |state| match state {
            Backend::Running(endpoint) => Some(endpoint),
            _ => None,
        })
        .map_err(|_| unavailable())
    }
    async fn send<B: serde::ser::Serialize + zbus::zvariant::DynamicType>(
        &self,
        method: &'static str,
        body: B,
    ) -> fdo::Result<()> {
        let _permit = self
            .admission
            .acquire()
            .await
            .map_err(|_| fdo::Error::Failed("stock session is stopping".into()))?;
        if self.isolation.as_ref().is_some_and(|isolated| isolated.cloud.is_none()) {
            return match method {
                "networkAvailabilityChanged" | "setAvailableDiskSpace" | "setProtocolFlag" => Ok(()),
                _ => Err(fdo::Error::Failed("stock account work is not admitted".into())),
            };
        }
        let backend = self.backend()?;
        if self.isolation.is_some() {
            if *backend.auth_acknowledged.borrow() != Handoff::Token
                || !matches!(method, "networkAvailabilityChanged" | "setAvailableDiskSpace" | "setProtocolFlag")
            {
                return match method {
                    "networkAvailabilityChanged" | "setAvailableDiskSpace" | "setProtocolFlag" => Ok(()),
                    _ => Err(fdo::Error::Failed("stock account work is not admitted".into())),
                };
            }
        }
        tokio::time::timeout(Duration::from_secs(3), async {
            if let Some(needs_token) = backend.resume_auth.filter(|_| method == "execute") {
                let mut auth = backend.auth_acknowledged.subscribe();
                auth.wait_for(|received| received.permits_work(needs_token))
                    .await
                    .map_err(|_| {
                        fdo::Error::Failed("stock authentication handoff unavailable".into())
                    })?;
            }
            Proxy::new(&backend.connection, backend.owner.as_str(), PATH, IFACE)
                .await
                .map_err(|_| fdo::Error::Failed("stock sync proxy unavailable".into()))?
                .call(method, &body)
                .await
                .map_err(|_| fdo::Error::Failed("stock sync request failed".into()))
        })
        .await
        .map_err(|_| fdo::Error::Failed("stock sync request timed out".into()))?
    }
    async fn stock_cloud_sync(&self, backend: &StockEndpoint) -> fdo::Result<()> {
        let Some(cloud) = self.isolation.as_ref().and_then(|scope| scope.cloud.as_ref()) else {
            return Ok(());
        };
        tokio::time::timeout(Duration::from_secs(3), async {
            let mut applied = backend.applied_protocol.lock().await;
            let mut acknowledged = backend.cloud_ack.subscribe();
            let generation = *acknowledged.borrow_and_update();
            let is_current = || generation.is_some()
                && *backend.auth_acknowledged.borrow() == Handoff::Token
                && *backend.cloud_ack.borrow() == generation
                && !self.admission.is_closed();
            if !is_current() {
                return Ok(());
            }
            let protocol = *self.editor_protocol.lock().expect("editor protocol lock");
            let proxy = Proxy::new(&backend.connection, backend.owner.as_str(), PATH, IFACE).await?;
            if !is_current() {
                return Ok(());
            }
            if let Some(flag) = protocol.filter(|_| protocol != *applied) {
                proxy.call::<_, _, ()>("setProtocolFlag", &(flag,)).await?;
                *applied = protocol;
            }
            if !is_current() || cloud.check_files().is_err() {
                return Ok(());
            }
            let work: Work = (Vec::new(), Vec::new(), Vec::new(), false);
            let args = (work,);
            tokio::select! {
                biased;
                _ = acknowledged.changed() => Ok(()),
                result = proxy.call::<_, _, ()>("execute", &args) => result,
            }
        }).await
            .map_err(|_| fdo::Error::Failed("stock cloud request timed out".into()))?
            .map_err(|_| fdo::Error::Failed("stock cloud request failed".into()))
    }

}

#[interface(name = "no.remarkable.sync.Synchronizer")]
impl StockBroker {
    #[zbus(name = "authTokenChanged")]
    async fn auth_token_changed(&self, _value: Auth) -> fdo::Result<()> {
        // This generated declaration supplies XML only; StockFront dispatches
        // this member before zbus can deserialize the typed arguments.
        Err(fdo::Error::Failed("opaque forwarding is required".into()))
    }
    #[zbus(name = "execute")]
    async fn execute(&self, value: Work) -> fdo::Result<()> {
        if let Some(isolation) = &self.isolation {
            if self.admission.is_closed() || !value.1.is_empty() || !value.2.is_empty() || value.3 {
                return Err(fdo::Error::Failed("stock account work is not admitted".into()));
            }
            if value.0.is_empty() || value.0.iter().any(|doc| !crate::stock_intake::uuid(doc)) {
                (isolation.editor_wake)(None, None);
            } else {
                for doc in value.0 {
                    (isolation.editor_wake)(Some(doc), None);
                }
            }
            if isolation.cloud.is_some() {
                if let Ok(backend) = self.backend() {
                    self.stock_cloud_sync(&backend).await?;
                }
            }
            return Ok(());
        }
        self.send("execute", (value,)).await
    }
    #[zbus(name = "networkAvailabilityChanged")]
    async fn network_availability_changed(&self, value: bool) -> fdo::Result<()> {
        self.send("networkAvailabilityChanged", (value,)).await
    }
    #[zbus(name = "releaseEntryLock")]
    async fn release_entry_lock(&self, value: Bytes) -> fdo::Result<()> {
        self.send("releaseEntryLock", (value,)).await
    }
    #[zbus(name = "requestAbortAndCleanup")]
    async fn request_abort_and_cleanup(&self) -> fdo::Result<()> {
        self.send("requestAbortAndCleanup", ()).await
    }
    #[zbus(name = "setAvailableDiskSpace")]
    async fn set_available_disk_space(&self, value: i64) -> fdo::Result<()> {
        self.send("setAvailableDiskSpace", (value,)).await
    }
    #[zbus(name = "setProtocolFlag")]
    async fn set_protocol_flag(&self, value: u32) -> fdo::Result<()> {
        if self.isolation.as_ref().is_some_and(|isolated| isolated.cloud.is_some()) {
            *self.editor_protocol.lock().expect("editor protocol lock") = Some(value);
            return Ok(());
        }
        self.send("setProtocolFlag", (value,)).await
    }

    #[zbus(signal, name = "documentFinished")]
    async fn document_finished(
        ctx: &zbus::SignalContext<'_>,
        id: Bytes,
        changed: Paths,
        deleted: Paths,
    ) -> zbus::Result<()>;
    #[zbus(signal, name = "documentProgress")]
    async fn document_progress(
        ctx: &zbus::SignalContext<'_>,
        id: Bytes,
        progress: f64,
        direction: Progress,
    ) -> zbus::Result<()>;
    #[zbus(signal, name = "entryFailed")]
    async fn entry_failed(ctx: &zbus::SignalContext<'_>, id: Bytes) -> zbus::Result<()>;
    #[zbus(signal, name = "inactiveEntriesChanged")]
    async fn inactive_entries_changed(
        ctx: &zbus::SignalContext<'_>,
        ids: Vec<Bytes>,
    ) -> zbus::Result<()>;
    #[zbus(signal, name = "pathsDeleted")]
    async fn paths_deleted(ctx: &zbus::SignalContext<'_>, paths: Paths) -> zbus::Result<()>;
    #[zbus(signal, name = "requestTokenRefresh")]
    async fn request_token_refresh(ctx: &zbus::SignalContext<'_>) -> zbus::Result<()>;
    #[zbus(signal, name = "syncProgressChanged")]
    async fn sync_progress_changed(ctx: &zbus::SignalContext<'_>, stats: Stats)
        -> zbus::Result<()>;
    #[zbus(signal, name = "syncStatusChanged")]
    async fn sync_status_changed(
        ctx: &zbus::SignalContext<'_>,
        status: Status,
        message: String,
    ) -> zbus::Result<()>;
    #[zbus(signal, name = "updateRequired")]
    async fn update_required(ctx: &zbus::SignalContext<'_>) -> zbus::Result<()>;
}

struct StockFront(StockBroker);

impl StockFront {
    async fn authorize_editor(&self, front: &Connection, request: &Message) -> fdo::Result<()> {
        self.0
            .editor_peer
            .authorize(front, request, &self.0.admission)
            .await
    }

    async fn opaque_local(&self, incoming: &Message) -> fdo::Result<()> {
        let _permit = self
            .0
            .admission
            .acquire()
            .await
            .map_err(|_| fdo::Error::Failed("stock session is stopping".into()))?;
        let failure = || fdo::Error::Failed("stock handoff failed".into());
        let body = incoming.body();
        let sig = body.signature().ok_or_else(failure)?;
        if !matches!(sig.as_str(), "(bay((i)s))" | "(bay(is))") {
            eprintln!(
                "peer broker: unexpected sign-in wire signature {}",
                sig.as_str()
            );
            return Err(failure());
        }
        if body.len() > 65_536 || !body.data().fds().is_empty() {
            eprintln!("peer broker: refused sign-in frame metadata");
            return Err(failure());
        }
        // Read the Qt result discriminator and length without copying the token.
        let bytes = body.data().bytes();
        let field = |start| {
            let word: [u8; 4] = bytes.get(start..start + 4)?.try_into().ok()?;
            Some(if body.data().context().endian() == zbus::zvariant::LE {
                u32::from_le_bytes(word)
            } else {
                u32::from_be_bytes(word)
            })
        };
        let success = field(0).ok_or_else(failure)?;
        let length = field(4).ok_or_else(failure)?;
        if success > 1 || length as usize > bytes.len() - 8 {
            return Err(failure());
        }
        let handoff = if success == 1 && length > 0 {
            Handoff::Token
        } else {
            Handoff::NoToken
        };
        let position = incoming.recv_position();
        let cloud = self.0.isolation.as_ref().and_then(|isolated| isolated.cloud.as_ref());
        let backend = self.0.backend();
        {
            // Revoke old permits as soon as a newer validated handoff arrives.
            let mut last = self.0.auth_sequence.lock().map_err(|_| failure())?;
            if last.is_some_and(|previous| previous >= position) {
                return Err(failure());
            }
            *last = Some(position);
            if let Ok(backend) = &backend {
                backend.cloud_ack.send_replace(None);
                backend.auth_acknowledged.send_replace(Handoff::Pending);
            }
            if let Some(cloud) = cloud {
                let token = if handoff == Handoff::Token {
                    &bytes[8..8 + length as usize]
                } else {
                    &[]
                };
                cloud.authorize(token).map_err(|_| failure())?;
                if backend.is_err() {
                    // The first approval comes from the editor before the
                    // vendor worker starts. Its token is requested anew once
                    // the worker's private bus has been verified.
                    return Ok(());
                }
            }
        }
        let backend = backend?;
        let _forward = tokio::time::timeout(Duration::from_secs(3), self.0.forward_auth.lock())
            .await
            .map_err(|_| failure())?;
        if *self.0.auth_sequence.lock().map_err(|_| failure())? != Some(position) {
            return Err(failure());
        }
        if let Some(cloud) = cloud {
            if cloud.check_files().is_err() {
                cloud.revoke();
                return Err(failure());
            }
        }
        let conn = &backend.connection;
        let stock = &backend.owner;
        let builder = Message::method(PATH, "authTokenChanged")
            .and_then(|x| x.interface(IFACE))
            .and_then(|x| x.destination(stock.clone()))
            .map_err(|_| failure())?
            .endian(body.data().context().endian());
        // zbus strips the outer tuple from the provided signature, including
        // in build_raw_body. Supply the argument tuple around stock's single
        // nested struct so the transmitted header retains that struct.
        // Safety: both supported layouts place the sole nested integer at the
        // already 8-byte-aligned parent start. Offsets and endian order match.
        // The original bus-validated bytes are copied without decoding.
        let msg = unsafe { builder.build_raw_body(body.data().bytes(), "((bay((i)s)))", vec![]) }
            .map_err(|_| {
            eprintln!("peer broker: stock handoff framing failed");
            failure()
        })?;
        if !msg
            .body()
            .signature()
            .is_some_and(|s| s.as_str() == "(bay((i)s))")
        {
            eprintln!("peer broker: refused incorrectly framed outgoing stock handoff");
            return Err(failure());
        }
        let serial = msg.primary_header().serial_num();
        let mut events = MessageStream::from(conn);
        let acknowledged = tokio::time::timeout(Duration::from_secs(3), async {
            conn.send(&msg).await.map_err(|_| {
                eprintln!("peer broker: stock handoff transport failed");
                failure()
            })?;
            eprintln!("peer broker: stock handoff sent");
            while let Some(next) = events.next().await {
                let answer = next.map_err(|_| failure())?;
                if answer.header().reply_serial() != Some(serial) {
                    continue;
                }
                if answer.message_type() == Type::MethodReturn
                    && answer
                        .header()
                        .sender()
                        .is_some_and(|n| n.as_str() == stock.as_str())
                {
                    let last = self.0.auth_sequence.lock().map_err(|_| failure())?;
                    if *last != Some(position) {
                        return Ok(false);
                    }
                    if cloud.is_some() {
                        backend.cloud_ack.send_replace(Some(answer.recv_position()));
                    }
                    backend.auth_acknowledged.send_replace(handoff);
                    return Ok(true);
                }
                let h = answer.header();
                if let Some(name) = h.error_name() {
                    eprintln!("peer broker: stock handoff D-Bus error {}", name.as_str());
                } else if answer.message_type() == Type::MethodReturn {
                    eprintln!("peer broker: handoff reply was from an unexpected peer");
                } else {
                    eprintln!("peer broker: stock returned a non-success handoff reply");
                }
                return Err(failure());
            }
            Err(failure())
        })
        .await
        .unwrap_or_else(|_| {
            eprintln!("peer broker: stock handoff timed out");
            Err(failure())
        });
        if acknowledged.is_err() {
            if let Some(cloud) = cloud {
                cloud.revoke();
            }
        }
        if acknowledged? && cloud.is_some() {
            drop(_forward);
            self.0.send("networkAvailabilityChanged", (true,)).await?;
            self.0.stock_cloud_sync(&backend).await?;
        }
        Ok(())
    }
}

#[zbus::export::async_trait::async_trait]
impl Interface for StockFront {
    fn name() -> InterfaceName<'static> {
        <StockBroker as Interface>::name()
    }
    async fn get(&self, n: &str) -> Option<fdo::Result<OwnedValue>> {
        Interface::get(&self.0, n).await
    }
    async fn get_all(&self) -> fdo::Result<std::collections::HashMap<String, OwnedValue>> {
        Interface::get_all(&self.0).await
    }
    async fn set_mut(
        &mut self,
        n: &str,
        v: &Value<'_>,
        s: &SignalContext<'_>,
    ) -> Option<fdo::Result<()>> {
        Interface::set_mut(&mut self.0, n, v, s).await
    }
    fn call<'a>(
        &'a self,
        s: &'a ObjectServer,
        c: &'a Connection,
        m: &'a Message,
        n: MemberName<'a>,
    ) -> DispatchResult<'a> {
        if n.as_str() == "authTokenChanged" {
            return DispatchResult::new_async(c, m, async {
                self.authorize_editor(c, m).await?;
                eprintln!("peer broker: verified editor sent a local sign-in handoff");
                if let Err(error) = self.opaque_local(m).await {
                    eprintln!("peer broker: local sign-in handoff did not complete");
                    return Err(error);
                }
                eprintln!("peer broker: stock acknowledged the local sign-in handoff");
                Ok::<(), fdo::Error>(())
            });
        }
        match self.0.call(s, c, m, n) {
            DispatchResult::Async(handler) => DispatchResult::Async(Box::pin(async move {
                if let Err(error) = self.authorize_editor(c, m).await {
                    let header = m.header();
                    if !header
                        .primary()
                        .flags()
                        .contains(zbus::message::Flags::NoReplyExpected)
                    {
                        c.reply_dbus_error(&header, error).await?;
                    }
                    return Ok(());
                }
                handler.await
            })),
            other => other,
        }
    }
    fn call_mut<'a>(
        &'a mut self,
        _s: &'a ObjectServer,
        _c: &'a Connection,
        _m: &'a Message,
        _n: MemberName<'a>,
    ) -> DispatchResult<'a> {
        DispatchResult::NotFound
    }
    fn introspect_to_writer(&self, w: &mut dyn std::fmt::Write, n: usize) {
        self.0.introspect_to_writer(w, n)
    }
}

fn stock_signal_signature(member: &str) -> Option<&'static str> {
    Some(match member {
        "documentFinished" => "(ay)(aay)(aay)",
        "documentProgress" => "(ay)d(i)",
        "entryFailed" => "(ay)",
        "inactiveEntriesChanged" => "a(ay)",
        "pathsDeleted" => "(aay)",
        "syncProgressChanged" => "(iidiibi)",
        "syncStatusChanged" => "(i)s",
        "requestTokenRefresh" | "updateRequired" => "",
        _ => return None,
    })
}

async fn forward(front: &Connection, msg: &zbus::Message) -> zbus::Result<()> {
    let header = msg.header();
    let Some(member) = header.member() else {
        return Ok(());
    };
    let Some(expected) = stock_signal_signature(member.as_str()) else {
        return Ok(());
    };
    let body = msg.body();
    let header_signature = body.signature();
    let signature = header_signature
        .as_ref()
        .map(|signature| signature.as_str())
        .unwrap_or("");
    if body.len() > 1024 * 1024 || !body.data().fds().is_empty() {
        return Err(zbus::Error::Failure(
            "unsupported stock signal frame".into(),
        ));
    }
    let destination = if header.destination().is_some() {
        let iface = front
            .object_server()
            .interface::<_, StockFront>(PATH)
            .await?;
        let editor = iface.get().await.0.editor_peer.pinned.get().cloned();
        Some(editor.ok_or_else(|| zbus::Error::Failure("editor sync peer is pending".into()))?)
    } else {
        None
    };
    match (member.as_str(), signature) {
        ("documentFinished", "(ay)a(ay)a(ay)") => {
            let (id, changed, deleted) = body.deserialize::<(Bytes, Vec<Bytes>, Vec<Bytes>)>()?;
            let paths =
                |items: Vec<Bytes>| (items.into_iter().map(|(path,)| path).collect::<Vec<_>>(),);
            return front
                .emit_signal(
                    destination,
                    PATH,
                    IFACE,
                    member.as_str(),
                    &(id, paths(changed), paths(deleted)),
                )
                .await;
        }
        ("pathsDeleted", "a(ay)") => {
            let (paths,) = body.deserialize::<(Vec<Bytes>,)>()?;
            return front
                .emit_signal(
                    destination,
                    PATH,
                    IFACE,
                    member.as_str(),
                    &((paths.into_iter().map(|(path,)| path).collect::<Vec<_>>(),),),
                )
                .await;
        }
        _ if signature != expected => {
            return Err(zbus::Error::Failure(
                "unsupported stock signal signature".into(),
            ))
        }
        _ => {}
    }
    let tuple_signature = if signature.is_empty() {
        String::new()
    } else {
        format!("({signature})")
    };
    let mut builder =
        Message::signal(PATH, IFACE, member.as_str())?.endian(body.data().context().endian());
    if let Some(editor) = destination {
        builder = builder.destination(editor)?;
    }
    // Safety: this is a bounded, descriptor-free signal from the pinned stock
    // connection. Its body format and byte order are unchanged. The wrapper
    // compensates for zbus stripping the argument tuple from raw builders.
    let forwarded =
        unsafe { builder.build_raw_body(body.data().bytes(), tuple_signature.as_str(), vec![]) }?;
    front.send(&forwarded).await
}

async fn watch_name_owner(bus: &Connection, name: &str) -> zbus::Result<MessageStream> {
    let dbus = "org.freedesktop.DBus";
    let rule = zbus::MatchRule::builder()
        .msg_type(Type::Signal)
        .sender(dbus)?
        .path("/org/freedesktop/DBus")?
        .interface(dbus)?
        .member("NameOwnerChanged")?
        .arg(0, name)?
        .build();
    MessageStream::for_match_rule(rule, bus, Some(16)).await
}

async fn run_stock_forwarder(
    front: Arc<Connection>,
    pinned: zbus::names::OwnedUniqueName,
    mut owners: MessageStream,
    mut signals: zbus::proxy::SignalStream<'static>,
    isolated: bool,
    wake: impl Fn(&Message) + Send,
) {
    loop {
        tokio::select! {
            // Drop queued frames first when the bus reports the owner changed.
            biased;
            event = owners.next() => {
                let unchanged = event.and_then(Result::ok).is_some_and(|event| {
                    event.body().deserialize::<(String, String, String)>().is_ok_and(|(name, _, next)| {
                        name == NAME && next == pinned.as_str()
                    })
                });
                if !unchanged {
                    break;
                }
            }
            signal = signals.next() => {
                let Some(signal) = signal else { break };
                if isolated && !signal.header().member().is_some_and(|member| member.as_str() == "requestTokenRefresh") {
                    // An isolated stock path is not evidence that the editor's
                    // own notebook changed. Wake the stock observer only.
                    let body = signal.body();
                    if body.len() <= 1024 * 1024 && body.data().fds().is_empty() {
                        wake(&signal);
                    }
                    continue;
                }
                if forward(&front, &signal).await.is_err() {
                    eprintln!("stock broker: stock signal rejected");
                } else {
                    wake(&signal);
                }
            }
        }
    }
    eprintln!("stock broker: stock signal stream closed");
}

async fn close_on_editor_departure(
    front: Connection,
    admission: Arc<Semaphore>,
    mut departure: MessageStream,
) {
    let _ = departure.next().await;
    admission.close();
    eprintln!("stock broker: pinned editor disconnected; closing the broker");
    let _ = front.close().await;
}

async fn close_on_front_loss(front: Arc<Connection>, mut owners: MessageStream) {
    while let Some(Ok(event)) = owners.next().await {
        let owns_name = event
            .body()
            .deserialize::<(String, String, String)>()
            .is_ok_and(|(_, _, owner)| {
                front
                    .unique_name()
                    .is_some_and(|name| owner == name.as_str())
            });
        if !owns_name {
            break;
        }
    }
    let _ = front.as_ref().clone().close().await;
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Executable {
    device: u64,
    inode: u64,
}

impl Executable {
    fn at(path: &Path) -> io::Result<Self> {
        let metadata = std::fs::metadata(path)?;
        if !metadata.is_file() || metadata.uid() != 0 || metadata.mode() & 0o022 != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "untrusted tablet executable",
            ));
        }
        Ok(Self {
            device: metadata.dev(),
            inode: metadata.ino(),
        })
    }

    async fn check(
        &self,
        bus: &fdo::DBusProxy<'_>,
        peer: &zbus::names::OwnedUniqueName,
    ) -> zbus::Result<u32> {
        let pid = bus
            .get_connection_unix_process_id(peer.as_ref().into())
            .await?;
        let uid = bus.get_connection_unix_user(peer.as_ref().into()).await?;
        let executable = Self::at(Path::new(&format!("/proc/{pid}/exe")))?;
        if uid == 0 && executable.device == self.device && executable.inode == self.inode {
            Ok(pid)
        } else {
            Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "unexpected tablet D-Bus executable",
            )
            .into())
        }
    }
}

struct Broker {
    completions: Arc<crate::stock_events::StockCompletions>,
    editor: EditorProcess,
    front: Arc<Connection>,
    admission: Arc<Semaphore>,
    backend: Arc<RwLock<Backend>>,
    wake: Arc<dyn Fn(&Message) + Send + Sync>,
    lease: Lease,
    isolation: Option<Arc<Isolation>>,
}

struct Worker {
    session: Session,
    signals: Option<JoinHandle<()>>,
    refresh: JoinHandle<()>,
    cloud_poll: Option<JoinHandle<()>>,
}

impl Drop for Worker {
    fn drop(&mut self) {
        if let Some(signals) = &self.signals {
            signals.abort();
        }
        self.refresh.abort();
        if let Some(poll) = &self.cloud_poll {
            poll.abort();
        }
    }
}

impl Broker {
    async fn resume(
        &self,
        path: &Path,
        image: Executable,
    ) -> Result<Worker, Box<dyn std::error::Error + Send + Sync>> {
        let mut backend = self.backend.write().await;
        let Backend::Parked { resume_auth } = *backend else {
            return Err(io::Error::other("stock worker cannot start in this broker state").into());
        };
        if self.admission.is_closed() {
            return Err(io::Error::other("stock broker is stopping").into());
        }
        // Cancellation cannot open a second worker under the inherited lease.
        *backend = Backend::Transitioning;
        let library = self.isolation.as_ref().map(|isolated| &isolated.library);
        let cloud = self.isolation.as_ref().and_then(|isolated| isolated.cloud.as_ref());
        let verified = if let Some(cloud) = cloud {
            if resume_auth.is_none() {
                tokio::time::timeout(FRONT_SETUP, self.check_front(false)).await??;
                let (_sender, pending) = watch::channel(Handoff::Pending);
                tokio::time::timeout(FRONT_SETUP, async {
                    tokio::select! {
                        ready = cloud.account_ready() => ready,
                        _ = refresh_editor_token(self.front.clone(), self.admission.clone(), pending, true) => {
                            cloud.account_ready().await
                        },
                    }
                })
                .await??;
            }
            Some((cloud, cloud.begin(path).await?))
        } else {
            None
        };
        let executable = verified.as_ref().map(|(approval, file)| (*approval, file));
        let (mut session, stock, pid) = Session::start(path, &self.lease, library, executable).await?;
        let attest = async {
            let (owner, owners, signals) = tokio::time::timeout(FRONT_SETUP, async {
                let control = fdo::DBusProxy::new(&stock).await?;
                let front = fdo::DBusProxy::new(&self.front).await?;
                if control.get_id().await? == front.get_id().await? {
                    return Err(io::Error::other("stock and editor must use separate buses").into());
                }
                let owners = watch_name_owner(&stock, NAME).await?;
                let owner = control.get_name_owner(NAME.try_into()?).await?;
                if image.check(&control, &owner).await? != pid {
                    return Err(io::Error::other("unexpected stock worker PID").into());
                }
                let proxy = Proxy::new_owned(stock.clone(), owner.clone(), PATH, IFACE).await?;
                let signals = proxy.receive_all_signals().await?;
                if self.admission.is_closed() {
                    return Err(
                        io::Error::new(io::ErrorKind::Interrupted, "stock attach canceled").into(),
                    );
                }
                Ok::<_, Box<dyn std::error::Error + Send + Sync>>((owner, owners, signals))
            })
            .await??;
            if resume_auth.is_some() || cloud.is_some() {
                tokio::time::timeout(FRONT_SETUP, self.check_front(true)).await??;
            }
            if let Some(cloud) = cloud {
                cloud.check_files()?;
            }
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>((owner, owners, signals))
        };
        let ready = tokio::select! {
            biased;
            error = cloud_link::CloudLink::wait_for_revocation(cloud) => Err(error.into()),
            result = attest => result,
        };
        let (owner, owners, signals) = match ready {
            Ok(ready) => ready,
            Err(error) => {
                if let Err(cleanup) = session.stop().await {
                    eprintln!("stock startup cleanup: {cleanup}");
                }
                return Err(error);
            }
        };
        let (auth, received) = watch::channel(Handoff::Pending);
        let (cloud_ack, acknowledged) = watch::channel(None);
        *backend = Backend::Running(StockEndpoint {
            connection: stock,
            owner: owner.clone(),
            auth_acknowledged: auth,
            cloud_ack,
            resume_auth,
            applied_protocol: Mutex::default(),
        });
        drop(backend);
        if resume_auth.is_none() && cloud.is_none() {
            let claim = tokio::time::timeout(FRONT_SETUP, self.check_front(false)).await;
            if !matches!(claim, Ok(Ok(()))) {
                *self.backend.write().await = Backend::Transitioning;
                session.stop().await?;
                claim??;
            }
        }
        let wake = self.wake.clone();
        let scope = self.isolation.clone();
        let cloud_poll = cloud.map(|_| tokio::spawn(poll_stock_cloud(self.front.clone(), self.admission.clone())));
        Ok(Worker {
            session,
            signals: Some(tokio::spawn(run_stock_forwarder(
                self.front.clone(),
                owner,
                owners,
                signals,
                self.isolation.is_some(),
                move |signal| {
                    if let Some(cloud) = scope.as_ref().and_then(|isolated| isolated.cloud.as_ref()) {
                        let result = {
                            // Keep this handoff current until the success is durable.
                            let ack = acknowledged.borrow();
                            if ack.is_some_and(|position| signal.recv_position() > position)
                                && stock_succeeded(signal)
                            {
                                cloud.online()
                            } else {
                                Ok(())
                            }
                        };
                        if let Err(error) = result {
                            eprintln!("stock cloud admission: {error}");
                            cloud.revoke();
                        }
                    }
                    wake(signal);
                },
            ))),
            refresh: tokio::spawn(refresh_editor_token(
                self.front.clone(),
                self.admission.clone(),
                received,
                resume_auth == Some(true),
            )),
            cloud_poll,
        })
    }

    async fn check_front(&self, resumed: bool) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        if self.admission.is_closed() {
            return Err(io::Error::other("stock broker is stopping").into());
        }
        let owns_name = if resumed {
            let control = fdo::DBusProxy::new(&self.front).await?;
            let owner = control.get_name_owner(NAME.try_into()?).await?;
            self.front
                .unique_name()
                .is_some_and(|name| name.as_str() == owner.as_str())
        } else {
            self.front
                .request_name_with_flags(NAME, fdo::RequestNameFlags::DoNotQueue.into())
                .await?
                == fdo::RequestNameReply::PrimaryOwner
        };
        if !owns_name {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                "editor-facing sync name is occupied",
            )
            .into());
        }
        Ok(())
    }

    async fn park(&self, mut worker: Worker) -> io::Result<()> {
        if let Some(poll) = worker.cloud_poll.take() {
            poll.abort();
            let _ = poll.await;
        }
        let mut backend = self.backend.write().await;
        let Backend::Running(endpoint) = &*backend else {
            return Err(io::Error::other("no attached stock worker"));
        };
        let needs_token = match *endpoint.auth_acknowledged.borrow() {
            Handoff::Token => true,
            Handoff::NoToken => false,
            Handoff::Pending => endpoint.resume_auth.unwrap_or(false),
        };
        *backend = Backend::Transitioning;
        worker.refresh.abort();
        if let Some(signals) = worker.signals.take() {
            signals.abort();
            let _ = signals.await;
        }
        let _ = (&mut worker.refresh).await;
        self.completions.reset();
        worker.session.stop().await?;
        *backend = Backend::Parked {
            resume_auth: Some(needs_token),
        };
        Ok(())
    }
}

fn stock_succeeded(signal: &Message) -> bool {
    signal.header().member().is_some_and(|member| member.as_str() == "syncStatusChanged")
        && signal.body().deserialize::<(Status, String)>().is_ok_and(|((status,), _)| status == 1)
}

async fn poll_stock_cloud(front: Arc<Connection>, admission: Arc<Semaphore>) {
    let delay = Duration::from_secs(30);
    let mut interval = tokio::time::interval_at(tokio::time::Instant::now() + delay, delay);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    while !admission.is_closed() {
        interval.tick().await;
        let Ok(interface) = front.object_server().interface::<_, StockFront>(PATH).await else {
            return;
        };
        let service = interface.get().await;
        let Some(cloud) = service.0.isolation.as_ref().and_then(|isolated| isolated.cloud.as_ref()) else {
            return;
        };
        if let Err(error) = cloud.check().await {
            eprintln!("stock cloud admission: {error}");
            cloud.revoke();
            return;
        }
        let Ok(endpoint) = service.0.backend() else {
            continue;
        };
        if let Err(error) = service.0.stock_cloud_sync(&endpoint).await {
            eprintln!("stock cloud reconciliation: {error}");
        }
    }
}

async fn refresh_editor_token(
    front: Arc<Connection>,
    admission: Arc<Semaphore>,
    auth: watch::Receiver<Handoff>,
    needs_token: bool,
) {
    // Allow Xochitl to attach its signal handlers after the name appears.
    tokio::time::sleep(Duration::from_millis(300)).await;
    for _ in 0..3 {
        if admission.is_closed() || auth.borrow().permits_work(needs_token) {
            break;
        }
        let Ok(iface) = front.object_server().interface::<_, StockFront>(PATH).await else {
            break;
        };
        if let Err(error) = StockBroker::request_token_refresh(iface.signal_context()).await {
            eprintln!("stock broker: editor refresh request failed: {error}");
            break;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

async fn start(
    stock_path: &Path,
    admission: Arc<Semaphore>,
    isolation: Option<Arc<Isolation>>,
    migration: Option<PendingMigration>,
    creation_recovery: Option<(&Path, &Path, &[u8])>,
) -> Result<(Broker, crate::stock_events::StockEvents, Worker, Option<StockRecovery>), Box<dyn std::error::Error + Send + Sync>> {
    let stock_image = Executable::at(stock_path)?;
    if crate::dbus::Profile::detect(stock_path)? != crate::dbus::Profile::Current {
        return Err(io::Error::other("unsupported stock sync interface").into());
    }
    let editor_image = Executable::at(Path::new("/usr/bin/xochitl"))?;
    let (broker, events, editor) = tokio::time::timeout(FRONT_SETUP, async {
        let front = Arc::new(Builder::system()?.build().await?);
        let editor = EditorProcess::current(editor_image).await?;
        if let Some(isolation) = &isolation {
            isolation.library.verify_editor(editor.pid())?;
        }
        let (broker, events) = attach_front(front, editor, admission, isolation).await?;
        Ok::<_, Box<dyn std::error::Error + Send + Sync>>((broker, events, editor))
    })
    .await??;
    let stock_recovery = if let Some(migration) = migration {
        let isolated = broker.isolation.clone().ok_or_else(|| {
            io::Error::other("stock migration requires an isolated working copy")
        })?;
        let live = PathBuf::from(crate::native_capture::LIVE_ROOT);
        let admission = broker.admission.clone();
        // The broker holds the stock lease. Complete or recover the install
        // before the vendor worker can make its first write.
        tokio::task::spawn_blocking(move || {
            let stock = &isolated.library;
            let check_session = || {
                if admission.is_closed() || !editor.is_current() {
                    return Err(io::Error::new(io::ErrorKind::Interrupted, "stock migration stopped"));
                }
                if std::fs::read(&migration.config)? != migration.pairing {
                    return Err(io::Error::other("Weft pairing changed before stock migration"));
                }
                stock.verify_editor(editor.pid())
            };
            check_session()?;
            apply_to_stock(
                &migration.work,
                (&live, stock.editor_directory()),
                (stock.path(), stock.directory()),
                &migration.journal,
                check_session,
            )?;
            if let Some(cloud) = &isolated.cloud {
                cloud.check_files()?;
                cloud.arm(admit_stock_cloud(
                    &migration.work,
                    (&live, stock.editor_directory()),
                    (stock.path(), stock.directory()),
                    &migration.journal,
                    &cloud.identity(),
                    check_session,
                )?)?;
            }
            check_session()?;
            if migration.recover_to_relay {
                let epoch = stock.retention_key()?;
                recovery_seed(&migration.work, &migration.journal, &epoch).map(Some)
            } else {
                Ok(None)
            }
        })
        .await??
    } else {
        None
    };
    if let (Some((root, config, pairing)), Some(isolated)) = (creation_recovery, &broker.isolation) {
        StockCreations::recover_before_start(isolated, root, config, pairing,
            &|| !broker.admission.is_closed() && editor.is_current())?;
    }
    match broker.resume(stock_path, stock_image).await {
        Ok(worker) => Ok((broker, events, worker, stock_recovery)),
        Err(error) => {
            broker.admission.close();
            let _ = tokio::time::timeout(
                Duration::from_secs(2),
                broker.front.as_ref().clone().close(),
            )
            .await;
            Err(error)
        }
    }
}

async fn attach_front(
    front: Arc<Connection>,
    editor: EditorProcess,
    admission: Arc<Semaphore>,
    isolation: Option<Arc<Isolation>>,
) -> Result<(Broker, crate::stock_events::StockEvents), Box<dyn std::error::Error + Send + Sync>> {
    if admission.is_closed() {
        return Err(io::Error::new(io::ErrorKind::Interrupted, "stock attach canceled").into());
    }
    let front_control = fdo::DBusProxy::new(&front).await?;
    if front_control.name_has_owner(NAME.try_into()?).await? {
        return Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            "editor-facing sync name is occupied",
        )
        .into());
    }
    let lease = Lease::acquire()?;
    let front_owners = watch_name_owner(&front, NAME).await?;
    let backend = Arc::new(RwLock::new(Backend::Parked { resume_auth: None }));
    front
        .object_server()
        .at(
            PATH,
            StockFront(StockBroker {
                backend: backend.clone(),
                editor_peer: EditorPeer::discover(editor),
                admission: admission.clone(),
                auth_sequence: std::sync::Mutex::default(),
                forward_auth: Mutex::default(),
                editor_protocol: std::sync::Mutex::default(),
                isolation: isolation.clone(),
            }),
        )
        .await?;
    tokio::spawn(editor.watch(front.as_ref().clone(), admission.clone()));
    tokio::spawn(close_on_front_loss(front.clone(), front_owners));
    let stock_root = isolation.as_ref().map(|scope| scope.library.directory().try_clone()).transpose()?;
    let (events, wake) = crate::stock_events::broker_wakes(stock_root);
    Ok((
        Broker {
            completions: events.completions(),
            editor,
            front,
            admission,
            backend,
            wake: Arc::new(wake),
            lease,
            isolation,
        },
        events,
    ))
}

#[derive(Clone)]
pub(crate) struct PageNotifications {
    front: Arc<Connection>,
    admission: Arc<Semaphore>,
}

pub(crate) struct StockInstallPermit(watch::Receiver<Handoff>);

impl StockInstallPermit {
    pub(crate) fn is_current(&self) -> bool {
        *self.0.borrow() == Handoff::Token && matches!(self.0.has_changed(), Ok(false))
    }

    #[cfg(test)]
    pub(crate) fn fixture() -> (Self, impl Fn() + Send + Sync + 'static) {
        let (sender, receiver) = watch::channel(Handoff::Token);
        (Self(receiver), move || {
            sender.send_replace(Handoff::NoToken);
        })
    }
}

pub(crate) struct PageReadiness {
    pub(crate) install: Option<StockInstallPermit>,
    pub(crate) editor: EditorProcess,
}

pub(crate) struct EditorCreationPermit {
    isolation: Arc<Isolation>,
    admission: Arc<Semaphore>,
    editor: EditorProcess,
}

impl EditorCreationPermit {
    pub(crate) fn editor(&self) -> EditorProcess {
        self.editor
    }

    pub(crate) fn is_current(&self) -> bool {
        let library = &self.isolation.library;
        !self.admission.is_closed()
            && self.editor.is_current()
            && crate::native_capture::check_directory_path(library.editor_directory(), library.editor_path()).is_ok()
            && library.verify_editor(self.editor.pid()).is_ok()
    }
}

impl PageNotifications {
    pub(crate) fn is_live(&self) -> bool {
        !self.admission.is_closed()
    }

    pub(crate) async fn first_creation(&self) -> Option<EditorCreationPermit> {
        let ready = self.ready().await?;
        let iface = self.front.object_server().interface::<_, StockFront>(PATH).await.ok()?;
        let guard = iface.get().await;
        let permit = EditorCreationPermit {
            isolation: guard.0.isolation.clone()?,
            admission: self.admission.clone(),
            editor: ready.editor,
        };
        permit.is_current().then_some(permit)
    }

    pub(crate) async fn ready(&self) -> Option<PageReadiness> {
        tokio::time::timeout(Duration::from_secs(2), async {
            let control = fdo::DBusProxy::new(&self.front).await.ok()?;
            let owner = control.get_name_owner(NAME.try_into().ok()?).await.ok()?;
            if self.front.unique_name()?.as_str() != owner.as_str() || !self.is_live() {
                return None;
            }
            let iface = self
                .front
                .object_server()
                .interface::<_, StockFront>(PATH)
                .await
                .ok()?;
            let iface = iface.get().await;
            iface.0.editor_peer.destination()?;
            let install = if iface.0.isolation.is_some() { None } else {
                iface.0.backend().ok()
                    .map(|backend| StockInstallPermit(backend.auth_acknowledged.subscribe()))
                    .filter(StockInstallPermit::is_current)
            };
            Some(PageReadiness {
                install,
                editor: iface.0.editor_peer.process(),
            })
        })
        .await
        .ok()
        .flatten()
    }

    pub(crate) async fn editor(&self, doc: &str, page: &str, still_current: impl FnOnce() -> bool) -> zbus::Result<()> {
        self.editor_changed(doc, vec![format!("{doc}/{page}.rm")], still_current).await
    }

    pub(crate) async fn editor_metadata(&self, doc: &str, still_current: impl FnOnce() -> bool) -> zbus::Result<()> {
        self.editor_changed(doc, vec![format!("{doc}.metadata")], still_current).await
    }

    pub(crate) async fn editor_page_list(&self, doc: &str, still_current: impl FnOnce() -> bool) -> zbus::Result<()> {
        self.editor_changed(doc, vec![format!("{doc}.content"), format!("{doc}.metadata")], still_current).await
    }

    async fn editor_changed(&self, doc: &str, changed_paths: Vec<String>, still_current: impl FnOnce() -> bool) -> zbus::Result<()> {
        let iface = self
            .front
            .object_server()
            .interface::<_, StockFront>(PATH)
            .await?;
        let guard = iface.get().await;
        let editor = guard
            .0
            .editor_peer
            .destination()
            .ok_or_else(|| io::Error::other("editor is unavailable"))?;
        let id = (doc.as_bytes().to_vec(),);
        let changed: Paths = (changed_paths.into_iter().map(String::into_bytes).collect(),);
        let deleted: Paths = (Vec::new(),);
        if !still_current() {
            return Err(io::Error::new(io::ErrorKind::WouldBlock, "native page changed before editor reload").into());
        }
        self.front
            .emit_signal(
                Some(editor),
                PATH,
                IFACE,
                "documentFinished",
                &(id, changed, deleted),
            )
            .await
    }

    pub(crate) async fn stock(&self, doc: &str, still_current: impl FnOnce() -> bool) -> zbus::Result<()> {
        let iface = self
            .front
            .object_server()
            .interface::<_, StockFront>(PATH)
            .await?;
        let guard = iface.get().await;
        if guard.0.isolation.is_some() {
            return Err(io::Error::other("isolated stock work requires a reconciled generation").into());
        }
        let endpoint = guard.0.backend()?;
        if *endpoint.auth_acknowledged.borrow() != Handoff::Token {
            return Err(io::Error::other("stock auth handoff is pending").into());
        }
        let work: Work = (vec![doc.to_owned()], Vec::new(), Vec::new(), false);
        let proxy = Proxy::new(&endpoint.connection, endpoint.owner.as_str(), PATH, IFACE).await?;
        if *endpoint.auth_acknowledged.borrow() != Handoff::Token || !still_current() {
            return Err(io::Error::new(io::ErrorKind::WouldBlock, "stock sync request expired").into());
        }
        proxy.call("execute", &(work,)).await
    }
}

pub(crate) struct BrokerOptions<'a> {
    pub(crate) publish_pages: bool,
    pub(crate) working_copy: Option<&'a Path>,
    pub(crate) migration: Option<StockMigration>,
    pub(crate) recover_to_relay: bool,
    pub(crate) create_in_editor: bool,
    pub(crate) create_in_stock: bool,
    pub(crate) stage_editor_pages: bool,
    pub(crate) publish_live_editor: bool,
    pub(crate) publish_stock_ink: bool,
    pub(crate) cloud_approval: Option<&'a Path>,
    pub(crate) ready: Option<service::Ready>,
}

pub(crate) async fn observe(
    stock_path: &Path,
    library: &Path,
    config: &PathBuf,
    options: BrokerOptions<'_>,
) -> ObserveResult {
    let BrokerOptions {
        publish_pages, working_copy, migration, recover_to_relay, create_in_editor,
        create_in_stock, stage_editor_pages, publish_live_editor, publish_stock_ink, cloud_approval, ready,
    } = options;
    use tokio::signal::unix::{signal, SignalKind};
    let (isolation, capture) = if let Some(path) = working_copy {
        if publish_pages && migration.is_none() {
            return Err(io::Error::other("isolated page publication requires a verified stock migration").into());
        }
        let isolated = StockLibrary::open(path, library)?;
        let parent = config.parent().ok_or_else(|| io::Error::other("missing Weft configuration directory"))?;
        crate::native_capture::open_separate_capture_directory(parent, path)?;
        let retention = parent.join(format!("isolated-stock-{}", isolated.retention_key()?));
        crate::stock_observer::private_directory(&retention)?;
        crate::native_capture::open_separate_capture_directory(&retention, path)?;
        let (events, _) = crate::stock_events::broker_wakes(None);
        let editor_wake = Box::new(events.file_waker());
        let editor_state = retention.join("editor");
        let stock_state = retention.join("stock");
        crate::stock_observer::private_directory(&editor_state)?;
        crate::stock_observer::private_directory(&stock_state)?;
        let pairing = std::fs::read(config)?;
        if ready.as_ref().is_some_and(|service| !service.confirms_pairing(&pairing)) {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "paired relay configuration has changed").into());
        }
        let cloud = cloud_approval.map(|approval| {
            let migration = migration.as_ref().ok_or_else(|| io::Error::other("stock cloud requires a verified migration"))?;
            cloud_link::CloudLink::open(approval, &migration.observed_sha256, config, &pairing)
        }).transpose()?;
        if ready.as_ref().is_some_and(|service| {
            !cloud.as_ref().is_some_and(|approval| service.confirms_approval(approval))
        }) {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "stock cloud approval has changed").into());
        }
        (Some(Arc::new(Isolation { library: isolated, editor_wake, cloud })), Some((events, editor_state, stock_state, pairing)))
    } else { (None, None) };
    let creation_root = isolation.as_ref().map(|isolated| -> io::Result<PathBuf> {
        let parent = isolated.library.path().parent().ok_or_else(|| io::Error::other("missing stock library parent"))?;
        Ok(parent.join(format!(".weft-stock-creations-{}", isolated.library.stock_key()?)))
    }).transpose()?;
    let (delivery, sender, mirror) = match (&isolation, &capture) {
        (Some(isolated), Some((_, _, stock_state, pairing))) if publish_pages || create_in_stock => {
            let epoch = if publish_stock_ink {
                Some(stock_epoch(
                    migration.as_ref().ok_or_else(|| io::Error::other("stock ink requires a verified migration"))?,
                    &isolated.library.retention_key()?,
                )?)
            } else {
                None
            };
            let writes = Arc::new(RelayWrites::open(isolated, stock_state, config, pairing, epoch.as_deref())?);
            let mirror = match (&creation_root, create_in_stock) {
                (Some(root), true) => Some(Arc::new(StockCreations::open(isolated.clone(), root, config, pairing)?)),
                _ => None,
            };
            let (sender, receiver) = mpsc::channel(1);
            let client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(3))
                .build()?;
            let delivery = RuntimeWrites {
                writes: writes.clone(), receiver, path: stock_path,
                image: Executable::at(stock_path)?, client, creations: mirror.clone(),
            };
            (Some(delivery), Some((writes, sender)), mirror)
        }
        _ => (None, None, None),
    };
    let editor_writes = if stage_editor_pages {
        let (_, _, _, pairing) = capture.as_ref().ok_or_else(|| io::Error::other("editor page staging requires an isolated stock library"))?;
        if migration.is_none() {
            return Err(io::Error::other("editor page staging requires a verified migration").into());
        }
        Some(Arc::new(RelayWrites::editor(library, config, pairing)?))
    } else {
        None
    };
    let first_delivery = if create_in_editor {
        let isolated = isolation.as_ref().ok_or_else(|| io::Error::other("first delivery requires an isolated stock library"))?;
        let migration = migration.as_ref().ok_or_else(|| io::Error::other("first delivery requires a verified migration"))?;
        let parent = config.parent().ok_or_else(|| io::Error::other("missing Weft configuration directory"))?;
        let journal = parent.join(format!("first-delivery-{}", isolated.library.editor_key()?));
        crate::stock_observer::private_directory(&journal)?;
        crate::native_capture::open_separate_capture_directory(&journal, library)?;
        Some((journal, retained_document_ids(migration)?))
    } else {
        None
    };
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let admission = Arc::new(Semaphore::new(Semaphore::MAX_PERMITS));
    let gate = admission.clone();
    let (stopped, mut shutdown) = tokio::sync::oneshot::channel();
    let listener = tokio::spawn(async move {
        tokio::select! { _ = terminate.recv() => (), _ = interrupt.recv() => () }
        gate.close();
        let _ = stopped.send(());
    });
    let pending = if let Some(migration) = migration {
        let (_, _, stock_state, pairing) = capture.as_ref().ok_or_else(|| {
            io::Error::other("stock migration requires an isolated working copy")
        })?;
        let pairing_key = crate::store::sha256_hex(pairing);
        let journal = stock_state.join(format!("migration-{pairing_key}"));
        crate::stock_observer::private_directory(&journal)?;
        Some(PendingMigration {
            work: migration,
            journal,
            config: config.clone(),
            pairing: pairing.clone(),
            recover_to_relay,
        })
    } else {
        None
    };
    let result = match start(stock_path, admission.clone(), isolation.clone(), pending,
        creation_root.as_deref().zip(capture.as_ref()).map(|(root, (_, _, _, pairing))| (root, config.as_path(), pairing.as_slice()))
    ).await {
        Ok((broker, events, worker, mut stock_recovery)) => {
            if let (Some(recovery), Some((writes, _))) = (&mut stock_recovery, &sender) {
                recovery.track_relay_writes(writes.clone());
            }
            if let (Some(recovery), Some(creations)) = (&mut stock_recovery, &mirror) {
                recovery.track_creations(creations.clone());
            }
            let notifications = PageNotifications {
                front: broker.front.clone(),
                admission: broker.admission.clone(),
            };
            let editor_return = editor_writes.clone().map(|writes| (writes, Some(broker.editor)));
            let stock_return = sender.as_ref().filter(|_| publish_stock_ink).map(|(writes, _)| (writes.clone(), None));
            let recovery_home = capture.as_ref().map(|(_, editor_state, _, _)| editor_state.clone());
            let isolated_editor = publish_live_editor.then_some(&notifications);
            let collect = async {
                if let (Some(isolation), Some((editor_events, editor_state, stock_state, pairing))) = (isolation, capture) {
                    let stock = &isolation.library;
                    tokio::select! {
                        result = crate::stock_observer::retain_isolated(library, stock.editor_directory(), config, editor_events, &editor_state, &pairing, None, editor_return) => result,
                        result = crate::stock_observer::retain_isolated(stock.path(), stock.directory(), config, events, &stock_state, &pairing, stock_recovery, stock_return) => result,
                    }
                } else {
                    crate::stock_observer::run(library, config, events).await
                }
            };
            let announced = ready.map_or(Ok(()), service::Ready::notify);
            run_session(
                broker,
                worker,
                delivery,
                async {
                    announced?;
                    tokio::select! {
                        result = collect => result,
                        _ = crate::cloud::paired::stage(
                            library,
                            config,
                            (publish_pages && sender.is_none()).then_some(&notifications),
                            isolated_editor,
                            recovery_home.as_deref(),
                            sender.as_ref().filter(|_| publish_pages).map(|(writes, sender)| (writes.as_ref(), sender)),
                            editor_writes.as_deref(),
                            first_delivery.as_ref().map(|(journal, retained)| (&notifications, journal.as_path(), retained)),
                            mirror.as_deref().zip(sender.as_ref().map(|(_, sender)| sender)),
                        ) => unreachable!(),
                    }
                },
                async {
                    let _ = shutdown.await;
                },
            )
            .await
        }
        Err(_) if shutdown.try_recv().is_ok() => Ok(()),
        Err(error) => Err(error),
    };
    listener.abort();
    result
}

pub(crate) async fn verify_library(
    stock_path: &Path,
    working_copy: &Path,
    live: &Path,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if crate::dbus::Profile::detect(stock_path)? != crate::dbus::Profile::Current {
        return Err(io::Error::other("unsupported stock sync interface").into());
    }
    let image = Executable::at(stock_path)?;
    let editor = EditorProcess::current(Executable::at(Path::new("/usr/bin/xochitl"))?).await?;
    let library = StockLibrary::open(working_copy, live)?;
    library.verify_editor(editor.pid())?;
    let lease = Lease::acquire()?;
    let (mut session, _, pid) = Session::start(stock_path, &lease, Some(&library), None).await?;
    let verified = (|| -> io::Result<()> {
        if Executable::at(Path::new(&format!("/proc/{pid}/exe")))? != image || !editor.is_current() {
            return Err(io::Error::other("stock or editor process changed during library verification"));
        }
        library.verify_editor(editor.pid())
    })();
    let stopped = session.stop().await;
    verified.and(stopped)?;
    Ok(())
}

type ObserveResult = Result<(), Box<dyn std::error::Error + Send + Sync>>;

struct RuntimeWrites<'a> {
    writes: Arc<RelayWrites>,
    receiver: mpsc::Receiver<Vec<StockWork>>,
    creations: Option<Arc<StockCreations>>,
    path: &'a Path,
    image: Executable,
    client: reqwest::Client,
}

async fn next_stock_writes(delivery: Option<&mut RuntimeWrites<'_>>) -> Vec<StockWork> {
    if let Some(delivery) = delivery {
        if let Some(batch) = delivery.receiver.recv().await {
            return batch;
        }
    }
    std::future::pending().await
}

enum ApprovedWork {
    Page(StockWrite, Option<Vec<String>>, std::time::Instant),
    Creation(String, CreationProof),
    Move(crate::cloud::paired::parent_moves::StockMove, Option<crate::cloud::paired::parent_moves::Permission>),
}

async fn run_session(
    broker: Broker,
    mut worker: Worker,
    mut delivery: Option<RuntimeWrites<'_>>,
    observe: impl std::future::Future<Output = ObserveResult>,
    shutdown: impl std::future::Future<Output = ()>,
) -> ObserveResult {
    let mut connection = MessageStream::from(broker.front.as_ref());
    tokio::pin!(observe, shutdown);
    let cloud = broker.isolation.as_ref().and_then(|isolated| isolated.cloud.as_ref());
    let cloud_revoked = cloud_link::CloudLink::wait_for_revocation(cloud);
    tokio::pin!(cloud_revoked);
    let result = loop {
        tokio::select! {
            biased;
            _ = &mut shutdown => break Ok(()),
            error = &mut cloud_revoked => break Err(error.into()),
            result = worker.session.wait() => break result.map_err(Into::into),
            _ = worker.signals.as_mut().expect("running stock signal task") => {
                worker.signals.take();
                break Err(io::Error::other("stock broker lost its stock D-Bus connection").into());
            },
            _ = async { while connection.next().await.is_some_and(|message| message.is_ok()) {} } =>
                break Err(io::Error::other("stock broker lost its D-Bus connection").into()),
            result = &mut observe => break result,
            batch = async {
                if let Some(cloud) = cloud {
                    cloud.wait_for_first_sync().await;
                }
                next_stock_writes(delivery.as_mut()).await
            } => {
                let writes = delivery.as_ref().expect("stock write queue");
                if let Err(error) = broker.park(worker).await {
                    stop_front(&broker).await;
                    if cloud.is_some_and(cloud_link::CloudLink::is_revoked) {
                        eprintln!("stock shutdown: {error}");
                        return Err(cloud_link::CloudLink::revocation().into());
                    }
                    return Err(error.into());
                }
                let checks = batch.into_iter().map(|work| async move {
                    match work {
                        StockWork::Page(page) => {
                            let excluded = if page.install {
                                crate::cloud::paired::revalidate_page_write(
                                    &writes.writes, &writes.client, &page.doc, &page.page, &page.job,
                                ).await
                            } else {
                                None
                            };
                            ApprovedWork::Page(page, excluded, std::time::Instant::now() + Duration::from_secs(3))
                        }
                        StockWork::Creation(doc) => {
                            let proof = if let Some(queue) = &writes.creations {
                                crate::cloud::paired::confirm_stock_creation(queue, &writes.client, &doc).await
                            } else {
                                CreationProof::Waiting
                            };
                            ApprovedWork::Creation(doc, proof)
                        }
                        StockWork::Move(job) => {
                            let permission = crate::cloud::paired::parent_moves::confirm_stock_move(&writes.writes, &writes.client, &job).await;
                            ApprovedWork::Move(job, permission)
                        }
                    }
                });
                let authorized = || !broker.admission.is_closed()
                    && !cloud.is_some_and(cloud_link::CloudLink::is_revoked);
                let mut created = false;
                for work in futures_util::future::join_all(checks).await {
                    if !authorized() { break; }
                    match work {
                        ApprovedWork::Page(page, excluded, expires) => {
                            if let Err(error) = writes.writes.apply(&page.doc, &page.page, &page.job, excluded.as_deref().map(|scope| (scope, expires)), authorized) {
                                eprintln!("stock relay install {}/{}: {error}", page.doc, page.page);
                            }
                        }
                        ApprovedWork::Creation(doc, proof) => {
                            created = true;
                            if let Some(queue) = &writes.creations {
                                if let Err(error) = queue.apply(&doc, proof, &authorized) {
                                    eprintln!("stock document creation {doc}: {error}");
                                }
                            }
                        }
                        ApprovedWork::Move(job, Some(permission)) => {
                            if let Err(error) = crate::cloud::paired::parent_moves::apply_stock_move(&writes.writes, job, permission, authorized) {
                                if error.kind() != io::ErrorKind::WouldBlock { eprintln!("stock parent move: {error}"); }
                            }
                        }
                        ApprovedWork::Move(_, None) => (),
                    }
                }
                if created && authorized() {
                    if let Some(queue) = &writes.creations {
                        if let Err(error) = queue.recover(&authorized) {
                            stop_front(&broker).await;
                            return Err(error.into());
                        }
                    }
                }
                if broker.admission.is_closed() {
                    stop_front(&broker).await;
                    return Ok(());
                }
                match broker.resume(writes.path, writes.image).await {
                    Ok(restarted) => worker = restarted,
                    Err(error) => {
                        stop_front(&broker).await;
                        return Err(error);
                    }
                }
            },
        }
    };
    stop_front(&broker).await;
    let stopped = broker.park(worker).await;
    if let Err(error) = &stopped {
        eprintln!("stock shutdown: {error}");
    }
    if cloud.is_some_and(cloud_link::CloudLink::is_revoked) {
        return Err(cloud_link::CloudLink::revocation().into());
    }
    result.and(stopped.map_err(Into::into))
}

async fn stop_front(broker: &Broker) {
    broker.admission.close();
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        broker.front.as_ref().clone().close(),
    )
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stock_admission_requires_a_success_status() {
        let status = |name, value| {
            Message::signal(PATH, IFACE, name)
                .unwrap()
                .build(&((value,), ""))
                .unwrap()
        };
        assert!(stock_succeeded(&status("syncStatusChanged", 1_i32)));
        assert!(!stock_succeeded(&status("syncStatusChanged", 0_i32)));
        assert!(!stock_succeeded(&status("syncStatusChanged", 7_i32)));
        assert!(!stock_succeeded(&status("documentProgress", 1_i32)));
    }

    #[tokio::test]
    #[ignore = "requires the isolated Paper Pro fixture and tablet Qt libraries"]
    async fn paired_store_writes_with_stock_running_before_its_first_request() {
        use crate::store::{sha256_hex, Store, WriteError};
        use std::{fs, io::Write, os::unix::fs::PermissionsExt, process::Stdio};
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};

        assert_eq!(std::env::var("WEFT_TEST_STOCK_STORE").as_deref(), Ok("1"));
        for (kind, variable) in [
            ("pid", "HOST_PID_NS"),
            ("mnt", "HOST_MOUNT_NS"),
            ("net", "HOST_NET_NS"),
        ] {
            assert_ne!(
                fs::read_link(format!("/proc/self/ns/{kind}")).unwrap(),
                PathBuf::from(std::env::var(variable).unwrap())
            );
        }
        const DOC: &str = "11111111-1111-4111-a111-111111111111";
        const PAGE: &str = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
        let root = Path::new(crate::native_capture::LIVE_ROOT);
        for (path, label) in [
            (root, "NATIVE"),
            (Path::new("/home/root"), "HOME"),
            (Path::new("/tmp"), "TMP"),
            (Path::new("/run"), "RUN"),
            (Path::new("/work"), "WORK"),
        ] {
            let m = fs::symlink_metadata(path).unwrap();
            assert!(m.is_dir());
            assert_eq!(
                format!("{}:{}", m.dev(), m.ino()),
                std::env::var(format!("WEFT_LAB_{label}")).unwrap()
            );
        }
        let create = |path: &Path, bytes: &[u8]| {
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)
                .unwrap()
                .write_all(bytes)
                .unwrap();
        };
        fs::create_dir_all("/run/weft-sync-write-lab/store").unwrap();
        fs::create_dir(root.join(DOC)).unwrap();
        let metadata = root.join(format!("{DOC}.metadata"));
        let content = root.join(format!("{DOC}.content"));
        let native = root.join(DOC).join(format!("{PAGE}.rm"));
        let tree = root.join(".tree");
        let original_metadata =
            br#"{"type":"DocumentType","visibleName":"Store fixture","parent":""}"#;
        let original_content =
            br#"{"fileType":"notebook","pages":["aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa"]}"#;
        create(&metadata, original_metadata);
        create(&content, original_content);
        create(&tree, b"stock index fixture");
        let before = fs::read("/work/store-before.rm").unwrap();
        let incoming = fs::read("/work/store-incoming.rm").unwrap();
        let base = sha256_hex(&before);
        create(&native, &before);
        fs::set_permissions(&native, fs::Permissions::from_mode(0o640)).unwrap();

        let mut editor_bus = tokio::process::Command::new("/usr/bin/dbus-daemon")
            .args([
                "--config-file=/work/editor.conf",
                "--nofork",
                "--print-address=1",
            ])
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut editor_address = String::new();
        let mut bus_output = BufReader::new(editor_bus.stdout.take().unwrap());
        tokio::time::timeout(
            Duration::from_secs(2),
            bus_output.read_line(&mut editor_address),
        )
        .await
        .unwrap()
        .unwrap();
        let editor_address = editor_address.trim();
        let editor = Builder::address(editor_address)
            .unwrap()
            .build()
            .await
            .unwrap();
        let front = Arc::new(
            Builder::address(editor_address)
                .unwrap()
                .build()
                .await
                .unwrap(),
        );
        let process = EditorProcess::pin(
            std::process::id(),
            Executable::at(Path::new("/proc/self/exe")).unwrap(),
        )
        .unwrap();
        let admission = Arc::new(Semaphore::new(Semaphore::MAX_PERMITS));
        let (broker, _) = attach_front(front.clone(), process, admission.clone(), None)
            .await
            .unwrap();
        let stock_path = Path::new("/usr/bin/rm-sync");
        let mut worker = broker
            .resume(stock_path, Executable::at(stock_path).unwrap())
            .await
            .unwrap();
        let stock_pid = worker.session.stock_pid();
        let stock = match &*broker.backend.read().await {
            Backend::Running(endpoint) => endpoint.connection.clone(),
            _ => panic!("fixture worker missing"),
        };
        let store = Store::new(root.to_owned());
        for probe in [DOC, "--test-library-lock"] {
            let mut qt = tokio::process::Command::new("/work/qt-lab-lock.bin")
                .arg(probe)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .unwrap();
            let mut reply = [0; 7];
            tokio::time::timeout(
                Duration::from_secs(2),
                qt.stdout.as_mut().unwrap().read_exact(&mut reply),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(&reply, b"LOCKED\n");
            let busy = store
                .write_paired_page(
                    DOC,
                    PAGE,
                    &base,
                    &incoming,
                    |_, _| panic!("contended write reached journal"),
                    || Ok(()),
                )
                .await;
            assert!(
                matches!(busy, Err(WriteError::Io(error)) if error.kind() == io::ErrorKind::WouldBlock)
            );
            drop(qt.stdin.take());
            assert!(qt.wait().await.unwrap().success());
            assert_eq!(fs::read(&native).unwrap(), before);
        }

        let stale = store
            .write_paired_page(
                DOC,
                PAGE,
                &base,
                &incoming,
                |_, _| fs::write(&content, br#"{"fileType":"notebook","pages":[]}"#),
                || Ok(()),
            )
            .await;
        assert!(
            matches!(stale, Err(WriteError::Io(error)) if error.kind() == io::ErrorKind::WouldBlock)
        );
        assert_eq!(fs::read(&native).unwrap(), before);
        fs::write(&content, original_content).unwrap();
        let changed_permit = store
            .write_paired_page(
                DOC,
                PAGE,
                &base,
                &incoming,
                |_, _| Ok(()),
                || {
                    Err(io::Error::new(
                        io::ErrorKind::WouldBlock,
                        "fixture authorization changed",
                    ))
                },
            )
            .await;
        assert!(
            matches!(changed_permit, Err(WriteError::Io(error)) if error.kind() == io::ErrorKind::WouldBlock)
        );
        assert_eq!(fs::read(&native).unwrap(), before);

        let journal = Path::new("/work/store-install.json");
        let started = tokio::time::Instant::now();
        let mut journaled_stamp = None;
        let (revision, installed) = store
            .write_paired_page(
                DOC,
                PAGE,
                &base,
                &incoming,
                |prior, staged| {
                    assert!(!prior.installed_from(staged));
                    journaled_stamp = Some(staged.clone());
                    for probe in [DOC, "--test-library-lock"] {
                        let status = std::process::Command::new("/work/qt-lab-lock.bin")
                            .arg(probe)
                            .stdin(Stdio::null())
                            .status()?;
                        assert_eq!(
                            status.code(),
                            Some(75),
                            "Qt acquired a lock during a Store write"
                        );
                    }
                    crate::store::atomic_write_durable(
                        journal,
                        format!("{}\n{}\n", base, sha256_hex(&incoming)).as_bytes(),
                    )
                },
                || Ok(()),
            )
            .await
            .unwrap();
        assert_eq!(revision, sha256_hex(&incoming));
        assert!(installed.installed_from(journaled_stamp.as_ref().unwrap()));
        assert!(installed == store.read_paired_page(DOC, PAGE).unwrap().1);
        assert_eq!(fs::read(&native).unwrap(), incoming);
        assert_eq!(fs::read(&metadata).unwrap(), original_metadata);
        assert_eq!(fs::read(&content).unwrap(), original_content);
        assert_eq!(fs::read(&tree).unwrap(), b"stock index fixture");
        assert_eq!(
            fs::metadata(&native).unwrap().permissions().mode() & 0o777,
            0o640
        );
        assert_eq!(
            fs::read_to_string(journal).unwrap(),
            format!("{base}\n{revision}\n")
        );
        crate::cloud::paired::test_publish(
            &store,
            &PageNotifications { front, admission },
            &editor,
            DOC,
            PAGE,
            &incoming,
            &before,
        )
        .await;
        let control = fdo::DBusProxy::new(&stock).await.unwrap();
        let stock = Proxy::new(&stock, NAME, PATH, IFACE).await.unwrap();
        let work: Work = (vec![DOC.into()], Vec::new(), Vec::new(), false);
        stock.call::<_, _, ()>("execute", &(work,)).await.unwrap();
        let owner = control
            .get_name_owner(NAME.try_into().unwrap())
            .await
            .unwrap();
        assert_eq!(
            control
                .get_connection_unix_process_id(owner.as_ref().into())
                .await
                .unwrap(),
            stock_pid
        );
        assert!(worker.session.stock_is_running().unwrap());
        println!(
            "Native Store write and post-write stock request used one worker, elapsed {} ms",
            started.elapsed().as_millis()
        );
        broker.park(worker).await.unwrap();
        editor_bus.kill().await.unwrap();
    }

    #[tokio::test]
    #[ignore = "requires genuine rm-sync with a disposable library and private buses"]
    async fn isolated_stock_worker_receives_a_request_from_the_pinned_editor() {
        let front_address = std::env::var("WEFT_TEST_EDITOR_BUS").unwrap();
        let stock_path = Path::new("/usr/bin/rm-sync");
        let editor = Builder::address(front_address.as_str())
            .unwrap()
            .build()
            .await
            .unwrap();
        let front = Arc::new(
            Builder::address(front_address.as_str())
                .unwrap()
                .build()
                .await
                .unwrap(),
        );
        let rule = zbus::MatchRule::builder()
            .msg_type(Type::Signal)
            .path(PATH)
            .unwrap()
            .interface(IFACE)
            .unwrap()
            .member("requestTokenRefresh")
            .unwrap()
            .build();
        let mut events = MessageStream::for_match_rule(rule, &editor, Some(2))
            .await
            .unwrap();
        let owner = editor.unique_name().unwrap().to_owned();
        let admission = Arc::new(Semaphore::new(Semaphore::MAX_PERMITS));
        let stock_image = Executable::at(stock_path).unwrap();
        let fixture_image = Executable::at(Path::new("/proc/self/exe")).unwrap();
        let editor_process = EditorProcess::pin(std::process::id(), fixture_image).unwrap();
        let already_owned = Builder::address(front_address.as_str())
            .unwrap()
            .build()
            .await
            .unwrap();
        already_owned
            .request_name_with_flags(NAME, fdo::RequestNameFlags::AllowReplacement.into())
            .await
            .unwrap();
        let contender = Arc::new(
            Builder::address(front_address.as_str())
                .unwrap()
                .build()
                .await
                .unwrap(),
        );
        assert!(attach_front(contender, editor_process, admission.clone(), None)
            .await
            .is_err());
        assert_eq!(
            fdo::DBusProxy::new(&already_owned)
                .await
                .unwrap()
                .get_name_owner(NAME.try_into().unwrap())
                .await
                .unwrap()
                .as_str(),
            already_owned.unique_name().unwrap().as_str()
        );
        already_owned.release_name(NAME).await.unwrap();
        let (broker, _) = attach_front(front, editor_process, admission, None)
            .await
            .unwrap();
        let worker = broker.resume(stock_path, stock_image).await.unwrap();
        let stock_pid = worker.session.stock_pid();
        let front_owner = broker.front.unique_name().unwrap().to_owned();
        assert!(Lease::acquire().is_err());
        assert!(
            matches!(tokio::time::timeout(Duration::from_secs(2), events.next()).await,
                Ok(Some(Ok(event))) if event.header().member().is_some_and(|member| member.as_str() == "requestTokenRefresh")
            )
        );

        let other = Builder::address(front_address.as_str())
            .unwrap()
            .build()
            .await
            .unwrap();
        let untrusted = Proxy::new(&other, NAME, PATH, IFACE).await.unwrap();
        untrusted
            .call::<_, _, ()>("networkAvailabilityChanged", &(false,))
            .await
            .unwrap();
        let iface = broker
            .front
            .object_server()
            .interface::<_, StockFront>(PATH)
            .await
            .unwrap();
        assert!(iface.get().await.0.editor_peer.pinned.get().is_none());
        let refused = tokio::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "stock_broker::tests::isolated_non_editor_cannot_bind",
                "--include-ignored",
                "--nocapture",
            ])
            .env("WEFT_TEST_WRONG_EDITOR", "1")
            .output()
            .await
            .unwrap();
        assert!(
            refused.status.success(),
            "{}",
            String::from_utf8_lossy(&refused.stdout)
        );
        assert!(iface.get().await.0.editor_peer.pinned.get().is_none());
        let trusted = Proxy::new(&editor, NAME, PATH, IFACE).await.unwrap();
        let rejected = trusted
            .call::<_, _, ()>("authTokenChanged", &("invalid",))
            .await;
        assert!(matches!(
            rejected,
            Err(zbus::Error::MethodError(name, _, _)) if name.as_str() == "org.freedesktop.DBus.Error.AccessDenied"
        ));
        assert!(iface.get().await.0.editor_peer.pinned.get().is_none());
        let work: Work = (
            vec!["33333333-3333-4333-a333-333333333333".into()],
            Vec::new(),
            Vec::new(),
            false,
        );
        trusted
            .call::<_, _, ()>("execute", &(work.clone(),))
            .await
            .unwrap();
        assert_eq!(iface.get().await.0.editor_peer.pinned.get(), Some(&owner));
        assert!(
            matches!(tokio::time::timeout(Duration::from_secs(3), events.next()).await,
                Ok(Some(Ok(event))) if event.header().member().is_some_and(|member| member.as_str() == "requestTokenRefresh")
            )
        );
        let logged_out = (false, Vec::<u8>::new(), ((0_i32,), String::new()));
        trusted
            .call::<_, _, ()>("authTokenChanged", &(logged_out.clone(),))
            .await
            .unwrap();
        assert!(iface
            .get()
            .await
            .0
            .backend()
            .unwrap()
            .auth_acknowledged
            .borrow()
            .permits_work(false));
        assert!(!iface
            .get()
            .await
            .0
            .backend()
            .unwrap()
            .auth_acknowledged
            .borrow()
            .permits_work(true));
        assert!(matches!(
            untrusted.call::<_, _, ()>("networkAvailabilityChanged", &(false,)).await,
            Err(zbus::Error::MethodError(name, _, _)) if name.as_str() == "org.freedesktop.DBus.Error.AccessDenied"
        ));

        let parked = tokio::time::Instant::now();
        broker.park(worker).await.unwrap();
        println!(
            "Stopped and reaped both stock processes in {} ms",
            parked.elapsed().as_millis()
        );
        assert!(!Path::new(&format!("/proc/{stock_pid}")).exists());
        assert!(Lease::acquire().is_err());
        assert_eq!(iface.get().await.0.editor_peer.pinned.get(), Some(&owner));
        assert_eq!(
            fdo::DBusProxy::new(&editor)
                .await
                .unwrap()
                .get_name_owner(NAME.try_into().unwrap())
                .await
                .unwrap()
                .as_str(),
            front_owner.as_str()
        );
        assert!(
            matches!(trusted.call::<_, _, ()>("execute", &(work.clone(),)).await,
            Err(zbus::Error::MethodError(name, _, _)) if name.as_str() == "org.freedesktop.DBus.Error.Failed")
        );
        println!("Editor bus owner stayed available with the stock worker reaped");
        let resumed = tokio::time::Instant::now();
        let worker = broker.resume(stock_path, stock_image).await.unwrap();
        println!(
            "Verified the new local stock process in {} ms",
            resumed.elapsed().as_millis()
        );
        let next_pid = worker.session.stock_pid();
        assert_ne!(stock_pid, next_pid);
        assert!(!iface
            .get()
            .await
            .0
            .backend()
            .unwrap()
            .auth_acknowledged
            .borrow()
            .permits_work(false));
        assert!(
            matches!(tokio::time::timeout(Duration::from_secs(2), events.next()).await,
            Ok(Some(Ok(event))) if event.header().member().is_some_and(|member| member.as_str() == "requestTokenRefresh"))
        );
        {
            let work = (work,);
            let execute = trusted.call::<_, _, ()>("execute", &work);
            tokio::pin!(execute);
            assert!(
                tokio::time::timeout(Duration::from_millis(100), &mut execute)
                    .await
                    .is_err()
            );
            trusted
                .call::<_, _, ()>("authTokenChanged", &(logged_out,))
                .await
                .unwrap();
            execute.await.unwrap();
        }
        println!("The same editor peer handed authentication and work to the new stock worker");

        let mut front_stream = MessageStream::from(broker.front.as_ref());
        let service = tokio::spawn(run_session(
            broker,
            worker,
            None,
            std::future::pending(),
            std::future::pending(),
        ));
        drop(trusted);
        editor.close().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while front_stream
                .next()
                .await
                .is_some_and(|message| message.is_ok())
            {}
        })
        .await
        .unwrap();
        assert!(tokio::time::timeout(Duration::from_secs(4), service)
            .await
            .unwrap()
            .unwrap()
            .is_err());
        assert!(!Path::new(&format!("/proc/{next_pid}")).exists());
        assert!(Lease::acquire().is_ok());
    }

    #[tokio::test]
    #[ignore = "requires the isolated broker fixture"]
    async fn isolated_non_editor_cannot_bind() {
        assert_eq!(std::env::var("WEFT_TEST_WRONG_EDITOR").as_deref(), Ok("1"));
        let address = std::env::var("WEFT_TEST_EDITOR_BUS").unwrap();
        let connection = Builder::address(address.as_str())
            .unwrap()
            .build()
            .await
            .unwrap();
        let proxy = Proxy::new(&connection, NAME, PATH, IFACE).await.unwrap();
        let work: Work = (Vec::new(), Vec::new(), Vec::new(), false);
        assert!(matches!(proxy.call::<_, _, ()>("execute", &(work,)).await,
            Err(zbus::Error::MethodError(name, _, _)) if name.as_str() == "org.freedesktop.DBus.Error.AccessDenied"));
    }

    #[tokio::test]
    #[ignore = "the isolated tablet harness terminates this supervisor"]
    async fn isolated_stock_session_waits_for_supervisor_death() {
        assert_eq!(
            std::env::var("WEFT_TEST_SUPERVISOR_CRASH").as_deref(),
            Ok("1")
        );
        let lease = Lease::acquire().unwrap();
        let (mut session, _, stock_pid) = Session::start(Path::new("/usr/bin/rm-sync"), &lease, None, None)
            .await
            .unwrap();
        println!("SHADOW_CHILDREN {stock_pid} {}", session.bus_pid());
        use std::io::Write;
        std::io::stdout().flush().unwrap();
        std::future::pending::<()>().await;
        session.stop().await.unwrap();
    }
}
