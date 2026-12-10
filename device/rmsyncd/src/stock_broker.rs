//! Keep the native editor and stock sync on separate local buses.
//! Authenticate the two process identities before relaying anything.

use futures_util::StreamExt;
use std::{
    io,
    os::unix::fs::{FileTypeExt, MetadataExt},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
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
const STOCK_SOCKET: &str = "/run/weft-paired/stock.bus";
type Bytes = (Vec<u8>,);
type Paths = (Vec<Vec<u8>>,);
type Work = (Vec<String>, Vec<String>, Vec<String>, bool);
type Status = (i32,);
type Stats = (i32, i32, f64, i32, i32, bool, i32);
type Auth = (bool, Vec<u8>, (i32, String));
type Progress = (i32,);

struct StockBroker {
    upstream: Connection,
    stock_owner: zbus::names::OwnedUniqueName,
    editor_peer: zbus::names::OwnedUniqueName,
}

impl StockBroker {
    async fn backend(&self) -> fdo::Result<Proxy<'_>> {
        Proxy::new(&self.upstream, self.stock_owner.as_str(), PATH, IFACE)
            .await
            .map_err(|_| fdo::Error::Failed("stock sync proxy unavailable".into()))
    }
    async fn send<B: serde::ser::Serialize + zbus::zvariant::DynamicType>(
        &self,
        method: &'static str,
        body: B,
    ) -> fdo::Result<()> {
        tokio::time::timeout(
            Duration::from_secs(3),
            self.backend().await?.call(method, &body),
        )
        .await
        .map_err(|_| fdo::Error::Failed("stock sync request timed out".into()))?
        .map_err(|_| fdo::Error::Failed("stock sync request failed".into()))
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
    fn authorize_editor(&self, request: &Message) -> fdo::Result<()> {
        let header = request.header();
        if header
            .sender()
            .is_some_and(|sender| sender.as_str() == self.0.editor_peer.as_str())
        {
            Ok(())
        } else {
            Err(fdo::Error::AccessDenied("unexpected local peer".into()))
        }
    }

    async fn opaque_local(&self, incoming: &Message) -> fdo::Result<()> {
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
        let conn = &self.0.upstream;
        let stock = &self.0.stock_owner;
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
        conn.send(&msg).await.map_err(|_| {
            eprintln!("peer broker: stock handoff transport failed");
            failure()
        })?;
        eprintln!("peer broker: stock handoff sent");
        tokio::time::timeout(Duration::from_secs(3), async {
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
                    return Ok(());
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
        .map_err(|_| {
            eprintln!("peer broker: stock handoff reply timed out");
            failure()
        })?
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
        if self.authorize_editor(m).is_err() {
            return DispatchResult::new_async(c, m, async {
                Err::<(), _>(fdo::Error::AccessDenied("unexpected local peer".into()))
            });
        }
        if n.as_str() == "authTokenChanged" {
            return DispatchResult::new_async(c, m, async {
                self.authorize_editor(m)?;
                eprintln!("peer broker: verified editor sent a local sign-in handoff");
                if let Err(error) = self.opaque_local(m).await {
                    eprintln!("peer broker: local sign-in handoff did not complete");
                    return Err(error);
                }
                eprintln!("peer broker: stock acknowledged the local sign-in handoff");
                Ok::<(), fdo::Error>(())
            });
        }
        self.0.call(s, c, m, n)
    }
    fn call_mut<'a>(
        &'a mut self,
        s: &'a ObjectServer,
        c: &'a Connection,
        m: &'a Message,
        n: MemberName<'a>,
    ) -> DispatchResult<'a> {
        self.0.call_mut(s, c, m, n)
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
        let editor = iface.get().await.0.editor_peer.clone();
        Some(editor)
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
                if forward(&front, &signal).await.is_err() {
                    eprintln!("stock broker: stock signal rejected");
                } else {
                    wake(&signal);
                }
            }
        }
    }
    eprintln!("stock broker: stock owner changed or disconnected; closing the broker");
    let _ = front.as_ref().clone().close().await;
}

