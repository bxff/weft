//! Reproduce one interrupted install with WEFT_HISTORY_SEED=42. Add
//! WEFT_HISTORY_CASES=16 to exercise sixteen consecutive schedules.
use super::*;
use crate::dbus::tests::ReloadProbe;
use crate::timing::history::tests::observe_update;
use sha2::{Digest, Sha256};
use weft_revisions::{codec, ink, Kind};

mod crash;

const LIVE: &str = "01010101010101010101010101010101";
const WRITER: &str = "02020202020202020202020202020202";

fn vault() -> Vault {
    Vault::new(&[1; 16], &[2; 32]).unwrap()
}

type Assignment<'a> = (&'a str, Option<&'a [u8]>, &'a [u8]);

// The v2 tuples in revisions/src/legacy/tests.rs use length-prefixed
// strings and bytes. Only emit whole files, replica creation and adoption.
fn packet(route: (&str, &str, u8, &str), files: &[Assignment<'_>]) -> Vec<u8> {
    fn field(out: &mut Vec<u8>, bytes: &[u8]) {
        codec::write_var(out, bytes.len() as u64);
        out.extend(bytes);
    }
    let mut out = Vec::new();
    field(&mut out, route.0.as_bytes());
    field(&mut out, route.1.as_bytes());
    out.push(route.2);
    field(&mut out, route.3.as_bytes());
    codec::write_var(&mut out, files.len() as u64);
    for &(key, before, after) in files {
        field(&mut out, key.as_bytes());
        for value in [before, Some(after)] {
            out.push(u8::from(value.is_some()));
            if let Some(bytes) = value {
                out.extend(Sha256::digest(bytes));
                codec::write_var(&mut out, bytes.len() as u64);
            }
        }
        out.extend([0, 0]);
        field(&mut out, after);
    }
    vault().seal(Kind::Revision, &out).unwrap()
}

// Exercise the ordinary confirmation path. The loopback relay already
// knows the converted history and has no additional v2 saves.
async fn confirm_archive(book: &Notebook, source: &str) -> io::Result<()> {
    let (inventory, mut saves) = {
        let log = book.journal.lock().unwrap();
        let saves = log
            .ids()
            .map(|id| log.save(id))
            .collect::<io::Result<Vec<_>>>()?;
        (log.inventory(), saves)
    };
    saves.sort_by(|a, b| (&a.writer, a.seq).cmp(&(&b.writer, b.seq)));
    let server = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let connection: relay::Connection = serde_json::from_value(serde_json::json!({
        "relay": format!("http://{}", server.local_addr()?),
        "token": format!("che_{}", "1".repeat(64)),
        "replica": WRITER,
    }))?;
    let app = axum::Router::new()
        .route(
            &format!("/api/encrypted/v3/{LIVE}/inventory"),
            axum::routing::get(move || async move { axum::Json(inventory) }),
        )
        .route(
            &format!("/api/encrypted/v3/{LIVE}/read"),
            axum::routing::post(move || async move {
                axum::Json(serde_json::json!({"saves":saves,"more":false}))
            }),
        )
        .route(
            "/api/encrypted/v3/import",
            axum::routing::get(|| async {
                axum::Json(serde_json::json!({"rows": [], "next": null}))
            }),
        );
    let task = tokio::spawn(async move { axum::serve(server, app).await });
    let result = connection
        .connect(LIVE, None)?
        .pull_pinned(&book.journal, source)
        .await;
    task.abort();
    result
}

fn tree(bytes: &[u8]) -> Vec<u8> {
    let mut index = format!("unrelated\0{DOC}/{PAGE}.rm\0\0 ").into_bytes();
    index.extend(Sha256::digest(bytes));
    index.extend(b"other entry");
    index
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Stop {
    Ancestor,
    Parent,
    Installed,
    Indexed,
    UnrelatedIndex,
    SourceOnly,
    Independent,
    Committed,
    LostReceipt,
    RawParent,
}

#[derive(Debug)]
struct Schedule {
    stop: Stop,
    depth: usize,
    extra: usize,
    rename: bool,
}

impl Schedule {
    fn generate(seed: u64) -> Self {
        use Stop::*;
        // The default nine seeds cover all the restart stages. In each
        // block of 360 seeds every stage gets all 40 input combinations.
        let stages = [
            Ancestor,
            Parent,
            Installed,
            Indexed,
            UnrelatedIndex,
            SourceOnly,
            Independent,
            Committed,
            LostReceipt,
        ];
        let stage = (seed % stages.len() as u64) as usize;
        let variant = ((seed / stages.len() as u64) % 40) as usize;
        Self {
            stop: stages[stage],
            depth: 1 + (variant + stage) % 4,
            extra: 1 + (variant / 4 + stage + 1) % 5,
            rename: (variant / 20 + stage).is_multiple_of(2),
        }
    }
}

#[test]
fn a_block_of_seeds_covers_every_interruption_and_input_combination() {
    let mut seen = std::collections::BTreeSet::new();
    for seed in 0..360 {
        let s = Schedule::generate(seed);
        assert!(seen.insert((s.stop as u8, s.depth, s.extra, s.rename)));
    }
    // Pair a 360-case v2 schedule with a 350-case worker schedule.
    let mut paired = BTreeSet::new();
    for seed in 0..12_600 {
        assert!(paired.insert((seed % 360, crash::Crash::generate(seed))));
    }
}

async fn exercise(case: &Schedule, probe: &mut Option<ReloadProbe>) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    use Stop::*;
    let temp = tempfile::tempdir()?;
    fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o700))?;
    let root = temp.path().canonicalize()?;
    let native = root.join("native");
    let history = root.join("history");
    fs::create_dir_all(native.join(DOC))?;
    fs::create_dir(&history)?;
    let key = format!("{PAGE}/ink");
    let content = format!(r#"{{"fileType":"notebook","pages":["{PAGE}"]}}"#);
    let metadata = br#"{"lastModified":"1700000000000","parent":"","type":"DocumentType","visibleName":"Field notes"}"#;
    let edited = br#"{"lastModified":"1700000001000","parent":"","type":"DocumentType","visibleName":"On the trail"}"#;
    let listing = native.join(format!("{DOC}.metadata"));
    fs::write(&listing, metadata)?;
    fs::write(native.join(format!("{DOC}.content")), &content)?;
    let mut count = 0usize;
    let mut save = |data: Vec<u8>| -> io::Result<String> {
        let id = Vault::id(&data);
        fs::write(history.join(format!("{count:016x}.{id}")), data)?;
        count += 1;
        Ok(id)
    };
    let cuts = crate::encrypted::recordings();
    let base = cuts[case.depth];
    let canonical = ink::native_apply(None, &[ink::native_changes(None, base).unwrap()]).unwrap();
    // Keep the converted parent byte-exact except in the dedicated
    // refusal case. The source always uses the original tablet encoding.
    let prior = if case.stop == RawParent {
        base
    } else {
        canonical.page()
    };
    let installed_at = case.depth + 1 + usize::from(case.stop == SourceOnly);
    let installed = cuts[installed_at];
    let after = cuts[installed_at + case.extra];
    let mut pin = save(packet(
        (LIVE, "new", 0, ""),
        &[
            (&key, None, cuts[0]),
            ("content", None, content.as_bytes()),
            ("document", None, DOC.as_bytes()),
            ("metadata", None, metadata),
        ],
    ))?;
    for i in 1..=case.depth {
        let next = if i == case.depth { prior } else { cuts[i] };
        pin = save(packet(
            (LIVE, &pin, 0, ""),
            &[(&key, Some(cuts[i - 1]), next)],
        ))?;
    }
    let parent = save(packet((WRITER, &pin, 5, ""), &[]))?;
    let mut preceding = prior;
    for next in &cuts[case.depth + 1..=installed_at] {
        pin = save(packet(
            (LIVE, &pin, 0, ""),
            &[(&key, Some(preceding), next)],
        ))?;
        preceding = next;
    }
    let source = pin;
    let receipt = packet((WRITER, &parent, 4, &source), &[]);
    let pending = history.join(".pending-delivery");
    fs::write(&pending, &receipt)?;
    let state = AppState {
        store: Store::new(native.clone()),
        dbus: probe.as_ref().map(ReloadProbe::bus),
        events: tokio::sync::broadcast::channel(1).0,
        firmware: String::new(),
        model: String::new(),
    };
    let page = state.store.page_path(DOC, PAGE);
    let index = native.join(".tree");
    let original = if case.stop == Independent {
        DIVERGED
    } else {
        after
    };
    let indexed = match case.stop {
        Parent => prior,
        Installed => installed,
        Indexed | Committed => after,
        SourceOnly => cuts[installed_at - 1],
        UnrelatedIndex | Independent => DIVERGED,
        _ => cuts[0],
    };
    fs::write(&page, original)?;
    fs::write(&index, tree(indexed))?;
    let actual_metadata: &[u8] = if case.rename { edited } else { metadata };
    fs::write(&listing, actual_metadata)?;
    let open = || -> io::Result<Notebook> {
        Ok(Notebook {
            document: DOC.into(),
            library: LIVE.into(),
            kind: Some("notebook".into()),
            journal: Arc::new(Mutex::new(Journal::open(&history, vault())?)),
            relay: None,
            stamps: Files::new(),
            indexed: None,
        })
    };
    let wake = tokio::sync::Notify::new();
    let local = Local {
        state: &state,
        writer: Some(WRITER),
        stock: None,
        wake: &wake,
        deliver: true,
    };
    let book = open()?;
    confirm_archive(&book, &source).await?;
    let delivery = book
        .journal
        .lock()
        .unwrap()
        .delivery(WRITER, true)?
        .unwrap();
    {
        let mut log = book.journal.lock().unwrap();
        assert!(log.fully_confirmed());
        assert_eq!(delivery.parent, parent);
        assert_eq!(delivery.source, source);
        assert_eq!(
            log.verify_entry(&parent, &key, prior)?,
            case.stop != RawParent
        );
        assert!(!log.verify_entry(&source, &key, installed)?);
        if case.stop == Committed {
            let proof = log.original_ink(&delivery, &key, after)?;
            let err = log
                .finish_install(&delivery, Some(proof), || {
                    Err(io::ErrorKind::Interrupted.into())
                })
                .unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::Interrupted);
        }
    }
    drop(book);

    // Installation committed before cleanup. Another pen lands while the
    // daemon is down, after the receipt was proved against the earlier tail.
    let after = if case.stop == Committed {
        let later = cuts[installed_at + case.extra + 1];
        fs::write(&page, later)?;
        fs::write(&index, tree(later))?;
        later
    } else {
        after
    };

    if matches!(
        case.stop,
        UnrelatedIndex | SourceOnly | Independent | LostReceipt | RawParent
    ) {
        if case.stop == LostReceipt {
            fs::remove_file(&pending)?;
        }
        let mut retained = None;
        for _ in 0..2 {
            let mut book = open()?;
            let err = book.update(local).await.unwrap_err();
            if matches!(case.stop, UnrelatedIndex | SourceOnly) {
                assert_eq!(err.kind(), io::ErrorKind::WouldBlock);
            } else {
                assert!(
                    matches!(
                        err.kind(),
                        io::ErrorKind::InvalidData | io::ErrorKind::Other
                    ),
                    "{err}"
                );
            }
            if let Some(wire) = probe.as_mut() {
                wire.silent().await;
            }
            let log = book.journal.lock().unwrap();
            assert_eq!(log.ids().len(), count);
            assert!(log.delivery(WRITER, true)?.as_ref() == Some(&delivery));
            assert!(fs::read(&page)? == original);
            assert_eq!(fs::read(&index)?, tree(indexed));
            assert_eq!(fs::read(&listing)?, actual_metadata);
            if case.stop == LostReceipt {
                assert!(!pending.try_exists()?);
            } else {
                assert_eq!(fs::read(&pending)?, receipt);
            }
            if !matches!(case.stop, UnrelatedIndex | SourceOnly) {
                let (branch, keyring) = log.local_copy(WRITER, DOC)?;
                let dir = log
                    .local_parent()?
                    .join(format!("unresolved-{DOC}"))
                    .join(branch);
                let archive = Journal::open(&dir, keyring)?;
                let latest = archive.ids().last().unwrap();
                assert!(archive.matches_entry(latest, &archive_key(&key), original));
                if let Some(previous) = retained.replace(latest.to_owned()) {
                    assert_eq!(&previous, latest);
                }
            }
        }
        if case.stop == RawParent {
            return Ok(());
        }
        if case.stop == LostReceipt {
            fs::write(&pending, &receipt)?;
        }
        if case.stop == Independent {
            fs::write(&page, after)?;
        }
        fs::write(&index, tree(cuts[0]))?;
    }

    // Resume without overwriting the pen tail. The page and index have to
    // agree before the receipt goes away, even if the process now exits.
    let mut book = open()?;
    let staged = book
        .journal
        .lock()
        .unwrap()
        .delivery(WRITER, true)?
        .unwrap();
    assert_eq!(staged.committed, case.stop == Committed);
    book.update(local).await?;
    if let Some(wire) = probe.as_mut() {
        wire.silent().await;
    }
    assert_eq!(fs::read(&index)?, tree(after));
    assert!(fs::read(&page)? == after);
    assert_eq!(fs::read(&listing)?, actual_metadata);
    drop(book);
    let mut book = open()?;
    let (expected, expected_metadata) = {
        let mut log = book.journal.lock().unwrap();
        assert_eq!(log.ids().len(), count + 1);
        assert!(log.delivery(WRITER, true)?.is_none());
        let id = log.ids().last().unwrap();
        assert!(log.live_range(LIVE, &source, id));
        for pin in [id.as_str(), ""] {
            assert_eq!(
                ink::native_hash(&log.read(pin, &key)?.unwrap()).unwrap(),
                ink::native_hash(after).unwrap()
            );
        }
        let title = log.read("", "metadata")?.unwrap();
        let actual: serde_json::Value = serde_json::from_slice(&title)?;
        let wanted: serde_json::Value = serde_json::from_slice(actual_metadata)?;
        for field in ["visibleName", "lastModified"] {
            assert_eq!(actual[field], wanted[field]);
        }
        let inv = log.inventory();
        log.confirm(&inv)?;
        (log.read("", &key)?.unwrap(), title)
    };
    let path = format!("{DOC}/{PAGE}.rm");
    let title = format!("{DOC}.metadata");
    let mut paths = vec![path.as_str()];
    if actual_metadata != expected_metadata {
        paths.push(&title);
    }
    assert!(book.update(local).await?);
    if let Some(wire) = probe.as_mut() {
        wire.expect(DOC, &paths).await;
    }
    drop(book);
    let mut book = open()?;
    assert!(!book.update(local).await?);
    if let Some(wire) = probe.as_mut() {
        wire.silent().await;
    }
    let log = book.journal.lock().unwrap();
    assert_eq!(log.ids().len(), count + 1);
    assert!(log.pending_keys().is_empty());
    assert!(log.delivery(WRITER, true)?.is_none());
    assert!(log.fully_confirmed());
    assert!(fs::read(&page)? == expected);
    assert_eq!(fs::read(&index)?, tree(&expected));
    assert_eq!(fs::read(&listing)?, expected_metadata);
    assert_eq!(fs::read(pending)?, receipt);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interrupted_installs_converge() {
    use futures_util::FutureExt;
    use std::{env, panic::AssertUnwindSafe};
    let seed = env::var("WEFT_HISTORY_SEED")
        .ok()
        .map(|s| s.parse::<u64>().expect("decimal seed"));
    let requested = env::var("WEFT_HISTORY_CASES")
        .ok()
        .map(|s| s.parse::<u64>().expect("decimal count"));
    let first = seed.unwrap_or(0);
    let count = requested.unwrap_or(if seed.is_some() { 1 } else { 9 });
    assert!((1..=512).contains(&count));
    let mut probe = ReloadProbe::start().await;
    for i in 0..count {
        let seed = first.wrapping_add(i);
        let case = Schedule::generate(seed);
        let crash = crash::Crash::generate(seed);
        let result = AssertUnwindSafe(async {
            exercise(&case, &mut probe).await?;
            crash.run(&mut probe).await?;
            // A default nine-seed run hits each real index failure family.
            if seed % 4 == 0 {
                crash::indexed_restart(seed / 4, &mut probe).await?;
            }
            Ok::<_, io::Error>(())
        })
        .catch_unwind()
        .await;
        if !matches!(result, Ok(Ok(()))) {
            panic!("WEFT_HISTORY_SEED={seed} WEFT_HISTORY_CASES=1 {case:?} {crash:?} {result:?}");
        }
    }
    if seed.is_some() || requested.is_some() {
        eprintln!("checked {count} tablet installs and {count} worker exits, first seed {first}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reencoded_parent_preserves_the_pending_receipt() -> io::Result<()> {
    let mut probe = ReloadProbe::start().await;
    exercise(
        &Schedule {
            stop: Stop::RawParent,
            depth: 1,
            extra: 1,
            rename: false,
        },
        &mut probe,
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_reload_retries_the_installed_page_after_restart() -> io::Result<()> {
    let Some(disconnected) = ReloadProbe::start().await else {
        return Ok(());
    };
    let mut f = Fixture::new()?;
    let native = f.state.store.xochitl_dir.clone();
    let page = f.page();
    let index = native.join(".tree");
    let prior = fs::read(&page)?;
    assert!(prior != f.projection);
    fs::write(&index, tree(&prior))?;
    let (ids, delivery) = {
        let log = f.book.journal.lock().unwrap();
        (
            log.ids().cloned().collect::<Vec<_>>(),
            log.delivery(&f.writer, false)?.unwrap(),
        )
    };

    // Close the real connection. The first send happens only after the
    // guarded page rename and index update, before the receipt is committed.
    f.state.dbus = Some(disconnected.bus());
    disconnected
        .bus()
        .connection()
        .clone()
        .close()
        .await
        .unwrap();
    let (result, row) = observe_update(f.step(&mut Worker::default())).await;
    let err = result.unwrap_err();
    assert_eq!(err.kind(), io::ErrorKind::WouldBlock);
    assert_eq!(err.to_string(), "Editor reload pending");
    assert_eq!(row["outcome"], "blocked");
    assert_eq!(
        row["stagesUs"].as_array().unwrap().last().unwrap()[0],
        "notify"
    );
    assert!(fs::read(&page)? == f.projection);
    assert_eq!(fs::read(&index)?, tree(&f.projection));
    let stamps = || -> io::Result<_> {
        Ok([
            FileStamp::from_metadata(&page.symlink_metadata()?).unwrap(),
            FileStamp::from_metadata(&index.symlink_metadata()?).unwrap(),
        ])
    };
    let installed = stamps()?;
    drop(disconnected);

    let mut connected = ReloadProbe::start().await.expect("restart private bus");
    for retry in [true, false] {
        // Rebuild the worker from disk. Neither the already installed page
        // nor the repaired index should be rewritten just to send a signal.
        drop(f.book.journal);
        let log = Journal::open(&f._temp.path().join("history"), vault())?;
        assert!(log.ids().eq(&ids));
        assert!(log.delivery(&f.writer, true)?.as_ref() == retry.then_some(&delivery));
        f.signal = relay::Signal::new(&log);
        f.book.journal = Arc::new(Mutex::new(log));
        f.book.stamps.clear();
        f.state.store = Store::new(native.clone());
        f.state.dbus = Some(connected.bus());
        f.step(&mut Worker::default()).await?;
        if retry {
            connected.expect(DOC, &[&format!("{DOC}/{PAGE}.rm")]).await;
        } else {
            connected.silent().await;
        }
        assert!(stamps()? == installed);
        assert!(fs::read(&page)? == f.projection);
        assert_eq!(fs::read(&index)?, tree(&f.projection));
        let log = f.book.journal.lock().unwrap();
        assert!(log.ids().eq(&ids));
        assert!(log.delivery(&f.writer, true)?.is_none());
        assert!(log.fully_confirmed());
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn editor_lock_during_reload_does_not_repeat_the_signal() -> io::Result<()> {
    let Some(mut probe) = ReloadProbe::start().await else {
        return Ok(());
    };
    let mut f = Fixture::new()?;
    f.state.dbus = Some(probe.bus());
    let native = f.state.store.xochitl_dir.clone();
    let lock = native.join(format!("{DOC}.lock"));
    let index = native.join(".tree");
    fs::write(&index, tree(&fs::read(f.page())?))?;
    // The real listener publishes this lock as soon as it receives
    // documentFinished. The lock disappears when the thumbnail is ready.
    let hook = move |point: &str| {
        if point == "reload" {
            fs::write(&lock, []).unwrap();
            let held = lock.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(65)).await;
                fs::remove_file(held).unwrap();
            });
        }
    };
    let mut worker = Worker::default();
    let (result, row) =
        observe_update(delivery::EDIT_DURING_INSTALL.scope(Box::new(hook), f.step(&mut worker)))
            .await;
    result?;
    assert_eq!(row["outcome"], "ok");
    let stages = row["stagesUs"].as_array().unwrap();
    assert!(stages.windows(3).any(|s| s[0][0] == "notify"
        && s[1][0] == "confirm"
        && s[2][0] == "receipt"
        && s[1][1].as_u64().unwrap() >= 50_000));
    probe.expect(DOC, &[&format!("{DOC}/{PAGE}.rm")]).await;
    f.step(&mut worker).await?;
    probe.silent().await;
    assert!(fs::read(f.page())? == f.projection);
    assert_eq!(fs::read(index)?, tree(&f.projection));
    let log = f.book.journal.lock().unwrap();
    assert!(log.delivery(&f.writer, true)?.is_none());
    assert!(log.fully_confirmed());
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn displaced_sources_retain_their_cleanup_receipt_until_directory_sync() -> io::Result<()> {
    for kind in ["pdf", "epub"] {
        let mut f = Fixture::with_kind(kind)?;
        let root = f.state.store.xochitl_dir.clone();
        let source = root.join(format!("{DOC}.{kind}"));
        let index = root.join(".tree");
        fs::write(&index, tree(&fs::read(f.page())?))?;
        f.step(&mut Worker::default()).await?;
        let (mut d, saves) = {
            let mut j = f.book.journal.lock().unwrap();
            j.capture(
                LIVE,
                [Ok((kind.into(), b"replacement".to_vec()))],
                || Ok(()),
            )?;
            let inventory = j.inventory();
            j.confirm(&inventory)?;
            let d = j.delivery(WRITER, false)?.unwrap();
            assert_eq!(d.keys, [kind]);
            let saves = j.ids().cloned().collect::<Vec<_>>();
            (d, saves)
        };
        let displaced = root.join(format!(".weft-{}-{kind}", d.source));
        let slot = displaced.clone();
        let hook = move |point: &str| {
            if point == "committed" {
                assert_eq!(fs::read(&slot).unwrap(), b"original");
                crate::store::fail_directory_sync_once(&root);
            }
        };
        let error = delivery::EDIT_DURING_INSTALL
            .scope(Box::new(hook), f.step(&mut Worker::default()))
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "injected asset directory sync failure");
        assert!(!displaced.try_exists()?);
        assert_eq!(fs::read(&source)?, b"replacement");

        // An absent slot after the failed fsync is not proof of a durable
        // unlink. A second failed fsync on retry must retain the receipt.
        d.committed = true;
        assert!(
            f.book
                .journal
                .lock()
                .unwrap()
                .delivery(WRITER, true)?
                .as_ref()
                == Some(&d)
        );
        let root = f.state.store.xochitl_dir.clone();
        let hook = move |point: &str| {
            if point == "committed" {
                crate::store::fail_directory_sync_once(&root);
            }
        };
        let error = delivery::EDIT_DURING_INSTALL
            .scope(Box::new(hook), f.step(&mut Worker::default()))
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "injected asset directory sync failure");
        assert!(!displaced.try_exists()?);
        assert!(
            f.book
                .journal
                .lock()
                .unwrap()
                .delivery(WRITER, true)?
                .as_ref()
                == Some(&d)
        );

        // Model the unlink not surviving a power failure, and require
        // cleanup without a second install.
        fs::write(&displaced, b"original")?;
        drop(f.book.journal);
        let log = Journal::open(&f._temp.path().join("history"), vault())?;
        assert!(log.delivery(WRITER, true)?.as_ref() == Some(&d));
        assert_eq!(log.head(WRITER).as_ref(), Some(&d.source));
        assert!(log.ids().eq(&saves));
        f.book.journal = Arc::new(Mutex::new(log));
        f.book.stamps.clear();
        f.step(&mut Worker::default()).await?;
        assert!(!displaced.try_exists()?);
        assert_eq!(fs::read(&source)?, b"replacement");
        assert_eq!(fs::read(f.page())?, f.projection);
        assert_eq!(fs::read(&index)?, tree(&f.projection));
        drop(f.book.journal);
        let log = Journal::open(&f._temp.path().join("history"), vault())?;
        assert!(log.ids().eq(&saves));
        assert!(log.delivery(WRITER, true)?.is_none());
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn saved_pen_before_predecessor_check_leaves_no_intent_and_reopens_once() -> io::Result<()> {
    // Two different recorded pens extend clock 68 independently. The
    // tablet saves the original recording through 69. Only adjust the
    // remote stroke's left link so clock 70 does not depend on 69.
    let cuts = recordings();
    let base = ink::native_apply(None, &[ink::native_changes(None, cuts[0]).unwrap()]).unwrap();
    let saved = cuts[1];
    let mut other = cuts[2].strip_prefix(saved).unwrap().to_vec();
    assert_eq!(&other[11..17], &[0x2f, 1, 70, 0x3f, 1, 69]);
    other[16] = 68;
    let remote = [cuts[0], &other].concat();
    let mut f = Fixture::with_install("notebook", base.page(), &remote, None)?;
    let mut probe = ReloadProbe::start().await;
    f.state.dbus = probe.as_ref().map(ReloadProbe::bus);
    let native = f.state.store.xochitl_dir.clone();
    let page = f.page();
    let index = native.join(".tree");
    let old_index = tree(base.page());
    fs::write(&index, &old_index)?;
    let history = f._temp.path().canonicalize()?.join("history");
    let (saves, expected) = {
        let log = f.book.journal.lock().unwrap();
        (
            log.ids().cloned().collect::<Vec<_>>(),
            log.delivery(WRITER, false)?.unwrap(),
        )
    };
    let dest = page.clone();
    let hook = move |point: &str| {
        assert_ne!(point, "stage", "a pen raced the preflight check");
        if point == "check-target" {
            assert_eq!(fs::read(&dest).unwrap(), base.page());
            let tmp = dest.with_extension("rm.tmp");
            fs::write(&tmp, saved).unwrap();
            fs::File::open(&tmp).unwrap().sync_all().unwrap();
            fs::rename(tmp, &dest).unwrap();
            fs::File::open(dest.parent().unwrap())
                .unwrap()
                .sync_all()
                .unwrap();
        }
    };
    delivery::EDIT_DURING_INSTALL
        .scope(Box::new(hook), f.step(&mut Worker::default()))
        .await
        .unwrap_err();
    drop(f.book.journal);
    let check_disk = || -> io::Result<()> {
        assert_eq!(fs::read(&page)?, saved);
        assert_eq!(fs::read(&index)?, old_index);
        assert_eq!(fs::read_dir(page.parent().unwrap())?.count(), 1);
        Ok(())
    };
    check_disk()?;
    {
        let log = Journal::open(&history, vault())?;
        assert!(log.ids().eq(&saves));
        assert!(log.delivery(WRITER, true)?.is_none());
        assert!(log.delivery(WRITER, false)?.as_ref() == Some(&expected));
    }
    // No watcher event, relay, confirmation or in-memory page cache.
    let key = format!("{PAGE}/ink");
    let mut captured = None;
    for _ in 0..2 {
        let log = Journal::open(&history, vault())?;
        f.signal = relay::Signal::new(&log);
        f.book.journal = Arc::new(Mutex::new(log));
        f.book.stamps.clear();
        f.state.store = Store::new(native.clone());
        f.step(&mut Worker::default()).await?;
        drop(f.book.journal);
        check_disk()?;
        let log = Journal::open(&history, vault())?;
        assert!(log.delivery(WRITER, true)?.is_none());
        assert!(log.ids().take(saves.len()).eq(&saves));
        assert_eq!(log.ids().len(), saves.len() + 1);
        let id = log.ids().last().unwrap();
        assert_eq!(&*captured.get_or_insert_with(|| id.clone()), id);
        assert_eq!(log.log().kind(id), Some("tablet"));
        assert!(log.verify_entry(&log.head(WRITER).unwrap(), &key, saved)?);
        let live = log.read("", &key)?.unwrap();
        // Compare the recorded tool and samples without the placement
        // links or trailing stamp, which can use different author slots.
        for frame in [saved.strip_prefix(cuts[0]).unwrap(), other.as_slice()] {
            assert!(frame.ends_with(&[0x6f, 0, 1]));
            let sample = &frame[30..frame.len() - 3];
            assert_eq!(
                live.windows(sample.len()).filter(|w| *w == sample).count(),
                1
            );
        }
    }
    if let Some(bus) = &mut probe {
        bus.silent().await;
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fresh_ink_checks_its_predecessor_once_after_staging() -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Race {
        None,
        AlreadyInstalled,
        AlreadyInstalledSyncFails,
        Diverged,
        DirectorySync,
    }

    let mut reads = Vec::new();
    for race in [
        Race::None,
        Race::AlreadyInstalled,
        Race::AlreadyInstalledSyncFails,
        Race::Diverged,
        Race::DirectorySync,
    ] {
        let mut f = Fixture::new()?;
        let page = f.page();
        let start = fs::metadata(&page)?.ino();
        let index = f.state.store.xochitl_dir.join(".tree");
        let prior = fs::read(&page)?;
        fs::write(&index, tree(&prior))?;
        let wanted = f.projection.clone();
        let path = page.clone();
        let counter = Arc::new(Mutex::new((false, 0)));
        let observer = counter.clone();
        let hook = move |point: &str| {
            let mut state = observer.lock().unwrap();
            match point {
                "stage" => {
                    state.0 = true;
                    match race {
                        Race::None => (),
                        Race::AlreadyInstalled => fs::write(&path, &wanted).unwrap(),
                        Race::AlreadyInstalledSyncFails => {
                            fs::write(&path, &wanted).unwrap();
                            crate::store::fail_directory_sync_once(path.parent().unwrap())
                        }
                        Race::Diverged => fs::write(&path, DIVERGED).unwrap(),
                        Race::DirectorySync => {
                            crate::store::fail_directory_sync_once(path.parent().unwrap())
                        }
                    }
                }
                "before-index" => state.0 = false,
                "check-target" if state.0 => state.1 += 1,
                _ => (),
            }
        };
        let mut worker = Worker::default();
        let result = delivery::EDIT_DURING_INSTALL
            .scope(Box::new(hook), f.step(&mut worker))
            .await;
        let success = matches!(race, Race::None | Race::AlreadyInstalled);
        if success {
            result?;
            assert_eq!(fs::read(&index)?, tree(&f.projection));
        } else {
            let error = result.unwrap_err();
            if matches!(race, Race::DirectorySync | Race::AlreadyInstalledSyncFails) {
                assert_eq!(error.to_string(), "injected asset directory sync failure");
            }
            assert_eq!(fs::read(&index)?, tree(&prior));
        }
        if matches!(
            race,
            Race::AlreadyInstalled | Race::AlreadyInstalledSyncFails | Race::Diverged
        ) {
            assert_eq!(fs::metadata(&page)?.ino(), start);
        }
        if race == Race::Diverged {
            assert_eq!(fs::read(&page)?, DIVERGED);
        } else {
            assert_eq!(fs::read(&page)?, f.projection);
        }
        drop(f.book.journal);
        let log = Journal::open(&f._temp.path().join("history"), vault())?;
        assert_eq!(log.delivery(WRITER, true)?.is_none(), success);
        assert_eq!(log.needs_install(WRITER), !success);
        reads.push(counter.lock().unwrap().1);
    }
    assert_eq!(reads, [1, 1, 1, 1, 1]);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_ink_install_finishes_in_one_verified_state_change() -> io::Result<()> {
    let mut f = Fixture::new()?;
    let path = f.page();
    let index = f.state.store.xochitl_dir.join(".tree");
    fs::write(&index, tree(&fs::read(&path)?))?;
    let journal = f.book.journal.clone();
    let saved = journal.lock().unwrap().ids().cloned().collect::<Vec<_>>();
    let stage = Arc::new(Mutex::new(None));
    let observed = stage.clone();
    let hook = move |point: &str| {
        if point == "stage" {
            *observed.lock().unwrap() = Some(journal.lock().unwrap().progress());
        }
    };
    let mut worker = Worker::default();
    delivery::EDIT_DURING_INSTALL
        .scope(Box::new(hook), f.step(&mut worker))
        .await?;
    assert_eq!(fs::read(&path)?, f.projection);
    assert_eq!(fs::read(&index)?, tree(&f.projection));
    drop(f.book.journal);
    let log = Journal::open(&f._temp.path().join("history"), vault())?;
    assert_eq!(log.progress(), stage.lock().unwrap().unwrap() + 1);
    assert!(log.ids().eq(&saved));
    assert!(log.delivery(&f.writer, true)?.is_none());
    assert!(!log.needs_install(&f.writer));
    let tip = log.head(&f.writer).unwrap();
    assert_eq!(log.read(&tip, &format!("{PAGE}/ink"))?, Some(f.projection));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fresh_ink_does_not_stage_into_a_redirected_directory() -> io::Result<()> {
    let mut f = Fixture::new()?;
    let page = f.page();
    let index = f.state.store.xochitl_dir.join(".tree");
    let prior = fs::read(&page)?;
    fs::write(&index, tree(&prior))?;
    let original = page.parent().unwrap().to_owned();
    let displaced = original.with_extension("before-stage");
    let foreign = tempfile::tempdir()?;
    let foreign_path = foreign.path().to_owned();
    let displaced_path = displaced.clone();
    let hook = move |point: &str| {
        if point == "stage" {
            fs::rename(&original, &displaced_path).unwrap();
            std::os::unix::fs::symlink(&foreign_path, &original).unwrap();
        }
    };
    let mut worker = Worker::default();
    let _error = delivery::EDIT_DURING_INSTALL
        .scope(Box::new(hook), f.step(&mut worker))
        .await
        .unwrap_err();
    assert_eq!(fs::read_dir(foreign.path())?.count(), 0);
    assert_eq!(fs::read(displaced.join(page.file_name().unwrap()))?, prior);
    assert_eq!(fs::read(&index)?, tree(&prior));
    assert!(f
        .book
        .journal
        .lock()
        .unwrap()
        .delivery(WRITER, true)?
        .is_some());
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn private_temp_is_durable_before_publish_and_rejected_after_change() -> io::Result<()> {
    let mut f = Fixture::new()?;
    let page = f.page();
    let index = f.state.store.xochitl_dir.join(".tree");
    let prior = fs::read(&page)?;
    fs::write(&index, tree(&prior))?;
    let expected = f.projection.clone();
    let path = page.clone();
    let log = f.book.journal.clone();
    let reached = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let observed = reached.clone();
    let before = prior.clone();
    let hook = move |point: &str| {
        if point != "stage" {
            return;
        }
        // This is the actual delivery worker after its existing durable
        // journal commit. The original physical page must be unchanged.
        assert!(log.lock().unwrap().delivery(WRITER, true).unwrap().is_some());
        assert_eq!(fs::read(&path).unwrap(), before);
        let temp = fs::read_dir(path.parent().unwrap()).unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|name| name.file_name().unwrap().to_string_lossy()
                .starts_with(crate::store::DURABLE_TEMP_PREFIX)).unwrap();
        assert_eq!(fs::read(&temp).unwrap(), expected);
        fs::write(temp, b"changed after preparation").unwrap();
        observed.store(true, std::sync::atomic::Ordering::Release);
    };
    let err = delivery::EDIT_DURING_INSTALL
        .scope(Box::new(hook), f.step(&mut Worker::default()))
        .await.unwrap_err();
    assert!(reached.load(std::sync::atomic::Ordering::Acquire));
    assert_eq!(err.kind(), io::ErrorKind::WouldBlock);
    assert_eq!(fs::read(&page)?, prior);
    assert_eq!(fs::read(&index)?, tree(&prior));
    drop(f.book.journal);
    let log = Journal::open(&f._temp.path().join("history"), vault())?;
    assert!(log.delivery(WRITER, true)?.is_some());
    assert!(log.fully_confirmed());
    f.book.journal = Arc::new(Mutex::new(log));
    f.book.stamps.clear();
    f.step(&mut Worker::default()).await?;
    assert_eq!(fs::read(&page)?, f.projection);
    assert_eq!(fs::read(&index)?, tree(&f.projection));
    assert!(f.book.journal.lock().unwrap().delivery(WRITER, true)?.is_none());
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn overlapped_temp_directory_sync_failure_replays_pending_ink() -> io::Result<()> {
    let mut f = Fixture::new()?;
    let page = f.page();
    let prior = fs::read(&page)?;
    let index = f.state.store.xochitl_dir.join(".tree");
    fs::write(&index, tree(&prior))?;
    let parent = page.parent().unwrap().to_owned();
    let saves = f.book.journal.lock().unwrap().ids().cloned().collect::<Vec<_>>();
    let hook = move |point: &str| {
        if point == "stage" {
            let staged = fs::read_dir(&parent).unwrap().any(|path| {
                path.unwrap().file_name().to_string_lossy()
                    .starts_with(crate::store::DURABLE_TEMP_PREFIX)
            });
            assert!(staged);
            crate::store::fail_directory_sync_once(&parent);
        }
    };
    let err = delivery::EDIT_DURING_INSTALL
        .scope(Box::new(hook), f.step(&mut Worker::default()))
        .await.unwrap_err();
    assert_eq!(err.to_string(), "injected asset directory sync failure");
    // The exact new inode has been published but the directory sync failed.
    // It may survive the crash, so keep the pending intent and old index.
    assert_eq!(fs::read(&page)?, f.projection);
    assert_eq!(fs::read(&index)?, tree(&prior));
    drop(f.book.journal);
    let log = Journal::open(&f._temp.path().join("history"), vault())?;
    assert!(log.delivery(WRITER, true)?.is_some());
    assert!(log.ids().eq(&saves));
    f.book.journal = Arc::new(Mutex::new(log));
    f.book.stamps.clear();
    f.step(&mut Worker::default()).await?;
    assert_eq!(fs::read(&page)?, f.projection);
    assert_eq!(fs::read(&index)?, tree(&f.projection));
    let log = f.book.journal.lock().unwrap();
    assert!(log.ids().eq(&saves));
    assert!(log.delivery(WRITER, true)?.is_none());
    assert!(log.fully_confirmed());
    Ok(())
}
