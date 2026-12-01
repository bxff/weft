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

#[test]
fn selects_profile_only_for_the_supported_current_build() {
    assert_eq!(Profile::for_firmware("20261028104944"), Profile::Current);
    for version in ["", "3.29.1.0", "20261028104943", "20261028104945"] {
        assert_eq!(Profile::for_firmware(version), Profile::Legacy);
    }
}

async fn private_bus() -> Option<(Child, String)> {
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

fn assert_document_finished(message: &zbus::Message, expected: &[&str]) {
    assert_eq!(
        message.header().member().unwrap().as_str(),
        "documentFinished"
    );
    let body = message.body();
    assert_eq!(body.signature().unwrap().as_str(), "(ay)(aay)(aay)");
    let (id, changed, deleted): (EntryId, Paths, Paths) = body.deserialize().unwrap();
    assert_eq!(id.0, DOC.as_bytes());
    assert_eq!(
        changed.0,
        expected
            .iter()
            .map(|path| path.as_bytes())
            .collect::<Vec<_>>()
    );
    assert!(deleted.0.is_empty());
}

#[tokio::test]
async fn current_profile_emits_only_the_exact_committed_paths() {
    let Some((_daemon, address)) = private_bus().await else {
        return;
    };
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
    let xml = describe(&client).await;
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

    let mut signals = proxy.receive_all_signals().await.unwrap();
    trigger_reload(&bus, DOC, &[PAGE.into(), META.into()]).await;
    let finished = timeout(TIMEOUT, signals.next()).await.unwrap().unwrap();
    assert_document_finished(&finished, &[PAGE, META]);

    let _: () = proxy
        .call("triggerReload", &(DOC, vec![PAGE]))
        .await
        .unwrap();
    let finished = timeout(TIMEOUT, signals.next()).await.unwrap().unwrap();
    assert_document_finished(&finished, &[PAGE]);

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
    trigger_reload(&bus, DOC, &[]).await;
    assert!(timeout(Duration::from_millis(160), signals.next())
        .await
        .is_err());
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
                assert_document_finished(&message, &[DOC, PAGE]);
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