async fn close_on_editor_departure(front: Arc<Connection>, mut departure: MessageStream) {
    let _ = departure.next().await;
    eprintln!("stock broker: pinned editor disconnected; closing the broker");
    let _ = front.as_ref().clone().close().await;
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

#[derive(Clone, Copy)]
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
    ) -> zbus::Result<()> {
        let pid = bus
            .get_connection_unix_process_id(peer.as_ref().into())
            .await?;
        let uid = bus.get_connection_unix_user(peer.as_ref().into()).await?;
        let executable = Self::at(Path::new(&format!("/proc/{pid}/exe")))?;
        if uid == 0 && executable.device == self.device && executable.inode == self.inode {
            Ok(())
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
    front: Arc<Connection>,
    events: crate::stock_events::StockEvents,
}

async fn start(
    stock_path: &Path,
    editor: zbus::names::OwnedUniqueName,
) -> Result<Broker, Box<dyn std::error::Error>> {
    // The supervisor owns the private bus and starts the unmodified stock
    // worker there. Never connect the upstream to the editor's system bus.
    let socket = Path::new(STOCK_SOCKET);
    let directory = std::fs::symlink_metadata(socket.parent().expect("stock socket directory"))?;
    let endpoint = std::fs::symlink_metadata(socket)?;
    if !directory.is_dir()
        || directory.uid() != 0
        || directory.mode() & 0o077 != 0
        || !endpoint.file_type().is_socket()
        || endpoint.uid() != 0
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "expected a private stock bus",
        )
        .into());
    }
    let stock_image = Executable::at(stock_path)?;
    if crate::dbus::Profile::detect(stock_path)? != crate::dbus::Profile::Current {
        return Err(io::Error::other("unsupported stock sync interface").into());
    }
    let editor_image = Executable::at(Path::new("/usr/bin/xochitl"))?;

    let stock = Builder::address(format!("unix:path={STOCK_SOCKET}").as_str())?
        .build()
        .await?;
    let front = Arc::new(Builder::system()?.build().await?);
    attach(stock, front, stock_image, editor_image, editor).await
}

async fn attach(
    stock: Connection,
    front: Arc<Connection>,
    stock_image: Executable,
    editor_image: Executable,
    editor: zbus::names::OwnedUniqueName,
) -> Result<Broker, Box<dyn std::error::Error>> {
    let upstream_control = fdo::DBusProxy::new(&stock).await?;
    let front_control = fdo::DBusProxy::new(&front).await?;
    if upstream_control.get_id().await? == front_control.get_id().await? {
        return Err(io::Error::other("stock and editor must use separate buses").into());
    }

    let owners = watch_name_owner(&stock, NAME).await?;
    let editor_departure = watch_name_owner(&front, editor.as_str()).await?;
    let front_owners = watch_name_owner(&front, NAME).await?;
    let owner = upstream_control.get_name_owner(NAME.try_into()?).await?;
    stock_image.check(&upstream_control, &owner).await?;
    editor_image.check(&front_control, &editor).await?;
    let proxy = Proxy::new_owned(stock.clone(), owner.clone(), PATH, IFACE).await?;
    let signals = proxy.receive_all_signals().await?;

    front
        .object_server()
        .at(
            PATH,
            StockFront(StockBroker {
                upstream: stock.clone(),
                stock_owner: owner.clone(),
                editor_peer: editor,
            }),
        )
        .await?;
    let claim = front
        .request_name_with_flags(NAME, fdo::RequestNameFlags::DoNotQueue.into())
        .await?;
    if !matches!(
        claim,
        fdo::RequestNameReply::PrimaryOwner | fdo::RequestNameReply::AlreadyOwner
    ) {
        return Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            "editor-facing sync name is occupied",
        )
        .into());
    }
    let (events, wake) = crate::stock_events::broker_wakes();
    tokio::spawn(run_stock_forwarder(
        front.clone(),
        owner,
        owners,
        signals,
        wake,
    ));
    tokio::spawn(close_on_editor_departure(front.clone(), editor_departure));
    tokio::spawn(close_on_front_loss(front.clone(), front_owners));

    let notify_editor = front.clone();
    tokio::spawn(async move {
        // Allow Xochitl to attach its signal handlers after the name appears.
        tokio::time::sleep(Duration::from_millis(300)).await;
        if let Ok(iface) = notify_editor
            .object_server()
            .interface::<_, StockFront>(PATH)
            .await
        {
            if let Err(error) = StockBroker::request_token_refresh(iface.signal_context()).await {
                eprintln!("stock broker: editor refresh request failed: {error}");
            }
        }
    });
    Ok(Broker { front, events })
}

