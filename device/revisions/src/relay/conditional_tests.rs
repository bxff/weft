// Exercise the tablet's HTTP boundary. A second encrypted journal verifies
// the submitted packets and generates the inventories used as receipts.
use super::*;
use crate::{ink::live_lines, log::Objects};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::Path,
};

#[derive(Clone, Copy, Debug, PartialEq)]
enum Case {
    Fresh,
    LostReply,
    Missing,
    Interrupted,
    Stale,
    GuardRejected,
    StaleDirectory,
    Paused,
    Pinned,
    Legacy,
    Backlog,
    Capture,
}

const SCOPE: &str = "01010101010101010101010101010101";
const INK: &str = "11111111-1111-4111-8111-111111111111/ink";
// The same three consecutive native pen records used by the companion tests.
const RECORDING: &[u8] = include_bytes!("../../../../fixtures/ferrari-poc-append-history.rm");
const BASE: usize = 2450;
const NEXT: usize = 3437;
const LATER: usize = 3878;

fn open(path: &Path) -> io::Result<Journal> {
    Journal::open(path, Vault::new(&[1; 16], &[2; 32]).unwrap())
}

fn capture(disk: &mut Journal, end: usize) -> io::Result<String> {
    let count = disk.ids().len();
    disk.capture(SCOPE, [Ok((INK.into(), RECORDING[..end].to_vec()))], || {
        Ok(())
    })?;
    assert_eq!(disk.ids().len(), count + 1);
    Ok(disk.ids()[count].clone())
}

fn check_ink(disk: &Journal, end: usize) -> io::Result<()> {
    let actual = disk.read("", INK)?.unwrap();
    assert!(live_lines(&actual).unwrap() == live_lines(&RECORDING[..end]).unwrap());
    Ok(())
}

fn directory() -> String {
    format!("{}/{}", "04".repeat(16), "5".repeat(64))
}

fn refreshed_directory() -> String {
    format!("{}/{}", "04".repeat(16), "6".repeat(64))
}

