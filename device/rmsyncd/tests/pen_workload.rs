//! A local save is the earliest point rmsyncd can observe a pen stroke.
//! Run this test by itself in release mode. It measures the daemon's CPU
//! and save-to-journal latency, never the display or the pen hardware.
use std::{
    fs,
    io::{self, Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread::sleep,
    time::{Duration, Instant},
};
use weft_revisions::{Journal, Provenance, Vault};

const DOC: &str = "00000000-1111-2222-3333-444444444444";
const PAGE: &str = "00000000-1111-2222-3333-444444444445";
const SOURCE: &[u8] = include_bytes!("../../../fixtures/ferrari-xochitl-rewritten-merge.rm");

// Take complete native stroke blocks from a fixed test page, one at a time.
fn states() -> Vec<&'static [u8]> {
    let mut out = Vec::new();
    let mut at = 43;
    while at < SOURCE.len() {
        let size = u32::from_le_bytes(SOURCE[at..at + 4].try_into().unwrap()) as usize;
        if SOURCE[at + 7] == 5 {
            out.push(&SOURCE[..at]);
        }
        at += 8 + size;
    }
    out
}

fn cpu() -> f64 {
    let mut stats = std::mem::MaybeUninit::uninit();
    // getrusage initializes the structure on success. Only the daemon runs
    // as a child of this test process.
    assert_eq!(
        unsafe { libc::getrusage(libc::RUSAGE_CHILDREN, stats.as_mut_ptr()) },
        0
    );
    let stats = unsafe { stats.assume_init() };
    [stats.ru_utime, stats.ru_stime]
        .iter()
        .map(|t| t.tv_sec as f64 * 1000.0 + t.tv_usec as f64 * 0.001)
        .sum()
}

struct Daemon(Child);

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

// Do not count a staged frame before the daemon publishes the new durable
// state. Reopening the authenticated journal checks the result separately.
fn saves(home: &Path) -> (u64, u64) {
    let size = fs::metadata(home.join("saves.v3")).map_or(0, |m| m.len());
    let commit = fs::metadata(home.join("journal.v3")).map_or(0, |m| m.ino());
    (size, commit)
}

fn wait(mut ready: impl FnMut() -> bool) -> Duration {
    let start = Instant::now();
    while !ready() {
        assert!(
            start.elapsed() < Duration::from_secs(8),
            "capture timed out"
        );
        sleep(Duration::from_millis(2));
    }
    start.elapsed()
}

