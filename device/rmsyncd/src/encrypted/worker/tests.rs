use super::*;
use crate::{server::AppState, store::Store};
use std::sync::atomic::Ordering::Acquire;

const DOC: &str = "00000000-1111-2222-3333-444444444444";
const PAGE: &str = "00000000-1111-2222-3333-444444444445";
const INSTALLED: &[u8] = include_bytes!("../../../../../fixtures/ferrari-bridge-real-page.rm");
const DIVERGED: &[u8] = include_bytes!("../../../../../fixtures/ferrari-text-sizes-numbered.rm");

tokio::task_local! {
    pub(super) static BEFORE_JOURNAL: Arc<tokio::sync::Notify>;
    pub(super) static BEFORE_INDEX: Arc<tokio::sync::Notify>;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn blocked_journals_dont_consume_the_reader_budget() -> io::Result<()> {
    use std::{process::Command, sync::mpsc};
    const CHILD: &str = "WEFT_PRIVATE_INPUT_TEST";
    // Isolate the process-wide semaphore from all other parallel tests.
    let Some(done) = std::env::var_os(CHILD) else {
        let dir = tempfile::tempdir()?;
        let done = dir.path().join("done");
        let status = Command::new(std::env::current_exe()?)
            .arg("--exact")
            .arg("encrypted::worker::tests::blocked_journals_dont_consume_the_reader_budget")
            .arg("--nocapture")
            .env(CHILD, &done)
            .status()?;
        assert!(status.success());
        assert_eq!(fs::read(done)?, b"done");
        return Ok(());
    };
    let a = Fixture::new()?;
    let mut b = Fixture::new()?;
    let mut active = Fixture::new()?;
    let history = a.book.journal.clone();
    let index = Arc::new(Mutex::new(None));
    b.book.indexed = Some(index.clone());
    let (held_tx, held) = mpsc::channel();
    let (release, end) = mpsc::channel();
    let holder = std::thread::spawn(move || {
        let _history = history.lock().unwrap();
        let _index = index.lock().unwrap();
        held_tx.send(()).unwrap();
        let _ = end.recv_timeout(Duration::from_secs(30));
    });
    held.recv_timeout(Duration::from_secs(10)).unwrap();
    let mut blocked = Vec::new();
    for (mut f, gate) in [(a, &BEFORE_JOURNAL), (b, &BEFORE_INDEX)] {
        let entered = Arc::new(tokio::sync::Notify::new());
        blocked.push(tokio::spawn(gate.scope(entered.clone(), async move {
            let mut worker = Worker::default();
            f.step(&mut worker).await?;
            assert_eq!(fs::read(f.page())?, f.projection);
            Ok::<_, io::Error>(())
        })));
        tokio::time::timeout(Duration::from_secs(10), entered.notified())
            .await
            .unwrap();
    }
    let slots = relay::SCANS.available_permits();
    let mut worker = Worker::default();
    // Poll the third real worker even on the old implementation. A
    // parked input with no available slot cannot run until release.
    let passed = tokio::select! {
        biased;
        result = active.step(&mut worker) => result.is_ok(),
        _ = std::future::ready(()), if slots == 0 => false,
        _ = tokio::time::sleep(Duration::from_secs(10)) => false,
    };
    let complete = fs::read(active.page())? == active.projection;
    let remaining = relay::SCANS.available_permits();
    let waiting = blocked.iter().all(|job| !job.is_finished());
    release.send(()).unwrap();
    holder.join().unwrap();
    for task in blocked {
        task.await.unwrap()?;
    }
    assert_eq!(
        slots, 2,
        "both workers were still waiting for private state"
    );
    assert_eq!(remaining, 2, "both private locks are still held");
    assert!(passed && complete && waiting);
    assert!(active
        .book
        .journal
        .lock()
        .unwrap()
        .delivery(&active.writer, true)?
        .is_none());
    fs::write(PathBuf::from(done), b"done")
}

struct Fixture {
    _temp: tempfile::TempDir,
    book: Notebook,
    state: AppState,
    writer: String,
    signal: Arc<relay::Signal>,
    projection: Vec<u8>,
}

impl Fixture {
    fn new() -> io::Result<Self> {
        Self::with_kind("notebook")
    }

    fn with_kind(kind: &str) -> io::Result<Self> {
        Self::with_install(
            kind,
            &weft_revisions::ink::empty_page(PAGE).unwrap(),
            INSTALLED,
            None,
        )
    }

    fn with_install(
        kind: &str,
        initial: &[u8],
        page: &[u8],
        metadata: Option<&[u8]>,
    ) -> io::Result<Self> {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir()?;
        fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o700))?;
        let base = temp.path().canonicalize()?;
        let native = base.join("native");
        let journal = base.join("history");
        fs::create_dir_all(native.join(DOC))?;
        fs::create_dir(&journal)?;
        let store = Store::new(native.clone());
        let state = AppState {
            store,
            dbus: None,
            events: tokio::sync::broadcast::channel(1).0,
            firmware: String::new(),
            model: String::new(),
        };
        let scope = "01".repeat(16);
        let writer = "02".repeat(16);
        let mut log = Journal::open(&journal, Vault::new(&[1; 16], &[2; 32]).unwrap())?;
        fs::write(
            native.join(format!("{DOC}.metadata")),
            br#"{"type":"DocumentType","parent":"","visibleName":"A"}"#,
        )?;
        fs::write(
            native.join(format!("{DOC}.content")),
            format!(r#"{{"fileType":"{kind}","pages":["{PAGE}"]}}"#),
        )?;
        if kind != "notebook" {
            fs::write(native.join(format!("{DOC}.{kind}")), b"original")?;
        }
        let path = state.store.page_path(DOC, PAGE);
        fs::write(&path, initial)?;
        let files = inventory(&state.store, DOC)?;
        log.capture(
            &scope,
            std::iter::once(Ok(("document".into(), DOC.as_bytes().to_vec()))).chain(changed_files(
                &native,
                &files,
                &Files::new(),
            )),
            || Ok(()),
        )?;
        let first = log.head(&scope).unwrap();
        log.confirm(&log.inventory())?;
        log.attach(&writer, Provenance::Editor, Some(&first))?;
        log.capture(
            &scope,
            std::iter::once(Ok((format!("{PAGE}/ink"), page.to_vec())))
                .chain(metadata.map(|m| Ok(("metadata".into(), m.to_vec())))),
            || Ok(()),
        )?;
        log.confirm(&log.inventory())?;
        let projection = assert_native_projection(
            &log,
            &log.head(&scope).unwrap(),
            &format!("{PAGE}/ink"),
            &[&fs::read(path)?, page],
        );
        let signal = relay::Signal::new(&log);
        let book = Notebook {
            document: DOC.into(),
            library: scope,
            kind: Some(kind.into()),
            journal: Arc::new(Mutex::new(log)),
            relay: None,
            stamps: Files::new(),
            indexed: None,
        };
        Ok(Self {
            _temp: temp,
            book,
            state,
            writer,
            signal,
            projection,
        })
    }

    fn page(&self) -> PathBuf {
        self.state.store.page_path(DOC, PAGE)
    }

    async fn step(&mut self, worker: &mut Worker) -> io::Result<()> {
        self.poll(worker, None).await
    }

    async fn poll(&mut self, worker: &mut Worker, root: Option<&relay::Signal>) -> io::Result<()> {
        let copy = Local {
            state: &self.state,
            writer: Some(&self.writer),
            stock: None,
            wake: &self.signal.wake,
            deliver: true,
        };
        worker.poll(&mut self.book, copy, &self.signal, root).await
    }

    fn interrupted(&self) -> io::Result<()> {
        let mut log = self.book.journal.lock().unwrap();
        let pending = log.delivery(&self.writer, false)?.unwrap();
        log.stage_delivery(&pending)?;
        fs::write(self.page(), DIVERGED)
    }

    fn retained(&self) -> io::Result<(Journal, String)> {
        let log = self.book.journal.lock().unwrap();
        let (branch, vault) = log.local_copy(&self.writer, DOC)?;
        let dir = log
            .local_parent()?
            .join(format!("unresolved-{DOC}"))
            .join(&branch);
        let copy = Journal::open(&dir, vault)?;
        let id = copy.ids().last().unwrap().clone();
        Ok((copy, id))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn late_folder_rename_at_enrollment_handoff() -> io::Result<()> {
    use std::sync::atomic::AtomicBool;
    for interrupted in [false, true] {
        let mut f = Fixture::new()?;
        let root = tempfile::tempdir()?;
        f.state.store = Store::new(root.path().canonicalize()?).with_stock_index();
        let pin = f
            .book
            .journal
            .lock()
            .unwrap()
            .head(&f.book.library)
            .unwrap();
        let writer = "03".repeat(16);
        let store = &f.state.store;
        let observed = AtomicBool::new(false);
        let verify = || {
            // Join checks ownership again after install_files has published
            // metadata and returned, before asking the editor to reload.
            if !root.path().join(format!("{DOC}.metadata")).exists() {
                return true;
            }
            observed.store(true, Release);
            if !store.published_event(Path::new(DOC)) {
                store.native_write(DOC);
            }
            !interrupted
        };
        let local = Local {
            state: &f.state,
            writer: Some(&writer),
            stock: Some(&verify),
            wake: &f.signal.wake,
            deliver: true,
        };
        let joined = f.book.join_state(local, &pin, false).await;
        assert!(observed.load(Acquire));
        assert!(
            store.quiet_in(DOC).is_none(),
            "our own delayed folder rename paused enrollment"
        );
        assert!(!store.published_event(Path::new(DOC)));
        assert_eq!(joined.is_err(), interrupted);
        let marker = root.path().join(DOC).join(format!(".weft-enroll-{writer}"));
        assert_eq!(marker.exists(), interrupted);
        assert!(fs::read(f.page())? == f.projection);
    }
    Ok(())
}

#[tokio::test]
async fn privacy_and_free_changes_interrupt_idle_work_without_queuing_retries() -> io::Result<()> {
    let f = Fixture::new()?;
    let signal = f.signal;
    for stop in [relay::Signal::pause, relay::Signal::hide] {
        let background = signal.wake.notified();
        stop(&signal, true);
        assert!(signal.paused());
        tokio::time::timeout(Duration::from_secs(1), background)
            .await
            .unwrap();
        let waiting = signal.wake.notified();
        tokio::pin!(waiting);
        stop(&signal, true);
        assert!(!waiting.as_mut().enable());
        stop(&signal, false);
        assert!(!signal.paused());
        tokio::time::timeout(Duration::from_secs(1), waiting)
            .await
            .unwrap();
    }
    Ok(())
}

fn notified(signal: &relay::Signal) -> bool {
    let waiting = signal.received.notified();
    tokio::pin!(waiting);
    waiting.as_mut().enable()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_registered_paused_writer_records_ink_without_waking_discovery() -> io::Result<()> {
    let mut f = Fixture::new()?;
    let mut worker = Worker::default();
    let root = relay::Signal::new(&f.book.journal.lock().unwrap());
    f.step(&mut worker).await?;
    f.signal.pause(true);
    let before = f.signal.report_state();
    let length = f.book.journal.lock().unwrap().ids().len();
    fs::write(f.page(), DIVERGED)?;
    f.poll(&mut worker, Some(&root)).await?;
    assert_eq!(f.signal.report_state(), before);
    assert_eq!(f.book.journal.lock().unwrap().ids().len(), length + 1);
    assert!(
        !notified(&root),
        "A Free hold is not a failed first publication"
    );
    // A missed status sample must still be delivered without another save.
    {
        let _busy = f.book.journal.lock().unwrap();
        assert!(!f.signal.sample(&f.book.journal));
    }
    f.poll(&mut worker, Some(&root)).await?;
    assert!(notified(&root));
    f.poll(&mut worker, Some(&root)).await?;
    assert!(!notified(&root));
    Ok(())
}

#[test]
fn a_missed_status_sample_wakes_once_even_without_a_new_receipt() -> io::Result<()> {
    let f = Fixture::new()?;
    let before = f.signal.report_state();
    let busy = f.book.journal.lock().unwrap();
    assert!(!f.signal.sample(&f.book.journal));
    drop(busy);
    assert!(f.signal.report_due(before));
    assert!(!f.signal.report_due(before));
    let _ = f.signal.sample(&f.book.journal);
    assert!(!f.signal.report_due(before));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_confirmed_book_reports_the_first_local_scan_without_waiting_for_a_new_receipt(
) -> io::Result<()> {
    let mut f = Fixture::new()?;
    let root = relay::Signal::new(&f.book.journal.lock().unwrap());
    let copy = Local {
        state: &f.state,
        writer: Some(&f.writer),
        stock: None,
        wake: &f.signal.wake,
        deliver: false,
    };
    let local = run(&mut f.book, copy, None, &f.signal, Some(&root));
    tokio::select! {
        _ = local => panic!("writer stopped"),
        result = tokio::time::timeout(Duration::from_secs(2), root.received.notified()) => result?,
    }
    assert!(f.signal.recording.load(Acquire));
    Ok(())
}

#[test]
fn invalid_data_diagnostics_are_redacted_and_scoped_to_notebook_updates() {
    let mut worker = Worker::default();
    let data = |message| io::Error::new(io::ErrorKind::InvalidData, message);
    assert_eq!(
        worker.reason(&data("Invalid encrypted journal at /private/document")),
        " (Check, unclassified)"
    );
    let json = serde_json::from_slice::<serde_json::Value>(b"private data").unwrap_err();
    assert_eq!(worker.reason(&json.into()), " (Check, JSON)");
    assert_eq!(worker.reason(&invalid()), " (notebook validation)");
    worker.pin = Some("private id".into());
    assert_eq!(worker.reason(&data("Invalid encrypted journal")), "");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invalid_archive_input_identifies_the_failed_retention_step() -> io::Result<()> {
    let mut f = Fixture::new()?;
    f.interrupted()?;
    let content = f.state.store.xochitl_dir.join(format!("{DOC}.content"));
    fs::hard_link(content, f._temp.path().join("alias"))?;
    let mut worker = Worker::default();
    let error = f.step(&mut worker).await.unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    assert_eq!(worker.reason(&error), " (Archive, native file)");
    assert_eq!(fs::read(f.page())?, DIVERGED);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invalid_page_index_is_identified_on_install_and_resume() -> io::Result<()> {
    let mut f = Fixture::new()?;
    let mut worker = Worker::default();
    let tree = f.state.store.xochitl_dir.join(".tree");
    let ambiguous = format!("{DOC}/{PAGE}.rm").repeat(2);
    fs::write(&tree, &ambiguous)?;
    for label in [" (Install, page index)", " (Resume, page index)"] {
        let error = f.step(&mut worker).await.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert_eq!(worker.reason(&error), label);
        assert_eq!(fs::read(&tree)?, ambiguous.as_bytes());
        worker.failure.as_mut().unwrap().retry_at = Instant::now();
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_replaced_source_and_its_pen_saves_are_retained_separately() -> io::Result<()> {
    for kind in ["pdf", "epub"] {
        let mut f = Fixture::with_kind(kind)?;
        let mut worker = Worker::default();
        let path = f.state.store.xochitl_dir.join(format!("{DOC}.{kind}"));
        let name = format!("{PAGE}/ink");
        let mut first = None;
        for (source, pen) in [(b"replaced", INSTALLED), (b"changed!", DIVERGED)] {
            fs::write(&path, source)?;
            fs::write(f.page(), pen)?;
            let error = f.step(&mut worker).await.unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
            assert_eq!(worker.reason(&error), " (Capture, source mismatch)");
            assert!(!f.signal.recording.load(Acquire));
            assert_eq!(fs::read(&path)?, source);
            assert!(fs::read(f.page())? == pen);
            let (copy, latest) = f.retained()?;
            assert!(copy.matches_entry(&latest, kind, source));
            assert!(copy.matches_entry(&latest, &archive_key(&name), pen));
            let prior = first.get_or_insert(latest.clone());
            assert!(copy.matches_entry(prior, kind, b"replaced"));
            assert!(copy.matches_entry(prior, &archive_key(&name), INSTALLED));
            let next = worker.failure.as_ref().unwrap().retry_at;
            assert!(next > Instant::now() + Duration::from_secs(90));
            f.step(&mut worker).await?;
            assert_eq!(worker.failure.as_ref().unwrap().retry_at, next);
            let log = f.book.journal.lock().unwrap();
            assert_eq!(log.ids().len(), 2);
            assert!(log.matches_entry("", kind, b"original"));
            assert!(log.delivery(&f.writer, true)?.is_none());
        }
        fs::write(path, b"original")?;
        f.step(&mut worker).await?;
        assert!(worker.failure.is_none());
        assert!(f.signal.recording.load(Acquire));
        let log = f.book.journal.lock().unwrap();
        assert!(log.matches_entry(&log.head(&f.writer).unwrap(), &name, DIVERGED));
        assert!(log.unpublished(&f.writer));
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_provisional_editor_cannot_resume_an_interrupted_install() -> io::Result<()> {
    let mut f = Fixture::new()?;
    let original = fs::read(f.page())?;
    {
        let mut log = f.book.journal.lock().unwrap();
        let delivery = log.delivery(&f.writer, false)?.unwrap();
        log.stage_delivery(&delivery)?;
    }
    let mut worker = Worker::default();
    let copy = Local {
        state: &f.state,
        writer: Some(&f.writer),
        stock: None,
        wake: &f.signal.wake,
        deliver: false,
    };
    assert!(worker.advance(&mut f.book, copy, &f.signal).await.is_err());
    assert!(fs::read(f.page())? == original);
    assert!(f
        .book
        .journal
        .lock()
        .unwrap()
        .delivery(&f.writer, true)?
        .is_some());
    f.step(&mut worker).await?;
    assert!(fs::read(f.page())? == f.projection);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_replay_is_quiet_until_real_change_and_keeps_all_versions() -> io::Result<()> {
    let mut f = Fixture::new()?;
    f.interrupted()?;
    let mut worker = Worker::default();
    let error = f.step(&mut worker).await.unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    assert_eq!(worker.reason(&error), " (Resume, journal validation)");
    let at = worker.failure.as_ref().unwrap().retry_at;
    assert!(at > Instant::now() + Duration::from_secs(90));
    assert!(f.book.stamps.is_empty());
    assert!(!f.signal.recording.load(Acquire));
    let (copy, id) = f.retained()?;
    let raw = archive_key(&format!("{PAGE}/ink"));
    assert!(copy.matches_entry(&id, &raw, DIVERGED));
    drop(copy);
    for _ in 0..20 {
        // Include a notification that arrived before we began waiting.
        f.signal.received.notify_one();
        tokio::time::timeout(Duration::from_secs(1), worker.wait(&f.signal)).await?;
        f.step(&mut worker).await?;
        assert_eq!(worker.failure.as_ref().unwrap().retry_at, at);
        assert!(!f.signal.recording.load(Acquire));
    }
    let mut next = DIVERGED.to_vec();
    *next.last_mut().unwrap() ^= 1;
    let temp = f.page().with_extension("tmp");
    fs::write(&temp, &next)?;
    fs::rename(&temp, f.page())?;
    assert!(f.step(&mut worker).await.is_err());
    assert_eq!(fs::read(f.page())?, next);
    let (copy, next_id) = f.retained()?;
    assert_ne!(next_id, id);
    assert!(copy.matches_entry(&next_id, &raw, &next));
    assert!(copy.matches_entry(&id, &raw, DIVERGED));
    assert!(f
        .book
        .journal
        .lock()
        .unwrap()
        .delivery(&f.writer, true)?
        .is_some());
    // Repairing the exact file is sufficient. Do not require a relay round trip.
    fs::write(f.page(), &f.projection)?;
    f.step(&mut worker).await?;
    assert!(worker.failure.is_none());
    assert!(f.signal.recording.load(Acquire));
    assert!(f
        .book
        .journal
        .lock()
        .unwrap()
        .delivery(&f.writer, true)?
        .is_none());
    assert!(fs::read(f.page())? == f.projection);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn equivalent_ink_requires_exact_bytes_for_delivery_and_resume() -> io::Result<()> {
    use weft_revisions::{codec, ink};

    let mut f = Fixture::new()?;
    let key = format!("{PAGE}/ink");
    // A native writer can reorder the last two line frames without
    // changing their IDs, samples, CRDT order, file size or logical hash.
    let mut rest = f.projection.strip_prefix(codec::HEADER).unwrap();
    let mut lines = Vec::new();
    while !rest.is_empty() {
        let start = f.projection.len() - rest.len();
        if codec::read_frame(&mut rest).unwrap().header[3] == 5 {
            lines.push(start..f.projection.len() - rest.len());
        }
    }
    let last = lines.pop().unwrap();
    let prior = lines.pop().unwrap();
    assert_eq!(prior.end, last.start);
    let mut reordered = f.projection.clone();
    reordered[prior.start..last.end].rotate_left(prior.len());
    assert_ne!(
        crate::store::sha256_hex(&reordered),
        crate::store::sha256_hex(&f.projection)
    );
    assert_eq!(
        ink::native_hash(&reordered).unwrap(),
        ink::native_hash(&f.projection).unwrap()
    );

    let parent = fs::read(f.page())?;
    let pending = {
        let mut log = f.book.journal.lock().unwrap();
        let pending = log.delivery(&f.writer, false)?.unwrap();
        assert!(log.verify_entry(&pending.parent, &key, &parent)?);
        assert!(log.verify_entry(&pending.source, &key, &f.projection)?);
        assert!(!log.verify_entry(&pending.source, &key, &reordered)?);
        log.stage_delivery(&pending)?;
        pending
    };
    fs::write(f.page(), &reordered)?;
    let mut worker = Worker::default();
    assert_eq!(
        f.step(&mut worker).await.unwrap_err().kind(),
        io::ErrorKind::InvalidData
    );
    assert!(fs::read(f.page())? == reordered);
    let (copy, id) = f.retained()?;
    assert!(copy.verify_entry(&id, &archive_key(&key), &reordered)?);
    let receipt = |f: &Fixture| f.book.journal.lock().unwrap().delivery(&f.writer, true);
    assert!(receipt(&f)?.as_ref() == Some(&pending));

    // Even with the exact target installed, a retained equivalent file
    // cannot stand in for the editor's authenticated index predecessor.
    let temp = f.page().with_extension("tmp");
    fs::write(&temp, &f.projection)?;
    fs::rename(&temp, f.page())?;
    let tree = f.state.store.xochitl_dir.join(".tree");
    let index = |page: &[u8]| {
        use sha2::{Digest, Sha256};
        [
            format!("{DOC}/{PAGE}.rm\0\0 ").as_bytes(),
            &Sha256::digest(page),
        ]
        .concat()
    };
    fs::write(&tree, index(&reordered))?;
    assert_eq!(
        f.step(&mut worker).await.unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
    assert_eq!(fs::read(&tree)?, index(&reordered));
    assert!(fs::read(f.page())? == f.projection);
    assert!(receipt(&f)?.as_ref() == Some(&pending));

    fs::write(&tree, index(&parent))?;
    worker.failure.as_mut().unwrap().retry_at = Instant::now();
    f.step(&mut worker).await?;
    assert_eq!(fs::read(&tree)?, index(&f.projection));
    {
        let mut log = f.book.journal.lock().unwrap();
        assert!(log.delivery(&f.writer, true)?.is_none());
        assert!(log.verify_entry(&pending.source, &key, &fs::read(f.page())?)?);
        let blank = ink::empty_page(PAGE).unwrap();
        let (erased, _) = ink::native_restore(&f.projection, &blank, [7; 16], 0).unwrap();
        log.capture(&f.book.library, [Ok((key.clone(), erased))], || Ok(()))?;
        let current = log.inventory();
        log.confirm(&current)?;
        assert!(log.delivery(&f.writer, false)?.unwrap().keys.contains(&key));
    }
    // A save between the last scan and a new install must also invalidate
    // the expected predecessor, before the first replacement is staged.
    fs::write(f.page(), &reordered)?;
    let local = Local {
        state: &f.state,
        writer: Some(&f.writer),
        stock: None,
        wake: &f.signal.wake,
        deliver: true,
    };
    assert!(f.book.deliver(local, None).await.is_err());
    assert!(fs::read(f.page())? == reordered);
    assert!(receipt(&f)?.is_none());
    fs::write(f.page(), &f.projection)?;
    assert!(f.book.deliver(local, None).await?);
    let log = f.book.journal.lock().unwrap();
    assert!(log.verify_entry("", &key, &fs::read(f.page())?)?);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cancelled_pen_install_journals_the_newer_view_without_writing() -> io::Result<()> {
    use weft_revisions::codec::{encode_page, Fields, HEADER};

    let mut f = Fixture::new()?;
    let key = format!("{PAGE}/ink");
    let root = &f.state.store.xochitl_dir;
    let content = root.join(format!("{DOC}.content"));
    let metadata = root.join(format!("{DOC}.metadata"));
    let mut view: serde_json::Value = serde_json::from_slice(&fs::read(&content)?)?;
    let mut listing: serde_json::Value = serde_json::from_slice(&fs::read(&metadata)?)?;
    listing["lastOpened"] = "200".into();
    view["sizeInBytes"] = "200".into();
    let newer = serde_json::to_vec(&view)?;
    let opened = serde_json::to_vec(&listing)?;
    // One new pen on the editor's original blank page.
    let mut local = fs::read(f.page())?;
    let mut encoded = Fields::default();
    let pen = Fields {
        numbers: vec![
            5., 0., 2., 0., 0., // pen frame
            0., 11., 1., 55., 0., 0., 0., 0., 0., 1., // layer, ID and insertion links
            2., 0., 1., 0., 1., // pen and one sample
            12., 7., 0., 1., 1., 10., 1., 55., 0., 0., 0., // timestamp, no move
        ],
        bytes: vec![],
    };
    encode_page(&pen, &mut encoded).unwrap();
    local.extend_from_slice(&encoded.bytes[HEADER.len()..]);
    let (pending, count) = {
        let mut log = f.book.journal.lock().unwrap();
        let pending = log.delivery(&f.writer, false)?.unwrap();
        log.stage_delivery(&pending)?;
        assert!(!log.continued_ink(&pending, &key, &local)?);
        let n = log.ids().len();
        (pending, n)
    };
    fs::write(f.page(), &local)?;
    fs::write(&metadata, &opened)?;
    view["pages"] = serde_json::json!([PAGE, DOC]);
    fs::write(&content, serde_json::to_vec(&view)?)?;
    let mut worker = Worker::default();
    assert!(f.step(&mut worker).await.is_err());
    assert!(
        f.book
            .journal
            .lock()
            .unwrap()
            .delivery(&f.writer, true)?
            .as_ref()
            == Some(&pending)
    );
    assert!(fs::read(f.page())? == local);
    fs::write(&content, &newer)?;
    for _ in 0..2 {
        f.step(&mut worker).await?;
        let log = f.book.journal.lock().unwrap();
        assert!(log.delivery(&f.writer, true)?.is_none());
        assert_eq!(log.ids().len(), count + 1);
        let pin = log.head(&f.writer).unwrap();
        for (key, path, bytes) in [
            (key.as_str(), f.page(), &local),
            ("content", content.clone(), &newer),
            ("metadata", metadata.clone(), &opened),
        ] {
            assert!(fs::read(path)? == *bytes);
            assert!(log.verify_entry(&pin, key, bytes)?);
        }
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn changing_ink_during_capture_retries_without_another_file_event() -> io::Result<()> {
    let mut f = Fixture::new()?;
    let copy = Local {
        state: &f.state,
        writer: Some(&f.writer),
        stock: None,
        wake: &f.signal.wake,
        deliver: true,
    };
    let before = f.book.journal.lock().unwrap().head(&f.writer);
    f.book.stamps = inventory(&f.state.store, DOC)?;
    // The metadata changed, but the page was clean at scan time.
    let renamed = br#"{"type":"DocumentType","parent":"","visibleName":"Renamed"}"#;
    fs::write(
        f.state.store.xochitl_dir.join(format!("{DOC}.metadata")),
        renamed,
    )?;
    let input = Inputs::read(&f.book, copy, false);
    // Only the final inventory check sees this save.
    fs::write(f.page(), DIVERGED)?;
    // A standalone tablet has no relay writer, but runs the same editor.
    let standalone = Local {
        writer: None,
        ..copy
    };
    let error = f
        .book
        .update_observed(standalone, input.files.as_ref())
        .await
        .unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
    let error = f
        .book
        .update_observed(copy, input.files.as_ref())
        .await
        .unwrap_err();
    {
        let log = f.book.journal.lock().unwrap();
        assert_eq!(log.head(&f.writer), before);
        assert!(log.delivery(&f.writer, true)?.is_none());
    }
    assert!(fs::read(f.page())? == DIVERGED);
    assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
    let mut worker = Worker {
        failure: Some(Failure::new(None, input, error.kind(), None)),
        ..Worker::default()
    };
    // No file notification or repair sweep. The short retry alone must wake us.
    tokio::time::timeout(Duration::from_secs(2), worker.wait(&f.signal))
        .await
        .expect("concurrent save waited for a repair sweep");
    f.step(&mut worker).await?;
    assert!(worker.failure.is_none());
    assert!(f.signal.recording.load(Acquire));
    let log = f.book.journal.lock().unwrap();
    let head = log.head(&f.writer).unwrap();
    assert!(log.matches_entry(&head, &format!("{PAGE}/ink"), DIVERGED));
    assert!(log.matches_entry(&head, "metadata", renamed));
    assert!(fs::read(f.page())? == DIVERGED);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_writes_defer_installation_but_not_local_capture() -> io::Result<()> {
    let mut f = Fixture::new()?;
    let mut worker = Worker::default();
    let current = fs::read(f.page())?;
    f.state.store.native_write(DOC);
    assert_eq!(
        f.step(&mut worker).await.unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
    assert_eq!(fs::read(f.page())?, current);
    assert!(f
        .book
        .journal
        .lock()
        .unwrap()
        .delivery(&f.writer, true)?
        .is_none());
    f.state.store.native_write(DOC);
    fs::write(f.page(), DIVERGED)?;
    f.step(&mut worker).await?;
    let (installed, ids) = {
        let log = f.book.journal.lock().unwrap();
        let installed = log.head(&f.writer).unwrap();
        assert!(log.matches_entry(&installed, &format!("{PAGE}/ink"), DIVERGED));
        (installed, log.ids().cloned().collect::<Vec<_>>())
    };
    assert_eq!(fs::read(f.page())?, DIVERGED);
    // A paired rename can also cause a later settled inventory pass.
    // It must not record the native edit a second time.
    f.step(&mut worker).await?;
    let log = f.book.journal.lock().unwrap();
    assert_eq!(log.head(&f.writer).as_ref(), Some(&installed));
    assert!(log.ids().eq(ids.iter()));
    assert_eq!(fs::read(f.page())?, DIVERGED);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pending_install_wakes_when_the_writer_goes_quiet() -> io::Result<()> {
    let mut f = Fixture::new()?;
    let mut worker = Worker::default();
    f.state.store.native_write(DOC);
    assert_eq!(
        f.step(&mut worker).await.unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
    tokio::time::timeout(Duration::from_secs(2), worker.wait(&f.signal)).await?;
    f.step(&mut worker).await?;
    assert!(fs::read(f.page())? == f.projection);
    assert!(worker.failure.is_none());
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reused_page_name_keeps_old_pen_saves_out_of_the_replacement() -> io::Result<()> {
    let mut f = Fixture::new()?;
    let mut worker = Worker::default();
    let name = format!("{PAGE}/ink");
    let replacement = weft_revisions::ink::empty_page(DOC).unwrap();
    {
        let mut log = f.book.journal.lock().unwrap();
        let mut remove = weft_revisions::log::Batch::default();
        remove
            .put(name.clone(), Some(f.projection.clone()), None)
            .unwrap();
        log.publish("edit", remove)?;
        let mut add = weft_revisions::log::Batch::default();
        add.put(name.clone(), None, Some(replacement.clone()))
            .unwrap();
        log.publish("edit", add)?;
        let acknowledged = log.inventory();
        log.confirm(&acknowledged)?;
        assert!(log.stale_keys(&f.writer).contains(&name));
    }
    let mut first = String::new();
    for bytes in [DIVERGED, INSTALLED] {
        fs::write(f.page(), bytes)?;
        f.step(&mut worker).await?;
        assert!(f.signal.held.load(Acquire));
        assert!(fs::read(f.page())? == bytes);
        let (private, latest) = f.retained()?;
        let raw = archive_key(&name);
        assert!(private.matches_entry(&latest, &raw, bytes));
        if first.is_empty() {
            first = latest;
        } else {
            assert_ne!(first, latest);
            assert!(private.matches_entry(&first, &raw, DIVERGED));
        }
        let log = f.book.journal.lock().unwrap();
        assert_eq!(log.ids().len(), 4);
        assert!(log.matches_entry(&log.head(&f.writer).unwrap(), &name, bytes));
        assert!(log.matches_entry("", &name, &replacement));
        assert!(log.pending_keys().contains(&name));
    }
    fs::write(f.page(), replacement)?;
    f.step(&mut worker).await?;
    assert!(!f.signal.held.load(Acquire));
    assert_eq!(f.book.journal.lock().unwrap().ids().len(), 4);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_progress_and_new_resources_each_release_a_failed_replay() -> io::Result<()> {
    let mut f = Fixture::new()?;
    let mut worker = Worker::default();
    f.interrupted()?;
    assert!(f.step(&mut worker).await.is_err());
    let prior = worker.failure.as_ref().unwrap().input.progress;
    {
        let mut log = f.book.journal.lock().unwrap();
        log.capture(
            &f.book.library,
            [Ok(("pagedata".into(), b"Blank\n".to_vec()))],
            || Ok(()),
        )?;
    }
    assert!(f.step(&mut worker).await.is_err());
    assert_ne!(worker.failure.as_ref().unwrap().input.progress, prior);
    // The failed physical inputs are unchanged. No extra capture is due.
    f.step(&mut worker).await?;
    let root = &f.state.store.xochitl_dir;
    let relative = format!("{DOC}/{PAGE}/assets/new.item");
    let path = root.join(&relative);
    fs::create_dir_all(path.parent().unwrap())?;
    for bytes in [b"one", b"two"] {
        fs::write(&path, bytes)?;
        assert!(f.step(&mut worker).await.is_err());
        let (private, latest) = f.retained()?;
        let key = opaque::key(&relative);
        assert_eq!(
            opaque::validate(&key, DOC, &private.read(&latest, &key)?.unwrap())?,
            bytes
        );
        f.step(&mut worker).await?;
    }
    assert!(fs::read(f.page())? == DIVERGED);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn confirming_an_exact_local_echo_also_installs_an_independent_peer_edit() -> io::Result<()> {
    let mut f = Fixture::new()?;
    let mut worker = Worker::default();
    let path = f.state.store.xochitl_dir.join(format!("{DOC}.pagedata"));
    fs::write(&path, b"Blank\n")?;
    let before = FileStamp::from_metadata(&path.symlink_metadata()?).unwrap();
    f.step(&mut worker).await?;
    {
        let mut log = f.book.journal.lock().unwrap();
        let current = log.inventory();
        log.confirm(&current)?;
    }
    f.step(&mut worker).await?;
    assert!(fs::read(f.page())? == f.projection);
    assert!(FileStamp::from_metadata(&path.symlink_metadata()?).unwrap() == before);
    assert!(!f.book.journal.lock().unwrap().needs_install(&f.writer));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_receipt_cannot_release_the_capture_wake_or_hide_another_status_event() -> io::Result<()>
{
    let mut f = Fixture::new()?;
    let mut worker = Worker::default();
    let root = relay::Signal::new(&f.book.journal.lock().unwrap());
    f.step(&mut worker).await?;
    f.signal.pause(true);
    fs::write(f.page(), DIVERGED)?;
    f.step(&mut worker).await?;
    {
        let mut log = f.book.journal.lock().unwrap();
        f.signal.wait_for_capture(Some(&log));
        let before = log.progress();
        let count = log.ids().len();
        let inventory = log.inventory();
        log.confirm(&inventory)?;
        assert!(log.progress() > before);
        assert_eq!(log.ids().len(), count);
        assert!(!f.signal.registration_changed(&log, &f.book.library));
    }
    for _ in 0..8 {
        f.poll(&mut worker, Some(&root)).await?;
        assert!(!notified(&root));
    }
    // Another writer may have posted a wake already. Never drain it.
    root.received.notify_one();
    f.poll(&mut worker, Some(&root)).await?;
    assert!(notified(&root));
    fs::write(
        f.state.store.xochitl_dir.join(format!("{DOC}.pagedata")),
        b"Blank\n",
    )?;
    f.poll(&mut worker, Some(&root)).await?;
    assert!(notified(&root));
    let count = f.book.journal.lock().unwrap().ids().len();
    fs::write(
        f.state.store.xochitl_dir.join(format!("{DOC}.pagedata")),
        b"Another\n",
    )?;
    f.poll(&mut worker, Some(&root)).await?;
    assert!(f.book.journal.lock().unwrap().ids().len() > count);
    assert!(!notified(&root));
    Ok(())
}

mod installation;
