#![cfg(all(unix, feature = "relay"))]

use serde_json::{json, Value};
use std::{
    fs,
    io::{self, BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::Mutex,
    time::Duration,
};
use weft_revisions::{log::Batch, relay::Connection, Journal, Vault};

#[derive(Clone, Copy, Debug, PartialEq)]
enum State {
    Legacy,
    Downgrade,
    MethodRejected,
    Partial,
    LostReply,
    Unexpected,
    Array,
    Nine,
    MissingLocal,
}

// Exercise the real companion exchange, including its final inventory
// comparison. Only the loopback HTTP peer is synthetic.
fn exchange(state: State) -> io::Result<()> {
    let home = tempfile::tempdir()?;
    let mut journal = Journal::open(home.path(), Vault::new(&[4; 16], &[7; 32]).unwrap())?;
    let scope = journal.log().scope();
    let empty = journal.inventory();
    let mut batch = Batch::default();
    let count = match state {
        State::Nine | State::Downgrade | State::MethodRejected => 9,
        _ => 2,
    };
    for byte in 1..=count {
        batch
            .put(format!("api/{byte}"), None, Some(vec![byte; 96 << 10]))
            .unwrap();
    }
    let id = journal.publish("edit", batch)?;
    let complete = journal.inventory();
    let (save, objects) = journal.package(&id)?;
    assert_eq!(objects.len(), usize::from(count));
    if state == State::MissingLocal {
        fs::remove_file(home.path().join(format!("object-{}", save.objects[1])))?;
    }
    let remote = TcpListener::bind("127.0.0.1:0")?;
    let addr = remote.local_addr()?;
    let server = std::thread::spawn(move || -> io::Result<_> {
        let (mut probes, mut puts, mut appended) = (0, 0, false);
        for socket in remote.incoming() {
            let mut socket = socket?;
            socket.set_read_timeout(Some(Duration::from_secs(15)))?;
            let mut reader = BufReader::new(&socket);
            let mut line = String::new();
            if reader.read_line(&mut line)? == 0 {
                break;
            }
            let route = line.split_whitespace().nth(1).unwrap().to_owned();
            let mut size = 0;
            loop {
                line.clear();
                assert!(reader.read_line(&mut line)? > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some(n) = line.to_lowercase().strip_prefix("content-length:") {
                    size = n.trim().parse::<usize>().unwrap();
                    assert!(size <= 4 << 20);
                }
            }
            let mut data = vec![0; size];
            reader.read_exact(&mut data)?;
            let mut status = "200 OK";
            let mut hint = "";
            let response = if route.ends_with("/inventory") {
                if state != State::Legacy {
                    hint = "x-weft-object-check: 1\r\n";
                }
                json!(if appended { &complete } else { &empty })
            } else if route.ends_with("/present") {
                probes += 1;
                let req: Value = serde_json::from_slice(&data)?;
                let ids = save.objects.chunks(8).nth(probes - 1).unwrap();
                assert_eq!(req, json!({"ids": ids, "generation": 0}));
                match state {
                    State::Downgrade => {
                        status = "404 Not Found";
                        json!({})
                    }
                    State::MethodRejected => {
                        status = "405 Method Not Allowed";
                        json!({})
                    }
                    State::Partial => json!({"generation": 0, "present": [save.objects[0]]}),
                    State::Unexpected => json!({"generation": 0, "present": ["0".repeat(64)]}),
                    State::Array => json!([0, ids]),
                    _ => json!({"generation": 0, "present": ids}),
                }
            } else if route.contains("/objects/") {
                let id = route.rsplit('/').next().unwrap();
                assert_eq!(objects[id], data);
                if state == State::Partial {
                    assert_eq!(id, save.objects[1]);
                }
                puts += 1;
                json!({"ok": true})
            } else {
                assert!(route.ends_with("/append"));
                assert_eq!(
                    serde_json::from_slice::<Value>(&data)?,
                    json!({"saves": [&save]})
                );
                assert!(!appended);
                appended = true;
                if state == State::LostReply {
                    status = "500 Lost";
                }
                json!({"ok": true})
            };
            let body = response.to_string();
            write!(
                socket,
                "HTTP/1.1 {status}\r\n{hint}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )?;
        }
        Ok((probes, puts, appended))
    });
    let disk = Mutex::new(journal);
    let config: Connection = serde_json::from_value(json!({
        "relay": format!("http://{addr}"), "token": format!("che_{}", "1".repeat(64)),
        "replica": "5".repeat(32),
    }))?;
    let mut relay = config.connect(&scope, None)?;
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(relay.exchange(&disk));
    drop(TcpStream::connect(addr));
    let actual = server.join().unwrap()?;
    let expected = match state {
        State::Legacy => (0, 2, true),
        State::Downgrade | State::MethodRejected => (1, 9, true),
        State::Partial => (1, 1, true),
        State::LostReply => (1, 0, true),
        State::Nine => (2, 0, true),
        State::Array | State::Unexpected | State::MissingLocal => (1, 0, false),
    };
    assert_eq!(actual, expected, "{state:?}, {result:?}");
    assert_eq!(result.is_ok(), expected.2, "{state:?}, {result:?}");
    assert_eq!(disk.lock().unwrap().fully_confirmed(), expected.2);
    Ok(())
}

#[test]
fn tablet_upload_checks_never_replace_a_signed_receipt() -> io::Result<()> {
    for state in [
        State::Legacy,
        State::Downgrade,
        State::MethodRejected,
        State::Partial,
        State::LostReply,
        State::Unexpected,
        State::Nine,
        State::Array,
        State::MissingLocal,
    ] {
        exchange(state)?;
    }
    Ok(())
}
