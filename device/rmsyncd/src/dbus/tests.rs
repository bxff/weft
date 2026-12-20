use super::*;
use futures_util::StreamExt;
use std::process::Stdio;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    time::timeout,
};
use zbus::{fdo::IntrospectableProxy, Proxy};

const INTERFACE: &str = "no.remarkable.sync.Synchronizer";
const DOC: &str = "11111111-1111-4111-a111-111111111111";
const PAGE: &str = "11111111-1111-4111-a111-111111111111/22222222-2222-4222-a222-222222222222.rm";
const META: &str = "11111111-1111-4111-a111-111111111111.metadata";
const TIMEOUT: Duration = Duration::from_secs(3);

const CURRENT_STOCK: &str = r#"
  <interface name="no.remarkable.sync.Synchronizer">
    <method name="execute"><arg type="(asasasb)"/></method>
    <method name="releaseEntryLock"><arg type="(ay)"/></method>
    <method name="authTokenChanged"><arg type="(bay(is))"/></method>
    <method name="networkAvailabilityChanged"><arg type="b"/></method>
    <method name="setProtocolFlag"><arg type="u"/></method>
    <method name="setAvailableDiskSpace"><arg type="x"/></method>
    <method name="requestAbortAndCleanup"/>
    <signal name="documentFinished"><arg type="(ay)"/><arg type="a(ay)"/><arg type="a(ay)"/></signal>
    <signal name="syncStatusChanged"><arg type="(i)"/><arg type="s"/></signal>
    <signal name="syncProgressChanged"><arg type="(iidiibi)"/></signal>
    <signal name="documentProgress"><arg type="(ay)"/><arg type="d"/><arg type="(i)"/></signal>
    <signal name="pathsDeleted"><arg type="a(ay)"/></signal>
    <signal name="inactiveEntriesChanged"><arg type="a(ay)" name="entries"/></signal>
    <signal name="entryFailed"><arg type="(ay)"/></signal>
    <signal name="updateRequired"/>
    <signal name="requestTokenRefresh"/>
  </interface>"#;
const LEGACY_STOCK: &str = r#"
  <interface name="no.remarkable.sync.Synchronizer">
    <method name="execute"><arg type="s"/><arg type="(asasasb)"/></method>
    <method name="releaseEntryLock"><arg type="s"/></method>
    <signal name="documentFinished"><arg type="(ay)"/><arg type="a(ay)"/><arg type="a(ay)"/></signal>
    <signal name="isSyncingChanged"><arg type="b"/></signal>
  </interface>"#;

#[test]
fn selects_supported_interfaces_without_firmware_metadata() {
    let temp = tempfile::tempdir().unwrap();
    let stock = temp.path().join("rm-sync");
    assert!(Profile::detect(&stock).is_err());
    for (xml, expected) in [
        (CURRENT_STOCK, Profile::Current),
        (LEGACY_STOCK, Profile::Legacy),
    ] {
        let bytes = format!("\0future build label\0<interface name=\"something.else\"/>\0{xml}\0");
        fs::write(&stock, bytes).unwrap();
        assert_eq!(Profile::detect(&stock).unwrap(), expected);
    }
    let updated = CURRENT_STOCK
        .replace("\"(bay(is))\"", "'(bay((i)s))'")
        .replace("type=\"a(ay)\"/>", "type='(aay)'/>")
        .replace(
            "</interface>",
            "<method name='newOptionalMethod'/></interface>",
        );
    assert_eq!(
        Profile::from_stock_interface(updated.as_bytes()),
        Some(Profile::Current)
    );
    let prefixed = [
        b"\xff\xfe<interface name='unrelated'/>".as_slice(),
        updated.as_bytes(),
    ]
    .concat();
    assert_eq!(
        Profile::from_stock_interface(&prefixed),
        Some(Profile::Current)
    );
}

