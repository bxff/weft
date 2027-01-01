use super::*;
use std::{
    fs,
    os::unix::{
        ffi::OsStrExt,
        fs::{symlink, PermissionsExt},
    },
};

tokio::task_local! {
    pub(super) static OBSERVED: std::cell::RefCell<Vec<serde_json::Value>>;
}

pub(crate) async fn observe_update<T>(
    work: impl std::future::Future<Output = T>,
) -> (T, serde_json::Value) {
    OBSERVED
        .scope(Default::default(), async {
            let result = work.await;
            let row = OBSERVED.with(|rows| {
                let mut rows = rows.borrow_mut();
                assert_eq!(rows.len(), 1);
                rows.pop().unwrap()
            });
            assert_eq!(row["operation"], "update");
            let total: u64 = row["stagesUs"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| s[1].as_u64().unwrap())
                .sum();
            assert_eq!(row["elapsedUs"], total);
            (result, row)
        })
        .await
}

fn sample(at_ms: u64) -> Row {
    Row {
        at_ms,
        operation: Operation::Update,
        outcome: Outcome::Blocked,
        elapsed_us: 19,
        stages_us: vec![(Stage::Notify, 3), (Stage::Confirm, 16)],
        dropped: 0,
    }
}

#[test]
fn rotate_reopen_redact_and_clear_queued_work() -> io::Result<()> {
    let root = tempfile::tempdir()?;
    let home = root.path().canonicalize()?;
    let config = home.join("private-profile.json");
    let native = home.join("store");
    fs::create_dir(&native)?;
    let open = || directory(&config, Some(&native)).map(Option::unwrap);
    assert!(directory(&config, None)?.is_none());
    let dir = open()?;
    let disabled = home.join(DIR).join("disabled");
    fs::write(&disabled, [])?;
    append(&dir, &[sample(123)])?;
    assert!(segment(&dir, CURRENT)?.is_none());
    fs::remove_file(disabled)?;
    let rows: Vec<_> = (1..=BATCH as u64).map(sample).collect();
    for _ in 0..100 {
        append(&dir, &rows)?;
    }
    assert_eq!(dir.metadata()?.mode() & 0o077, 0);
    for name in [PREVIOUS, CURRENT] {
        let metadata = segment(&dir, name)?.unwrap().metadata()?;
        assert!(metadata.len() > 0 && metadata.len() <= LIMIT);
        assert_eq!(metadata.mode() & 0o077, 0);
    }
    let mut file = files::append_private(&dir, OsStr::new(CURRENT), LIMIT)?;
    file.write_all(b"{\"operation\":\"sentinel\"}\n")?;
    let mut forged = serde_json::to_value(sample(7))?;
    forged["error"] = "sentinel".into();
    writeln!(file, "{forged}")?;
    file.write_all(b"{\"atMs\":123,\"secret\":\"sentinel")?;
    drop(file);
    append(&dir, &[sample(12345)])?;
    let output = inspect(open()?, false)?;
    assert!(output.len() <= 2 * LIMIT as usize);
    let text = std::str::from_utf8(&output).unwrap();
    assert!(!text.contains("sentinel"));
    assert!(text.lines().count() < 100 * BATCH);
    assert!(text.lines().last().unwrap().contains("\"atMs\":12345"));
    assert!(inspect(open()?, true)?.is_empty());
    append(&dir, &[sample(1)])?;
    assert!(inspect(open()?, false)?.is_empty());
    append(&dir, &[sample(millis(SystemTime::now()) + 1000)])?;
    assert!(!inspect(open()?, false)?.is_empty());
    Ok(())
}

#[test]
fn aliases_pipes_untrusted_modes_and_oversize_are_rejected() -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let target = root.join("private");
    fs::write(&target, "sentinel")?;
    fs::set_permissions(&target, fs::Permissions::from_mode(0o600))?;
    let home = root.join(DIR);
    let config = root.join("cloud.json");
    let native = root.join("store");
    fs::create_dir(&native)?;
    symlink(&native, &home)?;
    assert!(directory(&config, Some(&native)).is_err());
    fs::remove_file(&home)?;
    let open = || directory(&config, Some(&native)).map(Option::unwrap);
    let dir = open()?;
    let log = home.join(CURRENT);
    for case in ["link", "alias", "fifo", "public", "oversized"] {
        match case {
            "link" => symlink(&target, &log)?,
            "alias" => fs::hard_link(&target, &log)?,
            "fifo" => {
                let name = std::ffi::CString::new(log.as_os_str().as_bytes())?;
                // SAFETY: name is a live, NUL-terminated test path.
                assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
            }
            "public" => {
                fs::write(&log, "private")?;
                fs::set_permissions(&log, fs::Permissions::from_mode(0o644))?;
            }
            _ => files::append_private(&dir, OsStr::new(CURRENT), LIMIT)?.set_len(LIMIT + 1)?,
        }
        assert!(append(&dir, &[sample(7)]).is_err(), "{case}");
        assert!(inspect(open()?, false).is_err(), "{case}");
        assert!(inspect(open()?, true).is_err(), "{case}");
        fs::remove_file(&log)?;
        assert_eq!(fs::read_to_string(&target)?, "sentinel");
    }
    fs::set_permissions(&home, fs::Permissions::from_mode(0o755))?;
    assert!(directory(&config, None).is_err());
    Ok(())
}

#[test]
fn full_or_gone_writer_drops_diagnostics_only() {
    let dropped = AtomicU64::new(0);
    let (tx, rx) = mpsc::sync_channel(1);
    enqueue(&tx, sample(1), &dropped);
    enqueue(&tx, sample(2), &dropped);
    assert_eq!(rx.try_recv().unwrap().at_ms, 1);
    drop(rx);
    enqueue(&tx, sample(3), &dropped);
    assert_eq!(dropped.load(Relaxed), 2);
}