fn probe(addr: SocketAddr) -> io::Result<serde_json::Value> {
    let mut channel = TcpStream::connect_timeout(&addr, Duration::from_secs(1))?;
    channel.set_read_timeout(Some(Duration::from_secs(2)))?;
    channel
        .write_all(b"GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?;
    let mut raw = String::new();
    channel.take(16 << 10).read_to_string(&mut raw)?;
    let (_, body) = raw
        .split_once("\r\n\r\n")
        .ok_or(io::ErrorKind::InvalidData)?;
    Ok(serde_json::from_str(body)?)
}

#[test]
fn local_timing_probe_is_opt_in_and_only_reports_aggregates() -> io::Result<()> {
    for enabled in [false, true] {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let native = root.join("store");
        fs::create_dir_all(native.join(DOC))?;
        fs::write(native.join(format!("{DOC}.metadata")), b"{}")?;
        fs::write(native.join(format!("{DOC}.content")), b"{}")?;
        fs::write(native.join(DOC).join(format!("{PAGE}.rm")), SOURCE)?;
        let scope = "01".repeat(16);
        let profile = tempfile::NamedTempFile::new_in(&root)?;
        fs::write(
            profile.path(),
            serde_json::to_vec(&serde_json::json!({
                "encrypted": [{"document":DOC,"library":scope,"key":"02".repeat(32)}]
            }))?,
        )?;
        let addr = TcpListener::bind("127.0.0.1:0")?.local_addr()?;
        let mut command = Command::new(env!("CARGO_BIN_EXE_rmsyncd"));
        command
            .args([
                "--no-dbus",
                "--port",
                &addr.port().to_string(),
                "--cloud-config",
            ])
            .arg(profile.path())
            .arg("--xochitl-dir")
            .arg(&native)
            .stderr(Stdio::null());
        if enabled {
            command.arg("--sync-timings");
        }
        let _daemon = Daemon(command.spawn()?);
        let home = root.join(format!("history-{scope}"));
        wait(|| {
            saves(&home).0 != 0
                && probe(addr).is_ok_and(|response| {
                    !enabled || response["syncTimings"]["capture"]["count"].as_u64() >= Some(1)
                })
        });
        let response = probe(addr)?;
        assert_eq!(response["daemon"], "rmsyncd");
        assert!(!response.to_string().contains("stagesUs"));
        assert_eq!(response.get("syncTimings").is_some(), enabled);
        for key in ["indexMismatches", "bookChecks", "reloadReceipts"] {
            assert_eq!(response.get(key).is_some(), enabled);
            if enabled {
                assert_eq!(response[key], 0);
            }
        }
        if enabled {
            let timings = &response["syncTimings"];
            let stages = [
                "capture",
                "replay",
                "install",
                "dbus",
                "exchange",
                "deferred",
                "coldQueue",
                "liveQueue",
            ];
            assert_eq!(timings.as_object().unwrap().len(), stages.len());
            for stage in stages {
                let totals = timings[stage].as_object().unwrap();
                assert_eq!(totals.len(), 3);
                for field in ["count", "totalUs", "maxUs"] {
                    assert!(totals[field].is_u64());
                }
            }
        }
    }
    Ok(())
}

#[test]
fn timing_history_survives_failed_capture_and_repair_without_export() -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let native = root.join("store");
    fs::create_dir_all(native.join(DOC))?;
    let metadata = native.join(format!("{DOC}.metadata"));
    fs::write(&metadata, b"{sentinel-secret")?;
    fs::write(native.join(format!("{DOC}.content")), b"{}")?;
    fs::write(native.join(DOC).join(format!("{PAGE}.rm")), SOURCE)?;
    let profile = tempfile::NamedTempFile::new_in(&root)?;
    let scope = "01".repeat(16);
    let key = "02".repeat(32);
    fs::write(
        profile.path(),
        serde_json::to_vec(&serde_json::json!({
            "encrypted": [{"document":DOC,"library":scope,"key":key}]
        }))?,
    )?;
    let exe = env!("CARGO_BIN_EXE_rmsyncd");
    let addr = TcpListener::bind("127.0.0.1:0")?.local_addr()?;
    let start = |extra: &[&str]| {
        Command::new(exe)
            .args([
                "--no-dbus",
                "--port",
                &addr.port().to_string(),
                "--cloud-config",
            ])
            .arg(profile.path())
            .arg("--xochitl-dir")
            .arg(&native)
            .args(extra)
            .stderr(Stdio::null())
            .spawn()
            .map(Daemon)
    };
    let home = root.join(format!("history-{scope}"));
    let history = root.join("timings-v1");
    let log = history.join("current.jsonl");
    let daemon = start(&[])?;
    wait(|| fs::metadata(&log).is_ok_and(|m| m.len() > 0));
    assert_eq!(saves(&home).0, 0);
    fs::write(&metadata, br#"{"visibleName":"sentinel-secret"}"#)?;
    wait(|| {
        saves(&home).0 != 0
            && fs::read_to_string(&log).is_ok_and(|s| s.contains("\"outcome\":\"ok\""))
    });
    let health = probe(addr)?;
    assert!(health.get("syncTimings").is_none());
    assert!(!health.to_string().contains("stagesUs"));
    drop(daemon);

    let command = |op: &str| {
        Command::new(exe)
            .args([op, "--cloud-config"])
            .arg(profile.path())
            .output()
    };
    let read = command("--timing-history")?;
    assert!(read.status.success() && read.stderr.is_empty());
    let text = std::str::from_utf8(&read.stdout).unwrap();
    let disk = fs::read_to_string(&log)?;
    for secret in [
        DOC,
        PAGE,
        &scope,
        &key,
        "sentinel-secret",
        root.to_str().unwrap(),
    ] {
        assert!(!text.contains(secret) && !disk.contains(secret));
    }
    let rows: Vec<serde_json::Value> = text
        .lines()
        .map(serde_json::from_str)
        .collect::<Result<_, _>>()?;
    for success in [false, true] {
        assert!(rows.iter().any(|row| row["operation"] == "update"
            && (row["outcome"] == "ok") == success
            && row["stagesUs"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s[0] == "capture")));
    }
    assert!(!command("--clear-timing-history=1")?.status.success());
    assert_eq!(command("--timing-history")?.stdout, read.stdout);
    assert!(command("--clear-timing-history")?.status.success());
    assert!(command("--timing-history")?.stdout.is_empty());
    // Neither a disabled history nor a disk error can prevent native saves.
    for disabled in [true, false] {
        let before = saves(&home);
        if !disabled {
            fs::remove_file(&log)?;
            fs::create_dir(&log)?;
        }
        fs::write(&metadata, format!(r#"{{"visibleName":"{disabled}"}}"#))?;
        let daemon = start(if disabled {
            &["--no-timing-history"]
        } else {
            &[]
        })?;
        wait(|| saves(&home).0 > before.0 && probe(addr).is_ok());
        sleep(Duration::from_millis(300));
        assert!(probe(addr).is_ok());
        drop(daemon);
        if disabled {
            assert_eq!(fs::metadata(&log)?.len(), 0);
        } else {
            assert!(log.is_dir());
            assert!(!command("--timing-history")?.status.success());
        }
    }
    Ok(())
}

fn run(exe: PathBuf, populated: bool, idle: bool) -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let native = root.join("store");
    fs::create_dir_all(native.join(DOC))?;
    let scope = "01".repeat(16);
    let key = "02".repeat(32);
    let home = root.join(format!("history-{scope}"));
    let profile = tempfile::NamedTempFile::new_in(&root)?;
    fs::write(
        profile.path(),
        serde_json::to_vec(&serde_json::json!({
            "encrypted": [{"document":DOC,"library":scope,"key":key}]
        }))?,
    )?;
    let metadata = native.join(format!("{DOC}.metadata"));
    fs::write(&metadata, b"{}")?;
    fs::write(
        native.join(format!("{DOC}.content")),
        format!(r#"{{"fileType":"notebook","pages":["{PAGE}"]}}"#),
    )?;
    let states = states();
    let first = if populated { states.len() - 50 } else { 0 };
    let page = native.join(DOC).join(format!("{PAGE}.rm"));
    let save = |i: usize| {
        let staging = page.with_extension("tmp");
        fs::write(&staging, states[first + i])?;
        fs::rename(staging, &page)
    };
    // The first page is captured on startup. An invalid late file forces
    // a failure *after* scanning the large page. No live account is used.
    save(0)?;
    if idle {
        fs::write(&metadata, b"{")?;
    }
    let addr = TcpListener::bind("127.0.0.1:0")?.local_addr()?;
    let start = cpu();
    let mut daemon = Daemon(
        Command::new(exe)
            .args([
                "--no-dbus",
                "--port",
                &addr.port().to_string(),
                "--sync-timings",
                "--cloud-config",
            ])
            .arg(profile.path())
            .arg("--xochitl-dir")
            .arg(&native)
            .stderr(Stdio::piped())
            .spawn()?,
    );
    wait(|| home.exists());
    let mut delays = Vec::new();
    let last = if idle {
        // Two five-second retries in the baseline worker.
        sleep(Duration::from_millis(10_500));
        assert_eq!(saves(&home).0, 0);
        let before = saves(&home).1;
        fs::write(&metadata, b"{}")?;
        delays.push(wait(|| {
            let (bytes, state) = saves(&home);
            bytes > 0 && state != before
        }));
        0
    } else {
        wait(|| saves(&home).0 != 0);
        for i in 1..=6 {
            let before = saves(&home);
            save(i)?;
            delays.push(wait(|| {
                let (bytes, state) = saves(&home);
                bytes > before.0 && state != before.1
            }));
        }
        for i in 7..=46 {
            save(i)?;
            sleep(Duration::from_millis(35));
        }
        sleep(Duration::from_millis(800));
        46
    };
    let timings = probe(addr)?;
    let capture = &timings["syncTimings"]["capture"];
    let mut stderr = daemon.0.stderr.take().unwrap();
    drop(daemon);
    let elapsed = cpu() - start;
    let mut output = String::new();
    stderr.read_to_string(&mut output)?;
    let failures = output.matches("notebook pending").count();
    let mut log = Journal::open(&home, Vault::from_hex(&scope, &key).unwrap())?;
    // Attach to the physical spelling, including original author slots,
    // without exchanging or publishing any part of the test journal.
    let writer = "03".repeat(16);
    log.attach(&writer, Provenance::Editor, None)?;
    let end = log.head(&writer).unwrap();
    let bytes = log.read(&end, &format!("{PAGE}/ink"))?.unwrap();
    assert!(bytes == states[first + last], "lost the last native save");
    if idle {
        assert_eq!(failures, 1, "retried unchanged broken metadata");
    } else {
        assert!(log.ids().len() >= 8, "lost one of the repeated pen lifts");
    }
    assert_eq!(timings["syncTimings"]["dbus"]["count"], 0);
    println!(
        "{} {} CPU {:.1} ms, {} durable saves, {} reported failures, maximum wake-to-save {:.1} ms, {} captures (longest {:.1} ms)",
        if populated { "populated" } else { "blank" },
        if idle {
            "blocked idle + repair"
        } else {
            "6 lifts + 40 rapid writes"
        },
        elapsed,
        log.ids().len(),
        failures,
        delays.iter().max().unwrap().as_secs_f64() * 1000.0,
        capture["count"],
        capture["maxUs"].as_u64().unwrap() as f64 / 1000.0,
    );
    Ok(())
}

fn interrupted(exe: &Path) -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o700))?;
    let root = temp.path().canonicalize()?;
    let native = root.join("store");
    let scope = "01".repeat(16);
    let writer = "02".repeat(16);
    let key = "02".repeat(32);
    let ink = format!("{PAGE}/ink");
    let before = include_bytes!("../../../fixtures/mako-p1.rm");
    let after = include_bytes!("../../../fixtures/ferrari-text-sizes-numbered.rm");
    let metadata = br#"{"type":"DocumentType","visibleName":"Test","parent":""}"#;
    let content = format!(r#"{{"fileType":"notebook","pages":["{PAGE}"]}}"#);
    fs::create_dir_all(native.join(DOC))?;
    fs::write(native.join(format!("{DOC}.metadata")), metadata)?;
    fs::write(native.join(format!("{DOC}.content")), &content)?;
    let page = native.join(DOC).join(format!("{PAGE}.rm"));
    fs::write(&page, after)?;

    // A local listener with no responder exercises the offline relay path.
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    let profile = tempfile::NamedTempFile::new_in(&root)?;
    fs::write(
        profile.path(),
        serde_json::to_vec(&serde_json::json!({
            "encrypted":[{"document":DOC,"library":scope,"key":key}],
            "sync":{"relay":format!("http://{}",listener.local_addr()?),
                    "token":format!("che_{}","1".repeat(64)),"replica":writer}
        }))?,
    )?;
    let home = root.join(format!("history-{scope}"));
    fs::create_dir(&home)?;
    fs::set_permissions(&home, fs::Permissions::from_mode(0o700))?;
    let open = || Journal::open(&home, Vault::from_hex(&scope, &key).unwrap());
    let mut log = open()?;
    log.capture(
        &scope,
        [
            Ok(("document".into(), DOC.as_bytes().to_vec())),
            Ok(("content".into(), content.into_bytes())),
            Ok(("metadata".into(), metadata.to_vec())),
            Ok((ink.clone(), before.to_vec())),
        ],
        || Ok(()),
    )?;
    log.confirm(&log.inventory())?;
    log.attach(&writer, Provenance::Editor, None)?;
    log.capture(&scope, [Ok((ink, SOURCE.to_vec()))], || Ok(()))?;
    log.confirm(&log.inventory())?;
    let receipt = log.delivery(&writer, false)?.unwrap();
    log.stage_delivery(&receipt)?;
    drop(log);
    let addr = TcpListener::bind("127.0.0.1:0")?.local_addr()?;
    let start = cpu();
    let mut daemon = Daemon(
        Command::new(exe)
            .args([
                "--no-dbus",
                "--port",
                &addr.port().to_string(),
                "--sync-timings",
                "--cloud-config",
            ])
            .arg(profile.path())
            .arg("--xochitl-dir")
            .arg(native)
            .env("NO_PROXY", "127.0.0.1")
            .stderr(Stdio::piped())
            .spawn()?,
    );
    let duration = Duration::from_millis(91_500);
    sleep(duration);
    assert!(daemon.0.try_wait()?.is_none());
    let stages = &probe(addr)?["syncTimings"];
    let mut stderr = daemon.0.stderr.take().unwrap();
    drop(daemon);
    let elapsed = cpu() - start;
    let mut output = String::new();
    stderr.read_to_string(&mut output)?;
    let attempts = output.matches("Encrypted notebook pending").count();
    let log = open()?;
    assert!(log.delivery(&writer, true)?.as_ref() == Some(&receipt));
    assert!(fs::read(page)? == after);
    assert_eq!(attempts, 1, "unchanged failed delivery repeated");
    assert_eq!(stages["replay"]["count"], 1);
    assert_eq!(stages["dbus"]["count"], 0);
    println!("{:.1}s interrupted replay, {attempts} attempt, {elapsed:.1} ms CPU, unchanged file and receipt, stage totals {stages}", duration.as_secs_f64());
    Ok(())
}

#[test]
#[ignore = "release workload, run with --test pen_workload -- --ignored --nocapture"]
fn daemon_load_and_recovery() -> io::Result<()> {
    let path = std::env::var_os("WEFT_BENCH_DAEMON")
        .map(PathBuf::from)
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_rmsyncd").into());
    for page in [false, true] {
        for idle in [true, false] {
            run(path.clone(), page, idle)?;
        }
    }
    interrupted(&path)
}