pub(crate) async fn observe(
    stock_path: &Path,
    editor: zbus::names::OwnedUniqueName,
    library: &Path,
    config: &PathBuf,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let broker = start(stock_path, editor)
        .await
        .map_err(|error| io::Error::other(error.to_string()))?;
    let mut connection = MessageStream::from(broker.front.as_ref());
    tokio::select! {
        result = crate::stock_observer::run(library, config, broker.events) => result,
        _ = async { while connection.next().await.is_some_and(|message| message.is_ok()) {} } =>
            Err(io::Error::other("stock broker lost its D-Bus connection").into()),
    }
}

#[cfg(test)]
pub(crate) async fn refresh_paired_page(
    front: &Connection,
    doc: &str,
    page: &str,
    reload: bool,
) -> zbus::Result<()> {
    let iface = front
        .object_server()
        .interface::<_, StockFront>(PATH)
        .await?;
    let broker = iface.get().await;
    let control = fdo::DBusProxy::new(front).await?;
    let owner = control
        .get_name_owner(NAME.try_into().expect("valid sync name"))
        .await?;
    if !front
        .unique_name()
        .is_some_and(|name| name.as_str() == owner.as_str())
        || !control
            .name_has_owner(broker.0.editor_peer.as_ref().into())
            .await?
    {
        return Err(zbus::Error::Failure(
            "editor-facing sync owner changed".into(),
        ));
    }
    if reload {
        let id = doc.as_bytes().to_vec();
        let paths = vec![id.clone(), format!("{doc}/{page}.rm").into_bytes()];
        StockBroker::document_finished(iface.signal_context(), (id,), (paths,), (Vec::new(),))
            .await?;
    }
    Ok(())
}

#[cfg(test)]
pub(crate) async fn request_paired_stock(front: &Connection, doc: &str) -> zbus::Result<()> {
    let iface = front
        .object_server()
        .interface::<_, StockFront>(PATH)
        .await?;
    let broker = iface.get().await;
    broker
        .0
        .execute((vec![doc.to_owned()], Vec::new(), Vec::new(), false))
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires genuine rm-sync with a disposable library and private buses"]
    async fn isolated_stock_worker_receives_a_request_from_the_pinned_editor() {
        let stock = Builder::address(std::env::var("WEFT_TEST_STOCK_BUS").unwrap().as_str())
            .unwrap()
            .build()
            .await
            .unwrap();
        let front_address = std::env::var("WEFT_TEST_EDITOR_BUS").unwrap();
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
        let stock_image = Executable::at(Path::new("/usr/bin/rm-sync")).unwrap();
        let fixture_image = Executable::at(Path::new("/proc/self/exe")).unwrap();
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
        assert!(attach(
            stock.clone(),
            contender,
            stock_image,
            fixture_image,
            owner.clone()
        )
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
        let broker = attach(stock, front, stock_image, fixture_image, owner)
            .await
            .unwrap();
        let refreshed = tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(Ok(event)) = events.next().await {
                if event
                    .header()
                    .member()
                    .is_some_and(|member| member.as_str() == "requestTokenRefresh")
                {
                    return true;
                }
            }
            false
        })
        .await
        .unwrap();
        assert!(refreshed);
        drop(events);

        let other = Builder::address(front_address.as_str())
            .unwrap()
            .build()
            .await
            .unwrap();
        let untrusted = Proxy::new(&other, NAME, PATH, IFACE).await.unwrap();
        assert!(matches!(
            untrusted.call::<_, _, ()>("networkAvailabilityChanged", &(false,)).await,
            Err(zbus::Error::MethodError(name, _, _)) if name.as_str() == "org.freedesktop.DBus.Error.AccessDenied"
        ));
        let trusted = Proxy::new(&editor, NAME, PATH, IFACE).await.unwrap();
        let work: Work = (
            vec!["33333333-3333-4333-a333-333333333333".into()],
            Vec::new(),
            Vec::new(),
            false,
        );
        trusted.call::<_, _, ()>("execute", &(work,)).await.unwrap();

        crate::paired_page::exercise_writer_on_scratch(&broker.front).await;
        drop(trusted);
        let mut front_stream = MessageStream::from(broker.front.as_ref());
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
    }
}