fn serve(
    listener: TcpListener,
    mut remote: Journal,
    case: Case,
    mut writing: Option<Arc<Mutex<Journal>>>,
) -> io::Result<(Journal, Vec<&'static str>)> {
    let mut calls = Vec::new();
    let mut interrupt = false;
    loop {
        let (mut socket, _) = listener.accept()?;
        socket.set_read_timeout(Some(Duration::from_secs(5)))?;
        let mut reader = BufReader::new(&socket);
        let mut request = String::new();
        if reader.read_line(&mut request)? == 0 {
            return Ok((remote, calls));
        }
        let mut headers = std::collections::BTreeMap::new();
        for line in reader.by_ref().lines() {
            let line = line?;
            if line.is_empty() {
                break;
            }
            let (key, value) = line.split_once(':').unwrap();
            headers.insert(key.to_lowercase(), value.trim().to_string());
        }
        let (status, body) = if request.starts_with("GET ") {
            assert!(request.contains(&format!("/{SCOPE}/inventory ")));
            calls.push("inventory");
            if std::mem::take(&mut interrupt) {
                (503, json!({}))
            } else {
                (200, serde_json::to_value(remote.inventory())?)
            }
        } else {
            assert!(request.starts_with(&format!("POST /api/encrypted/v3/{SCOPE}/append ")));
            let prior = headers.get("if-match");
            let head = &headers["x-weft-directory"];
            let stale_directory = case == Case::StaleDirectory && *head == directory();
            if case == Case::StaleDirectory && !stale_directory {
                assert_eq!(head, &refreshed_directory());
            } else {
                assert_eq!(head, &directory());
            }
            let mut bytes = vec![0; headers["content-length"].parse().unwrap()];
            reader.read_exact(&mut bytes)?;
            let body: serde_json::Value = serde_json::from_slice(&bytes)?;
            let saves: Vec<Save> = serde_json::from_value(body["saves"].clone())?;
            if let Some(tag) = prior {
                calls.push("conditional");
                assert_eq!(tag, &remote.inventory().tag);
                assert_eq!(saves.len(), 1);
            } else {
                calls.push("append");
            }
            if case == Case::Capture {
                assert_eq!(saves.len(), 1);
                if let Some(disk) = writing.take() {
                    // The first POST has left the tablet. The local writer
                    // must still be able to sign a new stroke before the ACK.
                    assert!(prior.is_some());
                    let mut journal = disk.try_lock().expect("HTTP must not hold the journal");
                    assert_eq!(saves[0].commitment, journal.ids()[1]);
                    capture(&mut journal, LATER)?;
                }
            }
            if stale_directory {
                (409, json!({"error": "Directory changed"}))
            } else if prior.is_some() && case == Case::Stale {
                (412, json!({}))
            } else {
                if !(prior.is_some() && case == Case::Missing) {
                    for save in &saves {
                        remote.receive(save, &Objects::new())?;
                    }
                    if case == Case::Capture && prior.is_some() {
                        check_ink(&remote, NEXT)?;
                    }
                }
                if prior.is_some() && case == Case::LostReply {
                    continue;
                }
                interrupt = prior.is_some() && case == Case::Interrupted;
                (200, json!({"ok": true}))
            }
        };
        let body = body.to_string();
        let feature = if case == Case::Legacy {
            ""
        } else {
            "x-weft-inline: 1\r\n"
        };
        write!(socket, "HTTP/1.1 {status} Reply\r\n{feature}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())?;
    }
}

fn exercise(case: Case, expected: &str) -> io::Result<()> {
    let home = tempfile::tempdir()?;
    let copy = tempfile::tempdir()?;
    let mut local = open(home.path())?;
    let mut remote = open(copy.path())?;
    let base = capture(&mut local, BASE)?;
    let (save, objects) = local.package(&base)?;
    remote.receive(&save, &objects)?;
    local.confirm(&remote.inventory())?;
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let address = listener.local_addr()?;
    let mut disk = Arc::new(Mutex::new(local));
    let writing = (case == Case::Capture).then(|| disk.clone());
    let server = std::thread::spawn(move || serve(listener, remote, case, writing));
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let result: io::Result<Journal> = runtime.block_on(async {
        let connect = || -> io::Result<Relay> {
            let connection: Connection = serde_json::from_value(json!({
                "relay": format!("http://{address}"), "token": format!("che_{}", "9".repeat(64)),
                "replica": "02".repeat(16)
            }))?;
            let mut client = connection.connect(SCOPE, None)?;
            client.guard_writes(|| Ok(directory()));
            Ok(client)
        };
        let mut client = connect()?;
        client.exchange(&disk).await?;
        let next = capture(&mut disk.lock().unwrap(), NEXT)?;
        match case {
            Case::Backlog => {
                capture(&mut disk.lock().unwrap(), LATER)?;
            }
            Case::Pinned => {
                // A recovery pull can confirm the base without covering a
                // local save that was already queued before this session.
                drop(disk);
                disk = Arc::new(Mutex::new(open(home.path())?));
                client = connect()?;
                client.pull_pinned(&disk, &base).await?;
            }
            Case::Paused => client.guard_writes(|| Err(io::ErrorKind::WouldBlock.into())),
            Case::GuardRejected => {
                // One rejected scope check must stop this pass even when
                // the guard could supply a usable head on its next call.
                let first = std::sync::atomic::AtomicBool::new(true);
                client.guard_writes(move || {
                    if first.swap(false, Ordering::Relaxed) {
                        Err(io::ErrorKind::AlreadyExists.into())
                    } else {
                        Ok(directory())
                    }
                });
            }
            _ => {}
        }
        let sent = client.exchange(&disk).await;
        let refusal = match case {
            Case::Missing => Some(io::ErrorKind::InvalidData),
            Case::Interrupted => Some(io::ErrorKind::ConnectionAborted),
            Case::Paused => Some(io::ErrorKind::WouldBlock),
            Case::GuardRejected | Case::StaleDirectory => Some(io::ErrorKind::AlreadyExists),
            _ => None,
        };
        if let Some(kind) = refusal {
            assert_eq!(sent.unwrap_err().kind(), kind, "{case:?}");
            drop(disk);
            disk = Arc::new(Mutex::new(open(home.path())?));
            {
                let log = disk.lock().unwrap();
                assert!(log.is_confirmed(&base));
                assert!(!log.is_confirmed(&next));
                check_ink(&log, NEXT)?;
            }
            // Only a verified read can decide whether to retry the save.
            let mut resumed = connect()?;
            if case == Case::StaleDirectory {
                resumed.guard_writes(|| Ok(refreshed_directory()));
            }
            resumed.exchange(&disk).await?;
        } else {
            sent?;
        }
        if case == Case::Capture {
            {
                let log = disk.lock().unwrap();
                assert_eq!(log.ids().len(), 3);
                assert!(log.is_confirmed(&next));
                assert!(!log.is_confirmed(&log.ids()[2]) && !log.fully_confirmed());
                check_ink(&log, LATER)?;
            }
            client.exchange(&disk).await?;
        }
        let log = Arc::into_inner(disk).unwrap().into_inner().unwrap();
        assert!(log.is_confirmed(&next) && log.fully_confirmed(), "{case:?}");
        Ok(log)
    });
    drop(TcpStream::connect(address)?);
    let (remote, calls) = server.join().unwrap()?;
    assert_eq!(calls.join(" "), expected, "{case:?}");
    let local = result?;
    assert!(local.ids().eq(remote.ids()));
    assert_eq!(local.inventory().tag, remote.inventory().tag);
    assert_eq!(
        local.log().state_hash().unwrap(),
        remote.log().state_hash().unwrap()
    );
    check_ink(
        &remote,
        if matches!(case, Case::Backlog | Case::Capture) {
            LATER
        } else {
            NEXT
        },
    )
}

#[test]
fn only_a_verified_inventory_confirms_a_guarded_tablet_edit() -> io::Result<()> {
    for case in [Case::Fresh, Case::LostReply] {
        exercise(case, "inventory conditional inventory")?;
    }
    exercise(
        Case::Interrupted,
        "inventory conditional inventory inventory",
    )?;
    exercise(
        Case::Missing,
        "inventory conditional inventory inventory append inventory",
    )
}

#[test]
fn stale_paused_and_preexisting_edits_keep_the_normal_authority_checks() -> io::Result<()> {
    exercise(
        Case::Stale,
        "inventory conditional inventory append inventory",
    )?;
    for case in [Case::Legacy, Case::Backlog, Case::Paused] {
        exercise(case, "inventory inventory append inventory")?;
    }
    exercise(
        Case::Pinned,
        "inventory inventory inventory append inventory",
    )
}

#[test]
fn a_pen_capture_during_append_is_verified_on_the_next_pass_only() -> io::Result<()> {
    exercise(
        Case::Capture,
        "inventory conditional inventory inventory append inventory",
    )
}

#[test]
fn a_local_directory_guard_rejection_stops_this_pass() -> io::Result<()> {
    exercise(Case::GuardRejected, "inventory inventory append inventory")
}

#[test]
fn a_directory_409_waits_for_a_refreshed_head_before_another_write() -> io::Result<()> {
    exercise(
        Case::StaleDirectory,
        "inventory conditional inventory append inventory",
    )
}