#[test]
fn rejects_missing_partial_or_incompatible_interfaces() {
    for xml in [
        String::new(),
        CURRENT_STOCK.replace("no.remarkable.sync.Synchronizer", "another.interface"),
        CURRENT_STOCK.replace("execute", "renamedExecute"),
        CURRENT_STOCK.replace("(asasasb)", "(ssb)"),
        CURRENT_STOCK.replace("(bay(is))", "(bay)"),
        CURRENT_STOCK.replace("type=\"(ay)\"", "direction=\"out\" type=\"(ay)\""),
        CURRENT_STOCK.replace("syncProgressChanged", "unrelatedProgressChanged"),
        CURRENT_STOCK.replace("</interface>", ""),
        LEGACY_STOCK
            .replace("type=\"(ay)\"", "type=\"s\"")
            .replace("type=\"a(ay)\"", "type=\"as\""),
        format!("{CURRENT_STOCK}\0{LEGACY_STOCK}"),
    ] {
        assert_eq!(Profile::from_stock_interface(xml.as_bytes()), None, "{xml}");
    }
}

pub(crate) async fn private_bus() -> Option<(Child, String)> {
    let mut command = Command::new("dbus-daemon");
    command
        .args([
            "--session",
            "--nofork",
            "--print-address=1",
            "--address=unix:tmpdir=/tmp",
        ])
        .stdout(Stdio::piped())
        .kill_on_drop(true);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            assert!(
                std::env::var_os("WEFT_REQUIRE_DBUS").is_none(),
                "WEFT_REQUIRE_DBUS is set but dbus-daemon is unavailable"
            );
            eprintln!("Skipping private D-Bus wire test because dbus-daemon is unavailable");
            return None;
        }
        Err(error) => panic!("Could not start private D-Bus: {error}"),
    };
    let mut address = String::new();
    timeout(
        TIMEOUT,
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut address),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(!address.trim().is_empty());
    Some((child, address.trim().to_owned()))
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn stock_controls_keep_the_vendor_wire_arguments() {
    use crate::dbus::StockControl;

    struct Stock(std::sync::Arc<std::sync::Mutex<Vec<&'static str>>>);
    #[zbus::interface(name = "no.remarkable.sync.Synchronizer")]
    impl Stock {
        #[zbus(name = "releaseEntryLock")]
        fn unlock(&self, id: EntryId) {
            assert_eq!(id.0, DOC.as_bytes());
            self.0.lock().unwrap().push("release");
        }

        #[zbus(name = "requestAbortAndCleanup")]
        fn abort(&self) {
            self.0.lock().unwrap().push("abort");
        }

        #[zbus(name = "setAvailableDiskSpace")]
        fn disk(&self, bytes: i64) {
            assert_eq!(bytes, 5 * 1024 * 1024 * 1024);
            self.0.lock().unwrap().push("disk");
        }

        #[zbus(name = "networkAvailabilityChanged")]
        fn network(&self, available: bool) {
            assert!(!available);
            self.0.lock().unwrap().push("network");
        }
    }

    let Some((_daemon, address)) = private_bus().await else {
        return;
    };
    let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let _server = Builder::address(address.as_str())
        .unwrap()
        .name(SERVICE)
        .unwrap()
        .serve_at(PATH, Stock(calls.clone()))
        .unwrap()
        .build()
        .await
        .unwrap();
    let connection = Builder::address(address.as_str())
        .unwrap()
        .build()
        .await
        .unwrap();
    let proxy = Proxy::new(&connection, SERVICE, PATH, INTERFACE)
        .await
        .unwrap();
    for command in [
        StockControl::DiskSpace(5 * 1024 * 1024 * 1024),
        StockControl::Network(false),
        StockControl::ReleaseEntryLock((DOC.as_bytes().to_vec(),)),
        StockControl::AbortAndCleanup,
    ] {
        timeout(TIMEOUT, command.send(&proxy))
            .await
            .unwrap()
            .unwrap();
    }
    assert_eq!(
        *calls.lock().unwrap(),
        ["disk", "network", "release", "abort"]
    );
}

async fn describe(connection: &zbus::Connection) -> String {
    IntrospectableProxy::builder(connection)
        .destination(SERVICE)
        .unwrap()
        .path(PATH)
        .unwrap()
        .build()
        .await
        .unwrap()
        .introspect()
        .await
        .unwrap()
}

fn assert_signature(xml: &str, kind: &str, member: &str, expected: &str) {
    let tag = format!("<{kind} name=\"{member}\">");
    assert_eq!(xml.matches(&tag).count(), 1, "{member}");
    let element = xml
        .split_once(&tag)
        .unwrap()
        .1
        .split_once(&format!("</{kind}>"))
        .unwrap()
        .0;
    let signature: String = element
        .split("type=\"")
        .skip(1)
        .map(|rest| rest.split_once('"').unwrap().0)
        .collect();
    assert_eq!(signature, expected, "{member}");
}

fn assert_document_finished(message: &zbus::Message, doc: &str, expected: &[&str]) {
    assert_eq!(
        message.header().member().unwrap().as_str(),
        "documentFinished"
    );
    let body = message.body();
    assert_eq!(body.signature().unwrap().as_str(), "(ay)(aay)(aay)");
    let (id, changed, deleted): (EntryId, Paths, Paths) = body.deserialize().unwrap();
    assert_eq!(id.0, doc.as_bytes());
    assert_eq!(
        changed.0,
        expected
            .iter()
            .map(|path| path.as_bytes())
            .collect::<Vec<_>>()
    );
    assert!(deleted.0.is_empty());
}

// The editor and the daemon use different connections on a disposable bus.
// Keep the listener across worker restarts to catch repeated notifications.
pub(crate) struct ReloadProbe {
    bus: Bus,
    proxy: Proxy<'static>,
    signals: zbus::proxy::SignalStream<'static>,
    _daemon: Child,
}

impl ReloadProbe {
    pub(crate) async fn start() -> Option<Self> {
        let (daemon, address) = private_bus().await?;
        let bus = start_on(
            Builder::address(address.as_str()).unwrap(),
            Profile::Current,
        )
        .await
        .unwrap();
        let client = Builder::address(address.as_str())
            .unwrap()
            .build()
            .await
            .unwrap();
        let proxy = Proxy::new(&client, SERVICE, PATH, INTERFACE).await.unwrap();
        let signals = proxy.receive_all_signals().await.unwrap();
        Some(Self {
            bus,
            proxy,
            signals,
            _daemon: daemon,
        })
    }

    pub(crate) fn bus(&self) -> Bus {
        self.bus.clone()
    }

    pub(crate) async fn expect(&mut self, doc: &str, changed: &[&str]) {
        let message = timeout(TIMEOUT, self.signals.next())
            .await
            .expect("missing editor reload")
            .expect("private bus closed");
        assert_document_finished(&message, doc, changed);
        self.silent().await;
    }

    pub(crate) async fn silent(&mut self) {
        // A marker from the same sender follows every signal already emitted.
        // An extra reload, a disconnect and a timeout must all fail this check.
        const MARKER: &str = "TestBarrier";
        let message = timeout(TIMEOUT, async {
            self.bus
                .connection()
                .emit_signal(None::<&str>, PATH, INTERFACE, MARKER, &())
                .await
                .unwrap();
            self.signals.next().await.expect("private bus closed")
        })
        .await
        .expect("missing private bus marker");
        assert_eq!(message.header().member().unwrap().as_str(), MARKER);
    }
}

#[tokio::test]
async fn current_profile_emits_only_the_exact_committed_paths() {
    let Some(mut probe) = ReloadProbe::start().await else {
        return;
    };
    let bus = probe.bus();
    let proxy = probe.proxy.clone();
    let xml = describe(proxy.connection()).await;
    for (name, signature) in [
        ("execute", "(asasasb)"),
        ("authTokenChanged", "(bay((i)s))"),
        ("networkAvailabilityChanged", "b"),
        ("releaseEntryLock", "(ay)"),
        ("requestAbortAndCleanup", ""),
        ("setAvailableDiskSpace", "x"),
        ("setProtocolFlag", "u"),
    ] {
        assert_signature(&xml, "method", name, signature);
    }
    for (name, signature) in [
        ("documentFinished", "(ay)(aay)(aay)"),
        ("documentProgress", "(ay)d(i)"),
        ("pathsDeleted", "(aay)"),
        ("inactiveEntriesChanged", "a(ay)"),
        ("syncProgressChanged", "(iidiibi)"),
        ("syncStatusChanged", "(i)s"),
        ("entryFailed", "(ay)"),
        ("requestTokenRefresh", ""),
        ("updateRequired", ""),
    ] {
        assert_signature(&xml, "signal", name, signature);
    }
    assert!(!xml.contains("isSyncingChanged"));

    assert!(trigger_reload(&bus, DOC, &[PAGE.into(), META.into()]).await);
    probe.expect(DOC, &[PAGE, META]).await;

    let _: () = proxy
        .call("triggerReload", &(DOC, vec![PAGE]))
        .await
        .unwrap();
    probe.expect(DOC, &[PAGE]).await;

    let legacy_request: ExecuteRequest = (vec![DOC.into()], vec![], vec![], false);
    let invalid_execute: zbus::Result<()> = proxy.call("execute", &("/test", legacy_request)).await;
    assert!(invalid_execute.is_err());
    let request: ExecuteRequest = (vec![DOC.into()], vec![], vec![], false);
    let _: () = proxy.call("execute", &(request,)).await.unwrap();
    let _: () = proxy
        .call("releaseEntryLock", &((DOC.as_bytes().to_vec(),),))
        .await
        .unwrap();
    let _: () = proxy
        .call("networkAvailabilityChanged", &(true,))
        .await
        .unwrap();
    let synthetic_auth = (true, vec![0x11_u8, 0x22], ((0_i32,), "synthetic-auth"));
    let _: () = proxy
        .call("authTokenChanged", &(synthetic_auth,))
        .await
        .unwrap();
    let flat_auth = (true, vec![0x33_u8], (0_i32, "synthetic-flat-auth"));
    let invalid_auth: zbus::Result<()> = proxy.call("authTokenChanged", &(flat_auth,)).await;
    assert!(invalid_auth.is_err());
    assert!(trigger_reload(&bus, DOC, &[]).await);
    probe.silent().await;
}

#[tokio::test]
async fn legacy_profile_keeps_its_reload_sequence_and_work_request() {
    let Some((_daemon, address)) = private_bus().await else {
        return;
    };
    let bus = start_on(Builder::address(address.as_str()).unwrap(), Profile::Legacy)
        .await
        .unwrap();
    let client = Builder::address(address.as_str())
        .unwrap()
        .build()
        .await
        .unwrap();
    let proxy = Proxy::new(&client, SERVICE, PATH, INTERFACE).await.unwrap();
    let xml = describe(&client).await;
    assert_signature(&xml, "method", "execute", "s(asasasb)");
    assert_signature(&xml, "method", "releaseEntryLock", "s");
    assert_signature(&xml, "signal", "documentProgress", "sdi");
    assert_signature(&xml, "signal", "syncProgressChanged", "(iidiii)");
    assert_signature(&xml, "signal", "isSyncingChanged", "b");
    assert!(!xml.contains("syncStatusChanged"));

    let mut signals = proxy.receive_all_signals().await.unwrap();
    trigger_reload(&bus, DOC, &[PAGE.into()]).await;
    let mut documents = 0;
    let mut progress = 0;
    loop {
        let message = timeout(TIMEOUT, signals.next()).await.unwrap().unwrap();
        match message.header().member().unwrap().as_str() {
            "documentFinished" => {
                assert_document_finished(&message, DOC, &[DOC, PAGE]);
                documents += 1;
            }
            "syncProgressChanged" => {
                assert_eq!(message.body().signature().unwrap().as_str(), "(iidiii)");
                progress += 1;
            }
            "pathsDeleted" => break,
            _ => {}
        }
    }
    assert_eq!((documents, progress), (1, 7));
    let _: () = proxy.call("releaseEntryLock", &(DOC,)).await.unwrap();
    let request: ExecuteRequest = (vec![DOC.into()], vec![], vec![], false);
    let _: () = proxy.call("execute", &("/test", request)).await.unwrap();
    let message = timeout(TIMEOUT, signals.next()).await.unwrap().unwrap();
    assert_eq!(
        message.header().member().unwrap().as_str(),
        "isSyncingChanged"
    );
    assert!(message.body().deserialize::<bool>().unwrap());
}
