//! Exit the actual worker at a durable install boundary. Only the parent
//! owns the temporary directory and private daemon, so both outlive the child.
use super::*;
use crate::dbus::{
    tests::{assert_document_finished, on_private_bus, private_bus},
    Bus,
};
use futures_util::StreamExt;
use std::env;
use tokio::{process::Command, time::timeout};

const STOP: &str = "WEFT_TEST_INSTALL_EXIT";
const ADDRESS: &str = "WEFT_TEST_INSTALL_BUS";
const TITLE: &[u8] = br#"{"type":"DocumentType","parent":"","visibleName":"Field notes","lastModified":"1700000001000"}"#;

fn open(root: &Path) -> io::Result<Journal> {
    Journal::open(&root.join("history"), vault())
}

// Rebuild the journal, store, signal and worker on every launch.
async fn advance(root: &Path, dbus: Option<Bus>) -> io::Result<()> {
    advance_with(root, dbus, &mut Worker::default()).await
}

async fn advance_with(root: &Path, dbus: Option<Bus>, worker: &mut Worker) -> io::Result<()> {
    let log = open(root)?;
    let signal = relay::Signal::new(&log);
    let mut book = Notebook {
        document: DOC.into(),
        library: LIVE.into(),
        kind: Some("notebook".into()),
        journal: Arc::new(Mutex::new(log)),
        relay: None,
        stamps: Files::new(),
        indexed: None,
    };
    let state = AppState {
        store: Store::new(root.join("native")),
        dbus,
        events: tokio::sync::broadcast::channel(1).0,
        firmware: String::new(),
        model: String::new(),
    };
    let local = Local {
        state: &state,
        writer: Some(WRITER),
        stock: None,
        wake: &signal.wake,
        deliver: true,
    };
    worker.advance(&mut book, local, &signal).await?;
    assert!(signal.recording.load(Acquire));
    Ok(())
}

async fn interrupt(root: &Path, point: &str, paths: &[&str]) -> io::Result<()> {
    let mut child = Command::new(env::current_exe()?);
    child
        .current_dir(root)
        .args([
            "--exact",
            "encrypted::worker::tests::installation::crash::restarts_a_multi_file_install",
            "--nocapture",
        ])
        .env(STOP, point)
        .env_remove(ADDRESS)
        .kill_on_drop(true);
    let reload = matches!(point, "reload" | "reload+pen");
    let bus = if reload { private_bus().await } else { None };
    let mut signals = if let Some((_, addr)) = &bus {
        child.env(ADDRESS, addr);
        let conn = zbus::connection::Builder::address(addr.as_str())
            .unwrap()
            .build()
            .await
            .unwrap();
        Some(
            zbus::MessageStream::for_match_rule(
                "type='signal',member='documentFinished'",
                &conn,
                None,
            )
            .await
            .unwrap(),
        )
    } else {
        assert!(!reload);
        None
    };
    let out = timeout(Duration::from_secs(15), child.output()).await??;
    assert_eq!(out.status.code(), Some(86), "{point}: {out:?}");
    if let Some(messages) = &mut signals {
        let message = timeout(Duration::from_secs(3), messages.next())
            .await?
            .unwrap()
            .unwrap();
        assert_document_finished(&message, DOC, paths);
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restarts_a_multi_file_install() -> io::Result<()> {
    if let Ok(point) = env::var(STOP) {
        let at = point.strip_suffix("+pen").unwrap_or(&point).to_owned();
        delivery::INSTALL_EXIT.set(at.clone()).unwrap();
        let bus = match env::var(ADDRESS) {
            Ok(addr) => Some(on_private_bus(&addr).await),
            Err(_) => None,
        };
        let root = env::current_dir()?;
        if point.ends_with("+pen") {
            let dir = root.clone();
            let hook = move |stage: &str| {
                if stage == at {
                    save_pen_before_exit(&dir).unwrap();
                }
            };
            delivery::EDIT_DURING_INSTALL
                .scope(Box::new(hook), advance(&root, bus))
                .await?;
        } else {
            advance(&root, bus).await?;
        }
        panic!("worker passed the requested stop");
    }

    let mut probe = ReloadProbe::start().await;
    for point in [
        "stage",
        "ink",
        "metadata",
        "before-index",
        "after-index",
        "reload",
        "committed",
    ] {
        if point != "reload" || probe.is_some() {
            replay(point, None, 0, 0, &mut probe).await?;
        }
    }
    replay("ink", Some(Stamp::SelfStamped), 0, 1, &mut probe).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_default_stamped_pen_survives_a_partial_install() -> io::Result<()> {
    let mut probe = ReloadProbe::start().await;
    replay("ink", Some(Stamp::NativeDefault), 0, 1, &mut probe).await
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Stamp {
    SelfStamped,
    NativeDefault,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Crash {
    point: &'static str,
    stamp: Stamp,
    start: usize,
    count: usize,
}

impl Crash {
    pub(super) fn generate(seed: u64) -> Self {
        let points = ["ink", "metadata", "before-index", "after-index", "reload"];
        let n = (seed % 350) as usize;
        let i = n % 5;
        Self {
            point: points[i],
            stamp: if (i + n / 5).is_multiple_of(2) {
                Stamp::NativeDefault
            } else {
                Stamp::SelfStamped
            },
            count: 1 + (i + n / 10) % 5,
            start: (i + n / 50) % 7,
        }
    }

    pub(super) async fn run(self, probe: &mut Option<ReloadProbe>) -> io::Result<()> {
        // Without a local test daemon still interrupt after indexing.
        // CI requires the private bus and exercises the actual reload.
        let point = if self.point == "reload" && probe.is_none() {
            "after-index"
        } else {
            self.point
        };
        replay(point, Some(self.stamp), self.start, self.count, probe).await
    }
}

#[test]
fn seeded_exits_cover_all_positions_strokes_and_stamps() {
    let cases = (0..350).map(Crash::generate).collect::<BTreeSet<_>>();
    assert_eq!(cases.len(), 350);
    for c in cases {
        assert!(c.start < 7 && (1..=5).contains(&c.count));
    }
}

#[derive(PartialEq)]
struct Drawing<'a> {
    layers: Vec<codec::Block<'a>>,
    pens: Vec<(&'a [u8], bool)>,
}

// This recording has one visible layer and a single chain of ordinary
// pens and erased spans. Follow every link, including the end of each
// span. Compare the actual tool, colour, width and samples independently
// of the page's author table and the journal's normalized hash.
fn drawing(mut page: &[u8]) -> Drawing<'_> {
    fn id(input: &mut &[u8], tag: u8) -> (u16, u64) {
        *input = input.strip_prefix(&[tag]).unwrap();
        codec::read_id(input).unwrap()
    }
    page = page.strip_prefix(codec::HEADER).unwrap();
    let mut left = (0, 0);
    let mut layers = Vec::new();
    let mut visible = Vec::new();
    while !page.is_empty() {
        let frame = codec::read_frame(&mut page).unwrap();
        // Keep the recorded tree, visibility and layer membership intact.
        if matches!(frame.header[3], 1 | 2 | 4) {
            layers.push(frame);
        }
        if !matches!(frame.header[3], 5 | 8) {
            continue;
        }
        let mut input = frame.payload;
        assert_eq!(id(&mut input, 0x1f), (0, 11));
        let (slot, clock) = id(&mut input, 0x2f);
        assert!(slot != 0 && clock > left.1);
        assert_eq!(id(&mut input, 0x3f), left);
        assert_eq!(id(&mut input, 0x4f), (0, 0));
        input = input.strip_prefix(&[0x54]).unwrap();
        let deleted = u32::from_le_bytes(input[..4].try_into().unwrap());
        left = (slot, clock + u64::from(deleted.max(1)) - 1);
        if deleted > 0 {
            assert_eq!(input.len(), 4);
            continue;
        }
        assert_eq!(frame.header[3], 5);
        let value = input[4..].strip_prefix(&[0x6c]).unwrap();
        assert_eq!(
            u32::from_le_bytes(value[..4].try_into().unwrap()) as usize,
            value.len() - 4
        );
        let pen = &value[4..];
        // The point buffer follows the fixed pen properties in this recording.
        assert_eq!(pen[25], 0x5c);
        let size = u32::from_le_bytes(pen[26..30].try_into().unwrap()) as usize;
        let (drawing, mut rest) = pen.split_at(30 + size);
        let stamp = id(&mut rest, 0x6f);
        assert!(rest.is_empty() && (stamp == left || stamp == (0, 1)));
        visible.push((drawing, stamp == left));
    }
    Drawing {
        layers,
        pens: visible,
    }
}

async fn replay(
    point: &str,
    stamp: Option<Stamp>,
    start: usize,
    count: usize,
    probe: &mut Option<ReloadProbe>,
) -> io::Result<()> {
    let pen = stamp.is_some();
    let paths = [format!("{DOC}/{PAGE}.rm"), format!("{DOC}.metadata")];
    let changed = [paths[0].as_str(), paths[1].as_str()];
    let key = format!("{PAGE}/ink");
    let cuts = &recordings()[start..];
    let recorded = cuts[1 + count];
    let mut visible = drawing(recorded);
    assert_eq!(visible.pens.len(), drawing(cuts[1]).pens.len() + count);
    if matches!(stamp, Some(Stamp::SelfStamped)) {
        for (_, stamped) in visible.pens.iter_mut().rev().take(count) {
            *stamped = true;
        }
    }
    let check_pens = |bytes: &[u8]| {
        assert!(
            drawing(bytes) == visible,
            "the installed strokes or their order differ from the recording"
        );
    };
    let base = ink::native_apply(None, &[ink::native_changes(None, cuts[0]).unwrap()]).unwrap();
    let f = Fixture::with_install("notebook", base.page(), cuts[1], Some(TITLE))?;
    let native = f.state.store.xochitl_dir.clone();
    let page = f.page();
    let meta = native.join(&paths[1]);
    let index = native.join(".tree");
    let content = native.join(format!("{DOC}.content"));
    let unchanged = fs::read(&content)?;
    let prior = fs::read(&page)?;
    let before = fs::read(&meta)?;
    fs::write(&index, tree(&prior))?;
    let Fixture {
        _temp: temp,
        book,
        projection,
        ..
    } = f;
    let (pending, saves, title) = {
        let log = book.journal.lock().unwrap();
        let d = log.delivery(WRITER, false)?.unwrap();
        assert_eq!(d.keys, [key.clone(), "metadata".into()]);
        let title = log.read(&d.source, "metadata")?.unwrap();
        assert_ne!(title, before);
        let saves = log.ids().cloned().collect::<Vec<_>>();
        (d, saves, title)
    };
    drop(book);
    let root = temp.path().canonicalize()?;
    interrupt(&root, if point == "ink" { &key } else { point }, &changed).await?;
    let indexed = matches!(point, "after-index" | "reload" | "committed");
    let committed = point == "committed";
    let ink = if point == "stage" {
        &prior
    } else {
        &projection
    };
    let label = if point == "stage" || point == "ink" {
        &before
    } else {
        &title
    };
    assert!(&fs::read(&page)? == ink);
    assert_eq!(&fs::read(&meta)?, label);
    assert_eq!(
        fs::read(&index)?,
        tree(if indexed { &projection } else { &prior })
    );
    assert_eq!(fs::read(&content)?, unchanged);
    let expected = {
        let log = open(&root)?;
        assert!(log.ids().eq(&saves));
        // No displaced source exists. Once committed, there is no intent to replay.
        assert!(log.delivery(WRITER, true)?.as_ref() == (!committed).then_some(&pending));
        assert_eq!(
            log.head(WRITER).as_ref(),
            Some(if committed {
                &pending.source
            } else {
                &pending.parent
            })
        );
        if let Some(stamp) = stamp {
            // Replay the next tablet strokes in the installed slot table.
            // Restoring the same marks gives the self-stamped control.
            let initial = ink::native_changes(None, &projection).unwrap();
            let delta = ink::native_changes(Some(&projection), recorded).unwrap();
            let desired = ink::native_apply(None, &[initial, delta]).unwrap();
            let mut tail = desired.page().strip_prefix(&projection[..]).unwrap();
            for _ in 0..count {
                assert_eq!(codec::read_frame(&mut tail).unwrap().header[3], 5);
            }
            assert!(tail.is_empty());
            let late = match stamp {
                Stamp::SelfStamped => {
                    let (late, ids) =
                        ink::native_restore(&projection, desired.page(), [3; 16], 0).unwrap();
                    assert_eq!(ids.len(), count);
                    late
                }
                Stamp::NativeDefault => desired.page().to_vec(),
            };
            fs::write(&page, &late)?;
            late
        } else {
            projection
        }
    };

    check_pens(&expected);
    advance(&root, probe.as_ref().map(ReloadProbe::bus)).await?;
    if let Some(wire) = probe.as_mut() {
        if committed {
            wire.silent().await
        } else {
            wire.expect(DOC, &changed[usize::from(pen)..]).await;
        }
    }
    assert!(fs::read(&page)? == expected);
    assert_eq!(fs::read(&index)?, tree(&expected));
    assert_eq!(fs::read(&meta)?, title);
    let final_page = {
        let mut log = open(&root)?;
        assert_eq!(log.ids().len(), saves.len() + usize::from(pen));
        assert!(log.delivery(WRITER, true)?.is_none());
        assert_eq!(log.fully_confirmed(), !pen);
        let joined = log.read("", &key)?.unwrap();
        check_pens(&joined);
        check_pens(&log.read(log.ids().last().unwrap(), &key)?.unwrap());
        assert_eq!(
            ink::native_hash(&joined).unwrap(),
            ink::native_hash(&expected).unwrap()
        );
        assert_eq!(log.read("", "metadata")?.unwrap(), title);
        log.confirm(&log.inventory())?;
        joined
    };
    advance(&root, probe.as_ref().map(ReloadProbe::bus)).await?;
    if let Some(wire) = probe.as_mut() {
        if final_page != expected {
            wire.expect(DOC, &changed[..1]).await;
        } else {
            wire.silent().await
        }
    }
    advance(&root, probe.as_ref().map(ReloadProbe::bus)).await?;
    if let Some(wire) = probe.as_mut() {
        wire.silent().await
    }
    let log = open(&root)?;
    assert!(!log.needs_install(WRITER));
    assert!(log.ids().take(saves.len()).eq(&saves));
    assert!(log.pending_keys().is_empty());
    assert_eq!(log.ids().len(), saves.len() + usize::from(pen));
    let installed = fs::read(&page)?;
    check_pens(&installed);
    assert!(installed == final_page);
    assert_eq!(fs::read(&index)?, tree(&final_page));
    assert_eq!(fs::read(&meta)?, title);
    assert_eq!(fs::read(&content)?, unchanged);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pen_during_reload_survives_an_unconfirmed_receipt() -> io::Result<()> {
    let Some(mut probe) = ReloadProbe::start().await else {
        return Ok(());
    };
    let cuts = recordings();
    let base = ink::native_apply(None, &[ink::native_changes(None, cuts[0]).unwrap()]).unwrap();
    let mut f = Fixture::with_install("notebook", base.page(), cuts[1], None)?;
    f.state.dbus = Some(probe.bus());
    let store = f.state.store.clone();
    let path = f.page();
    let tree_path = store.xochitl_dir.join(".tree");
    fs::write(&tree_path, tree(base.page()))?;
    // Replay the next real pen in the installed slot table.
    let initial = ink::native_changes(None, &f.projection).unwrap();
    let delta = ink::native_changes(Some(&f.projection), cuts[2]).unwrap();
    let pen = ink::native_apply(None, &[initial, delta]).unwrap();
    let lock = store.xochitl_dir.join(format!("{DOC}.lock"));
    let (delivery, count) = {
        let log = f.book.journal.lock().unwrap();
        let count = log.ids().len();
        (log.delivery(WRITER, false)?.unwrap(), count)
    };
    {
        let journal = f.book.journal.clone();
        let locked = Arc::new(tokio::sync::Notify::new());
        let ready = locked.clone();
        let held = lock.clone();
        let hook = move |at: &str| {
            if at == "reload" {
                fs::write(&held, []).unwrap();
                ready.notify_one();
            }
        };
        let mut worker = Worker::default();
        let install = delivery::EDIT_DURING_INSTALL.scope(Box::new(hook), f.step(&mut worker));
        tokio::pin!(install);
        // Stop polling A at its first wait after the signal. No timed race.
        tokio::select! {
            biased;
            result = &mut install => panic!("receipt ran through a live writer: {result:?}"),
            _ = locked.notified() => ()
        }
        probe.expect(DOC, &[&format!("{DOC}/{PAGE}.rm")]).await;
        assert!(journal.try_lock().unwrap().delivery(WRITER, true)?.as_ref() == Some(&delivery));
        assert!(store.page_lock(DOC, PAGE).await.try_lock().is_ok());

        // B also needs the shared tree lock to certify a page.
        let other = "00000000-1111-2222-3333-444444444446";
        fs::create_dir(store.xochitl_dir.join(other))?;
        fs::write(store.page_path(other, PAGE), cuts[0])?;
        timeout(
            Duration::from_secs(2),
            store.certify_page_for_refresh(
                other,
                PAGE,
                &[],
                &weft_revisions::log::FileTarget::from_digest(crate::store::sha256_hex(cuts[0])),
                |_, _| unreachable!(),
                || Ok(()),
            ),
        )
        .await??;
        fs::write(&path, pen.page())?;
        fs::remove_file(lock)?;
        install.await.unwrap_err();
        probe.silent().await;
    }
    let Fixture {
        _temp: keep,
        book,
        projection,
        ..
    } = f;
    drop(book);
    let root = keep.path().canonicalize()?;
    {
        let log = open(&root)?;
        assert!(log.delivery(WRITER, true)?.as_ref() == Some(&delivery));
        assert_eq!(log.head(WRITER).as_ref(), Some(&delivery.parent));
        assert_eq!(log.ids().len(), count);
        assert!(fs::read(&path)? == pen.page());
        assert_eq!(fs::read(&tree_path)?, tree(&projection));
    }
    // Reopen all state from disk. No reload over the editor's new stroke.
    advance(&root, Some(probe.bus())).await?;
    probe.silent().await;
    let log = open(&root)?;
    assert!(log.delivery(WRITER, true)?.is_none());
    assert_eq!(log.ids().len(), count + 1);
    assert!(drawing(&log.read("", &format!("{PAGE}/ink"))?.unwrap()) == drawing(cuts[2]));
    assert!(fs::read(&path)? == pen.page());
    assert_eq!(fs::read(&tree_path)?, tree(pen.page()));
    Ok(())
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn editor_can_take_the_native_lock_before_reload_confirmation() -> io::Result<()> {
    let Some(mut probe) = ReloadProbe::start().await else {
        return Ok(());
    };
    let locks = tempfile::tempdir()?;
    let attempted = Arc::new(tokio::sync::Notify::new());
    crate::store::TEST_EDITOR_LOCKS
        .scope((locks.path().to_owned(), attempted.clone()), async {
            let mut f = Fixture::new()?;
            f.state.dbus = Some(probe.bus());
            f.state.store = f.state.store.with_editor_page_locks();
            let store = f.state.store.clone();
            let journal = f.book.journal.clone();
            let signal = Arc::new(tokio::sync::Notify::new());
            let emitted = signal.clone();
            let hook = move |at: &str| {
                if at == "reload" {
                    emitted.notify_one();
                }
            };
            let mut worker = Worker::default();
            let install = delivery::EDIT_DURING_INSTALL.scope(Box::new(hook), f.step(&mut worker));
            tokio::pin!(install);
            // No editor lock or writer marker yet. Without a handoff the old
            // worker reclaims both locks and finishes the receipt in this poll.
            tokio::select! {
                biased;
                result = &mut install => panic!("receipt ran ahead of editor: {result:?}"),
                _ = signal.notified() => ()
            }
            let editor = store.lock_editor_page(DOC)?.unwrap();
            assert!(locks.path().join(format!("{DOC}.lock")).is_file());
            assert!(locks.path().join("library-enumeration.lock").is_file());
            probe.expect(DOC, &[&format!("{DOC}/{PAGE}.rm")]).await;
            // Observe a genuine lock attempt after the editor took both locks.
            // Only the first poll back into WouldBlock can give control back.
            let retry = attempted.notified();
            tokio::pin!(retry);
            retry.as_mut().enable();
            tokio::select! {
                biased;
                result = &mut install => panic!("receipt ran through the editor lock: {result:?}"),
                observed = timeout(Duration::from_secs(2), retry) => observed?
            }
            editor.verify()?;
            assert!(journal
                .try_lock()
                .unwrap()
                .delivery(WRITER, true)?
                .is_some());
            drop(editor);
            install.await?;
            probe.silent().await;
            assert!(journal
                .try_lock()
                .unwrap()
                .delivery(WRITER, true)?
                .is_none());
            assert!(fs::read_dir(locks.path())?.next().is_none());
            Ok(())
        })
        .await
}

#[tokio::test]
async fn a_resident_delivery_still_checks_the_named_file_before_certifying() -> io::Result<()> {
    let cuts = recordings();
    let base = ink::native_apply(None, &[ink::native_changes(None, cuts[0]).unwrap()]).unwrap();
    let f = Fixture::with_install("notebook", base.page(), cuts[1], None)?;
    let prior = [crate::store::sha256_hex(base.page())];
    let index = f.state.store.xochitl_dir.join(".tree");
    fs::write(&index, tree(base.page()))?;
    let target = {
        let log = f.book.journal.lock().unwrap();
        let delivery = log.delivery(WRITER, false)?.unwrap();
        let (file, target) = log
            .delivery_file(&delivery.source, &format!("{PAGE}/ink"), true)?
            .unwrap();
        assert!(file.bytes() == f.projection);
        assert!(std::ptr::eq(
            file.bytes(),
            target.resident().unwrap().bytes()
        ));
        target
    };
    let certify = || {
        f.state.store.certify_page_for_refresh(
            DOC,
            PAGE,
            &prior,
            &target,
            |_, _| unreachable!(),
            || Ok(()),
        )
    };
    let mut wrong = f.projection.clone();
    wrong[f.projection.len() / 2] ^= 1;
    for replacement in [&wrong[..], &f.projection[..f.projection.len() - 1]] {
        fs::write(f.page(), &f.projection)?;
        let other = f.page().with_extension("replacement");
        fs::write(&other, replacement)?;
        fs::rename(other, f.page())?;
        assert_eq!(
            certify().await.unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        assert!(fs::read(f.page())? == replacement);
        assert_eq!(fs::read(&index)?, tree(base.page()));
    }
    // A second name can change the file without a write to the watched
    // notebook path. The receipt rejects it, so the signal must too.
    let other = f.page().with_extension("alias");
    fs::write(f.page(), &f.projection)?;
    fs::hard_link(f.page(), &other)?;
    let stamp = crate::store::FileStamp::from_metadata(&f.page().metadata()?);
    assert!(certify().await.is_err());
    assert!(crate::store::verify_installed_page_path(&f.page(), &stamp).is_err());
    assert_eq!(fs::read(&index)?, tree(base.page()));
    fs::remove_file(other)?;
    certify().await?;
    assert_eq!(fs::read(index)?, tree(&f.projection));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_second_confirmed_tip_during_reload_keeps_its_own_install() -> io::Result<()> {
    let Some(mut probe) = ReloadProbe::start().await else {
        return Ok(());
    };
    let cuts = recordings();
    let base = ink::native_apply(None, &[ink::native_changes(None, cuts[0]).unwrap()]).unwrap();
    let mut f = Fixture::with_install("notebook", base.page(), cuts[1], None)?;
    f.state.dbus = Some(probe.bus());
    let signal = f.signal.clone();
    let journal = f.book.journal.clone();
    let (first, n) = {
        let log = journal.lock().unwrap();
        let count = log.ids().len();
        (log.head(LIVE).unwrap(), count)
    };
    let next = cuts[2];
    let hook = move |point: &str| {
        if point == "reload" {
            let mut log = journal.try_lock().unwrap();
            assert!(log.delivery(WRITER, true).unwrap().is_some());
            log.capture(
                LIVE,
                [Ok((format!("{PAGE}/ink"), next.to_vec()))],
                || Ok(()),
            )
            .unwrap();
            let inventory = log.inventory();
            log.confirm(&inventory).unwrap();
            signal.received.notify_one();
        }
    };
    let mut worker = Worker::default();
    delivery::EDIT_DURING_INSTALL
        .scope(Box::new(hook), f.step(&mut worker))
        .await?;
    let name = format!("{DOC}/{PAGE}.rm");
    probe.expect(DOC, &[&name]).await;
    assert!(fs::read(f.page())? == f.projection);
    {
        let log = f.book.journal.lock().unwrap();
        assert_eq!(log.head(WRITER), Some(first));
        assert!(log.needs_install(WRITER));
    }
    timeout(Duration::from_secs(2), worker.wait(&f.signal)).await?;
    f.step(&mut worker).await?;
    probe.expect(DOC, &[&name]).await;
    f.step(&mut worker).await?;
    probe.silent().await;
    let log = f.book.journal.lock().unwrap();
    assert_eq!(log.ids().len(), n + 1);
    assert_eq!(log.head(WRITER), log.head(LIVE));
    assert!(!log.needs_install(WRITER));
    assert!(drawing(&fs::read(f.page())?) == drawing(next));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_new_tip_cannot_retarget_an_install_on_either_side_of_intent() -> io::Result<()> {
    use std::sync::atomic::{AtomicBool, Ordering};

    let cuts = recordings();
    let base = ink::native_apply(None, &[ink::native_changes(None, cuts[0]).unwrap()]).unwrap();
    for (when, confirmed) in [("check-target", true), ("stage", true), ("stage", false)] {
        let mut f = Fixture::with_install("notebook", base.page(), cuts[1], None)?;
        let root = f._temp.path().canonicalize()?;
        let page = f.page();
        let index = root.join("native/.tree");
        fs::write(&index, tree(base.page()))?;
        let journal = f.book.journal.clone();
        let (first, count) = {
            let log = journal.lock().unwrap();
            let count = log.ids().len();
            (log.delivery(WRITER, false)?.unwrap(), count)
        };
        let staged = when == "stage";
        let expected = staged.then_some(first.clone());
        let reached = Arc::new(AtomicBool::new(false));
        let entered = reached.clone();
        let next = cuts[2];
        let hook = move |event: &str| {
            if event != when || entered.swap(true, Ordering::SeqCst) {
                return;
            }
            let mut log = journal.try_lock().unwrap();
            assert!(log.delivery(WRITER, true).unwrap() == expected);
            log.capture(
                LIVE,
                [Ok((format!("{PAGE}/ink"), next.to_vec()))],
                || Ok(()),
            )
            .unwrap();
            if confirmed {
                let inventory = log.inventory();
                log.confirm(&inventory).unwrap();
            }
            assert!(log.delivery(WRITER, true).unwrap() == expected);
        };
        let result = delivery::EDIT_DURING_INSTALL
            .scope(Box::new(hook), f.step(&mut Worker::default()))
            .await;
        assert!(reached.load(Ordering::SeqCst));
        let (installed, head) = if staged {
            // The pinned transaction must install its own version even when
            // the log's current page has already been replaced.
            result?;
            (f.projection.as_slice(), first.source)
        } else {
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::WouldBlock);
            (base.page(), first.parent)
        };
        drop(f.book);
        assert!(fs::read(&page)? == installed);
        assert_eq!(fs::read(&index)?, tree(installed));
        assert_eq!(fs::read_dir(page.parent().unwrap())?.count(), 1);

        // A fresh worker cannot promote an unconfirmed save just because
        // its predecessor was successfully published.
        if !confirmed {
            advance(&root, None).await?;
            assert!(fs::read(&page)? == installed);
            assert_eq!(fs::read(&index)?, tree(installed));
        }
        let saves = {
            let mut log = open(&root)?;
            assert_eq!(log.ids().len(), count + 1);
            assert_eq!(log.head(WRITER), Some(head));
            assert!(log.delivery(WRITER, true)?.is_none());
            assert_eq!(log.delivery(WRITER, false)?.is_some(), confirmed);
            if !confirmed {
                log.confirm(&log.inventory())?;
            }
            log.ids().cloned().collect::<Vec<_>>()
        };
        advance(&root, None).await?;
        let log = open(&root)?;
        assert!(log.ids().eq(&saves));
        assert_eq!(log.head(WRITER), log.head(LIVE));
        assert!(!log.needs_install(WRITER));
        let actual = fs::read(&page)?;
        assert!(actual == log.read("", &format!("{PAGE}/ink"))?.unwrap());
        assert!(drawing(&actual) == drawing(next));
        assert_eq!(fs::read(&index)?, tree(&actual));
    }
    Ok(())
}

mod index;
mod large;
pub(super) use index::exercise as indexed_restart;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interrupted_private_temp_before_intent_is_ignored_on_reopen() -> io::Result<()> {
    for metadata in [None, Some(TITLE)] {
        private_temp_restart(metadata).await?;
    }
    Ok(())
}

async fn private_temp_restart(metadata: Option<&[u8]>) -> io::Result<()> {
    let f = Fixture::with_install(
        "notebook",
        &ink::empty_page(PAGE).unwrap(),
        INSTALLED,
        metadata,
    )?;
    let root = f._temp.path().canonicalize()?;
    let page = f.page();
    let meta = f.state.store.xochitl_dir.join(format!("{DOC}.metadata"));
    let old_title = fs::read(&meta)?;
    let prior = fs::read(&page)?;
    let index = f.state.store.xochitl_dir.join(".tree");
    fs::write(&index, tree(&prior))?;
    let (delivery, saves) = {
        let log = f.book.journal.lock().unwrap();
        (
            log.delivery(WRITER, false)?.unwrap(),
            log.ids().cloned().collect::<Vec<_>>(),
        )
    };
    let mut keys = vec![format!("{PAGE}/ink")];
    if metadata.is_some() {
        keys.push("metadata".into());
    }
    assert_eq!(delivery.keys, keys);
    let title = f
        .book
        .journal
        .lock()
        .unwrap()
        .read(&delivery.source, "metadata")?
        .unwrap();
    assert_eq!(old_title != title, metadata.is_some());
    let expected = f.projection.clone();
    drop(f.book);
    interrupt(&root, "private-temp", &[&format!("{DOC}/{PAGE}.rm")]).await?;
    assert_eq!(fs::read(&meta)?, old_title);
    assert_eq!(fs::read(&page)?, prior);
    assert_eq!(fs::read(&index)?, tree(&prior));
    let orphans = fs::read_dir(page.parent().unwrap())?
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| path.file_name().unwrap().to_string_lossy()
            .starts_with(crate::store::DURABLE_TEMP_PREFIX))
        .collect::<Vec<_>>();
    assert_eq!(orphans.len(), 1);
    assert_eq!(fs::read(&orphans[0])?, expected);
    {
        let log = open(&root)?;
        assert!(log.ids().eq(&saves));
        assert_eq!(log.head(WRITER).as_ref(), Some(&delivery.parent));
        assert!(log.delivery(WRITER, true)?.is_none());
        assert!(log.delivery(WRITER, false)?.as_ref() == Some(&delivery));
    }
    // Actual notebook worker, no relay/server and no knowledge of the
    // abandoned temp. Its normal capture must ignore the private name.
    advance(&root, None).await?;
    assert_eq!(fs::read(&meta)?, title);
    assert_eq!(fs::read(&page)?, expected);
    assert_eq!(fs::read(&index)?, tree(&expected));
    let log = open(&root)?;
    assert!(log.ids().eq(&saves));
    assert!(log.delivery(WRITER, true)?.is_none());
    assert!(!log.needs_install(WRITER));
    assert_eq!(log.head(WRITER).as_ref(), Some(&delivery.source));
    assert!(log.fully_confirmed());
    Ok(())
}

// drawing() checks every link and the raw pen samples, but deliberately
// ignores author renumbering. Resolve this recording's final three IDs
// independently, including the peer's one-clock erase of the middle pen.
fn assert_recorded_ids(page: &[u8], erased: bool) {
    let mut rest = page.strip_prefix(codec::HEADER).unwrap();
    let mut slots = std::collections::BTreeMap::new();
    let mut tail = Vec::new();
    while !rest.is_empty() {
        let frame = codec::read_frame(&mut rest).unwrap();
        let mut data = frame.payload;
        match frame.header[3] {
            9 => {
                let count = codec::read_var(&mut data).unwrap() as usize;
                assert_eq!(data.len(), count * 24);
                for author in data.chunks_exact(24) {
                    assert_eq!(&author[..6], &[12, 19, 0, 0, 0, 16]);
                    let slot = u16::from_le_bytes(author[22..].try_into().unwrap());
                    assert!(slots.insert(slot, &author[6..22]).is_none());
                }
            }
            5 | 8 => {
                data = data.strip_prefix(&[0x1f, 0, 11, 0x2f]).unwrap();
                let (slot, clock) = codec::read_id(&mut data).unwrap();
                if clock >= 69 {
                    data = data.strip_prefix(&[0x3f]).unwrap();
                    codec::read_id(&mut data).unwrap();
                    data = data.strip_prefix(&[0x4f, 0, 0, 0x54]).unwrap();
                    let deleted = u32::from_le_bytes(data[..4].try_into().unwrap());
                    tail.push((slot, clock, deleted));
                }
            }
            _ => {}
        }
    }
    // UUID f73f497f-57c1-9654-8ee4-6c07d9cb40fb in native byte order.
    let owner = tail[0].0;
    assert_eq!(
        hex::encode(slots[&owner]),
        "7f493ff7c15754968ee46c07d9cb40fb"
    );
    assert_eq!(
        tail,
        [
            (owner, 69, 0),
            (owner, 70, u32::from(erased)),
            (owner, 71, 0)
        ]
    );
}

// Append the next recorded stroke to the installed author table, without
// asking the production merge code to generate the expected result.
fn with_next_pen(installed: &[u8]) -> Vec<u8> {
    let cuts = recordings();
    assert!(drawing(installed) == drawing(cuts[2]));
    let mut frames = installed.strip_prefix(codec::HEADER).unwrap();
    let mut row = None;
    while !frames.is_empty() {
        row = Some(codec::read_frame(&mut frames).unwrap());
    }
    let last = row.unwrap().payload;
    assert_eq!((last[3], last[5]), (0x2f, 70));
    let mut pen = cuts[3].strip_prefix(cuts[2]).unwrap().to_vec();
    assert_eq!(&pen[11..17], &[0x2f, 1, 71, 0x3f, 1, 70]);
    pen[12] = last[4];
    pen[15] = last[4];
    let next = [installed, &pen].concat();
    assert!(drawing(&next) == drawing(cuts[3]));
    assert_recorded_ids(&next, false);
    next
}

// Simulate the successful 3.29 V6 save sequence, including inode replacement.
// Every flush must succeed. Process exit here does not model sudden power loss.
fn save_pen_before_exit(root: &Path) -> io::Result<()> {
    let page = root.join(format!("native/{DOC}/{PAGE}.rm"));
    let pen = with_next_pen(&fs::read(&page)?);
    let temp = page.with_extension("rm.tmp");
    let backup = page.with_extension("rm.backup");
    fs::write(&temp, &pen)?;
    fs::rename(&page, &backup)?;
    finish_stock_save(&page)
}

fn finish_stock_save(page: &Path) -> io::Result<()> {
    fs::rename(page.with_extension("rm.tmp"), page)?;
    fs::File::open(page.parent().unwrap())?.sync_all()?;
    fs::File::open(page)?.sync_all()?;
    fs::remove_file(page.with_extension("rm.backup"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn signed_shape_then_saved_pen_reopens_offline_exactly_once() -> io::Result<()> {
    replay_owned_shape(false).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn saved_pen_after_failed_directory_sync_keeps_the_prior_index() -> io::Result<()> {
    replay_owned_shape(true).await
}

async fn replay_owned_shape(fail_sync: bool) -> io::Result<()> {
    use weft_revisions::log::{Batch, WriteContext};

    let cuts = recordings();
    let base = ink::native_apply(None, &[ink::native_changes(None, cuts[0]).unwrap()]).unwrap();
    let mut f = Fixture::with_install("notebook", base.page(), cuts[1], None)?;
    let root = f._temp.path().canonicalize()?;
    let path = f.page();
    let index = f.state.store.xochitl_dir.join(".tree");
    fs::write(&index, tree(base.page()))?;
    f.step(&mut Worker::default()).await?;
    assert!(fs::read(&path)? == f.projection);

    // Sign an edit as a distinct browser writer. Slot 1 of the recording
    // owns the new stroke at clock 70. This binding cannot be recovered
    // from an .rm file alone even if all of the visible ink survives.
    let key = format!("{PAGE}/ink");
    let shapes = format!("{PAGE}/overlay");
    let binding = br#"{"shapes":[{"shapeId":"shape:remote","kind":"draw-native",
        "props":{},"state":"live","x":0,"y":0,"rotation":0,"renderRevision":"r",
        "version":{"ts":1,"actor":"browser"},"rendered":[{"partKey":"whole",
        "contentHash":"r","items":[{"authorUuid":"f73f497f-57c1-9654-8ee4-6c07d9cb40fb","clock":70}]}]}]}"#;
    let (pending, saves, installed, owned) = {
        let mut log = f.book.journal.lock().unwrap();
        let mut batch = Batch::default();
        batch
            .put(
                key.clone(),
                Some(f.projection.clone()),
                Some(cuts[2].to_vec()),
            )
            .unwrap();
        batch
            .put(shapes.clone(), None, Some(binding.to_vec()))
            .unwrap();
        let ctx = WriteContext::new(&[9; 32], 1, (0, 0), 10, log.inventory().generation);
        let edit = log.log().prepare(ctx, "edit", batch).unwrap();
        log.receive(&edit.save, &edit.objects)?;
        let inventory = log.inventory();
        log.confirm(&inventory)?;
        let delivery = log.delivery(WRITER, false)?.unwrap();
        let installed = log.read(&delivery.source, &key)?.unwrap();
        let owned = log.read(&delivery.source, &shapes)?.unwrap();
        let visible: serde_json::Value = serde_json::from_slice(&owned)?;
        assert_eq!(visible["shapes"][0]["shapeId"], "shape:remote");
        assert_eq!(visible["shapes"][0]["rendered"][0]["items"][0]["clock"], 70);
        let saves = log.ids().cloned().collect::<Vec<_>>();
        assert_eq!(saves.last(), Some(&edit.save.commitment));
        (delivery, saves, installed, owned)
    };
    let home = tempfile::tempdir()?;
    let peer = || Journal::open(home.path(), vault());
    let saved = with_next_pen(&installed);
    let mut probe = ReloadProbe::start().await;
    if fail_sync {
        // After Weft's checked rename, the directory flush fails. We
        // cannot report success. Exercise the surviving-new-name outcome
        // with a later independently saved pen while .tree still names O.
        f.state.dbus = probe.as_ref().map(ReloadProbe::bus);
        let dir = path.parent().unwrap().to_owned();
        let hook = move |at: &str| {
            if at == "stage" {
                crate::store::fail_directory_sync_once(&dir);
            }
        };
        let error = delivery::EDIT_DURING_INSTALL
            .scope(Box::new(hook), f.step(&mut Worker::default()))
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "injected asset directory sync failure");
        drop(f.book);
        assert!(fs::read(&path)? == installed);
        let tmp = path.with_extension("rm.tmp");
        let backup = path.with_extension("rm.backup");
        fs::write(&tmp, &saved)?;
        fs::rename(&path, &backup)?;
        // The stock replacement uses two renames. Never interpret a gap
        // between them as permission to redo R over the pending native save.
        assert!(advance(&root, probe.as_ref().map(ReloadProbe::bus))
            .await
            .is_err());
        assert!(!path.try_exists()?);
        assert!(fs::read(&tmp)? == saved && fs::read(&backup)? == installed);
        assert!(open(&root)?.delivery(WRITER, true)?.as_ref() == Some(&pending));
        if let Some(bus) = &mut probe {
            bus.silent().await;
        }
        finish_stock_save(&path)?;
        assert_eq!(fs::read(&index)?, tree(&f.projection));
    } else {
        drop(f.book);
        let point = if probe.is_some() {
            "reload+pen"
        } else {
            "after-index+pen"
        };
        interrupt(&root, point, &[&format!("{DOC}/{PAGE}.rm")]).await?;
        assert_eq!(fs::read(&index)?, tree(&installed));
    }
    assert!(fs::read(&path)? == saved);
    {
        let log = open(&root)?;
        assert!(log.delivery(WRITER, true)?.as_ref() == Some(&pending));
        assert!(log.ids().eq(&saves));
        assert_eq!(log.read(&pending.source, &shapes)?, Some(owned.clone()));
        let mut remote = peer()?;
        resend(&log, &mut remote)?;
        remote.confirm(&log.inventory())?;
        assert_eq!(remote.read("", &key)?.as_ref(), Some(&installed));
        assert_eq!(remote.read("", &shapes)?.as_ref(), Some(&owned));
    }

    // No relay, no confirmation and no prior process memory, twice.
    let binding: serde_json::Value = serde_json::from_slice(&owned)?;
    assert_eq!(
        binding["shapes"][0]["rendered"][0]["items"],
        serde_json::json!([{"authorUuid":"f73f497f-57c1-9654-8ee4-6c07d9cb40fb","clock":70}])
    );
    let mut saved_pen = None;
    for _ in 0..2 {
        advance(&root, probe.as_ref().map(ReloadProbe::bus)).await?;
        if let Some(bus) = &mut probe {
            bus.silent().await;
        }
        let log = open(&root)?;
        assert!(log.delivery(WRITER, true)?.is_none());
        assert!(!log.fully_confirmed());
        assert!(log.ids().take(saves.len()).eq(&saves));
        assert_eq!(log.ids().len(), saves.len() + 1);
        let pen = log.ids().last().unwrap();
        assert_eq!(&*saved_pen.get_or_insert_with(|| pen.clone()), pen);
        assert_eq!(log.log().kind(pen), Some("tablet"));
        for version in [pen.as_str(), ""] {
            let page = log.read(version, &key)?.unwrap();
            assert!(drawing(&page) == drawing(cuts[3]));
            assert_recorded_ids(&page, false);
            assert_eq!(log.read(version, &shapes)?.as_ref(), Some(&owned));
        }
        assert!(fs::read(&path)? == saved);
        assert_eq!(fs::read(&index)?, tree(&saved));
    }

    // Withhold only the browser edit. A joined page can look correct
    // even if the tablet re-signed clock 70 as well as its own clock 71.
    {
        let tablet = open(&root)?;
        let home = tempfile::tempdir()?;
        let mut lagging = Journal::open(home.path(), vault())?;
        let (browser, prior) = saves.split_last().unwrap();
        for id in prior {
            let (row, objects) = tablet.package(id)?;
            lagging.receive(&row, &objects)?;
        }
        let sample = drawing(&installed).pens.last().unwrap().0;
        let has_remote = |page: &[u8]| page.windows(sample.len()).any(|v| v == sample);
        assert!(has_remote(&saved) && !has_remote(&lagging.read("", &key)?.unwrap()));
        let (pen, objects) = tablet.package(saved_pen.as_ref().unwrap())?;
        lagging.receive(&pen, &objects)?;
        assert!(!lagging.contains(browser));
        match lagging.read("", &key) {
            Ok(Some(page)) => assert!(!has_remote(&page), "pen re-published the browser stroke"),
            // An unresolved left link to the missing stroke is legitimate.
            _ => assert!(lagging.pending_keys().contains(&key)),
        }
        let (row, objects) = tablet.package(browser)?;
        lagging.receive(&row, &objects)?;
        let page = lagging.read("", &key)?.unwrap();
        assert!(drawing(&page) == drawing(cuts[3]));
        assert_recorded_ids(&page, false);
        assert_eq!(lagging.read("", &shapes)?.as_ref(), Some(&owned));
    }

    // Deliberately replay every signed row in both directions, including
    // rows already received. First deliver the offline pen, then have the
    // peer erase only the browser stroke to which the pen is linked.
    let mut visible = drawing(cuts[3]);
    for erase in [false, true] {
        if erase {
            let mut remote = peer()?;
            let editor = "03".repeat(16);
            remote.attach(&editor, Provenance::Editor, Some(&remote.inventory().tag))?;
            let page = remote.read("", &key)?.unwrap();
            let erased = erase_remote_line(&page);
            visible.pens.remove(visible.pens.len() - 2);
            assert!(drawing(&erased) == visible);
            remote.capture(&editor, [Ok((key.clone(), erased))], || Ok(()))?;
        }
        for retry in [false, true] {
            {
                let mut tablet = open(&root)?;
                let mut remote = peer()?;
                let before = (tablet.progress(), remote.progress());
                resend(&tablet, &mut remote)?;
                resend(&remote, &mut tablet)?;
                tablet.confirm(&remote.inventory())?;
                remote.confirm(&tablet.inventory())?;
                if retry {
                    assert_eq!((tablet.progress(), remote.progress()), before);
                }
            }
            advance(&root, probe.as_ref().map(ReloadProbe::bus)).await?;
            if let Some(bus) = &mut probe {
                if erase && !retry {
                    bus.expect(DOC, &[&format!("{DOC}/{PAGE}.rm")]).await;
                } else {
                    bus.silent().await;
                }
            }
            let tablet = open(&root)?;
            let remote = peer()?;
            assert!(tablet.ids().eq(remote.ids()));
            assert_eq!(tablet.ids().len(), saves.len() + 1 + usize::from(erase));
            assert_eq!(tablet.ids().nth(saves.len()), saved_pen.as_ref());
            assert!(!tablet.needs_install(WRITER));
            let page = fs::read(&path)?;
            assert!(drawing(&page) == visible);
            assert_recorded_ids(&page, erase);
            assert_eq!(fs::read(&index)?, tree(&page));
            for journal in [&tablet, &remote] {
                assert!(journal.fully_confirmed() && journal.pending_keys().is_empty());
                assert_eq!(journal.read("", &key)?.as_ref(), Some(&page));
                let current = journal.read("", &shapes)?.unwrap();
                if erase {
                    let overlay: serde_json::Value = serde_json::from_slice(&current)?;
                    assert_eq!(overlay["shapes"], serde_json::json!([]));
                    assert_eq!(
                        overlay["tombstones"]["shape:remote"],
                        serde_json::json!({"ts":1,"actor":"browser"})
                    );
                } else {
                    assert_eq!(current, owned);
                }
            }
        }
    }
    Ok(())
}

fn resend(from: &Journal, to: &mut Journal) -> io::Result<()> {
    for id in from.ids() {
        let (save, objects) = from.package(id)?;
        to.receive(&save, &objects)?;
    }
    Ok(())
}

// The pen at clock 71 still links to 70. Replace only 70's live payload
// by a one-clock tombstone, preserving the original three links and layer.
fn erase_remote_line(page: &[u8]) -> Vec<u8> {
    let mut frames = page.strip_prefix(codec::HEADER).unwrap();
    let mut out = codec::HEADER.to_vec();
    while !frames.is_empty() {
        let before = frames;
        let frame = codec::read_frame(&mut frames).unwrap();
        let row = frame.payload;
        if frame.header[3] == 5 && row[5] == 70 {
            assert_eq!((row[3], row[12], row[17]), (0x2f, 0x54, 0x6c));
            out.extend(17u32.to_le_bytes());
            out.extend(frame.header);
            out.extend(&row[..13]);
            out.extend(1u32.to_le_bytes());
        } else {
            out.extend(&before[..before.len() - frames.len()]);
        }
    }
    out
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pen_saved_after_index_before_notification_stops_reload() -> io::Result<()> {
    let mut probe = ReloadProbe::start().await;
    if probe.is_some() {
        late_change("before-reload", LateChange::ChangedPoint, &mut probe).await?;
        late_change("before-reload", LateChange::Alias, &mut probe).await?;
    }
    late_change("before-reload", LateChange::NewPen, &mut probe).await
}

#[derive(Clone, Copy, PartialEq)]
enum LateChange {
    NewPen,
    ChangedPoint,
    Alias,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fresh_ink_rechecks_before_index_and_after_reload() -> io::Result<()> {
    let mut probe = ReloadProbe::start().await;
    // A save can also arrive while we read the opened descriptor. In
    // that case its bytes are still correct but its name has moved on.
    for point in ["before-index", "reload", "read-target"] {
        if point != "before-index" && probe.is_none() {
            continue;
        }
        late_change(point, LateChange::ChangedPoint, &mut probe).await?;
        late_change(point, LateChange::NewPen, &mut probe).await?;
        if point != "before-index" {
            late_change(point, LateChange::Alias, &mut probe).await?;
        }
    }
    Ok(())
}

async fn late_change(
    point: &'static str,
    race: LateChange,
    probe: &mut Option<ReloadProbe>,
) -> io::Result<()> {
    let cuts = recordings();
    let base = ink::native_apply(None, &[ink::native_changes(None, cuts[0]).unwrap()]).unwrap();
    let mut f = Fixture::with_install("notebook", base.page(), cuts[1], None)?;
    f.state.dbus = probe.as_ref().map(ReloadProbe::bus);
    let path = f.page();
    let tree_path = f.state.store.xochitl_dir.join(".tree");
    fs::write(&tree_path, tree(base.page()))?;
    let pen = match race {
        LateChange::NewPen => {
            let initial = ink::native_changes(None, &f.projection).unwrap();
            let delta = ink::native_changes(Some(&f.projection), cuts[2]).unwrap();
            let pen = ink::native_apply(None, &[initial, delta]).unwrap();
            assert!(pen.page().starts_with(&f.projection) && pen.page().len() > f.projection.len());
            pen.page().to_vec()
        }
        LateChange::ChangedPoint => {
            // Change one bit in the last stroke's first x coordinate.
            // The length, frame boundaries, IDs and all links still match.
            let sample = drawing(&f.projection).pens.last().unwrap().0;
            let at = f
                .projection
                .windows(sample.len())
                .rposition(|w| w == sample)
                .unwrap();
            let mut changed = f.projection.clone();
            changed[at + 30] ^= 1;
            assert!(drawing(&changed) != drawing(&f.projection));
            changed
        }
        LateChange::Alias => f.projection.clone(),
    };
    let (delivery, saves) = {
        let log = f.book.journal.lock().unwrap();
        (
            log.delivery(WRITER, false)?.unwrap(),
            log.ids().cloned().collect::<Vec<_>>(),
        )
    };
    let dest = path.clone();
    let installed = f.projection.clone();
    let alias = f._temp.path().join("alias.rm");
    let saved = pen.clone();
    let hook = move |event: &str| {
        if event == point {
            assert_eq!(fs::read(&dest).unwrap(), installed);
            if race == LateChange::Alias {
                // Outside the notebook, so the inventory is unchanged.
                fs::hard_link(&dest, &alias).unwrap();
                return;
            }
            // A successful native rename and fsync ahead of the watch event.
            let tmp = dest.with_extension("rm.tmp");
            fs::write(&tmp, &saved).unwrap();
            fs::File::open(&tmp).unwrap().sync_all().unwrap();
            fs::rename(&tmp, &dest).unwrap();
            fs::File::open(dest.parent().unwrap())
                .unwrap()
                .sync_all()
                .unwrap();
        }
    };
    let error = delivery::EDIT_DURING_INSTALL
        .scope(Box::new(hook), f.step(&mut Worker::default()))
        .await
        .unwrap_err();
    if point == "before-index" {
        assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
        assert_eq!(fs::read(&tree_path)?, tree(base.page()));
    } else {
        assert_eq!(fs::read(&tree_path)?, tree(&f.projection));
    }
    assert_eq!(fs::read(&path)?, pen);
    if race == LateChange::Alias {
        use std::os::unix::fs::MetadataExt;
        assert_eq!(fs::metadata(&path)?.nlink(), 2);
    }
    drop(f.book);
    let root = f._temp.path().canonicalize()?;
    {
        let log = open(&root)?;
        assert!(log.delivery(WRITER, true)?.as_ref() == Some(&delivery));
        assert_eq!(log.head(WRITER).as_ref(), Some(&delivery.parent));
        assert!(log.ids().eq(&saves));
    }
    if let Some(bus) = probe.as_mut() {
        match point {
            "before-index" | "before-reload" => bus.silent().await,
            "reload" | "read-target" => bus.expect(DOC, &[&format!("{DOC}/{PAGE}.rm")]).await,
            _ => panic!("unrecognized installation point {point}"),
        }
    }
    if race != LateChange::NewPen {
        return Ok(());
    }
    let receipts = Arc::new(Mutex::new(0));
    let mut captured = None;
    for _ in 0..2 {
        let count = receipts.clone();
        let hook = move |event: &str| {
            if event == "committed" {
                *count.lock().unwrap() += 1;
            }
        };
        delivery::EDIT_DURING_INSTALL
            .scope(
                Box::new(hook),
                advance(&root, probe.as_ref().map(ReloadProbe::bus)),
            )
            .await?;
        assert_eq!(*receipts.lock().unwrap(), 1);
        if let Some(bus) = probe.as_mut() {
            bus.silent().await;
        }
        let log = open(&root)?;
        assert!(log.delivery(WRITER, true)?.is_none());
        assert!(log.ids().take(saves.len()).eq(&saves));
        assert_eq!(log.ids().len(), saves.len() + 1);
        let id = log.ids().last().unwrap();
        assert_eq!(&*captured.get_or_insert_with(|| id.clone()), id);
        assert_eq!(log.log().kind(id), Some("tablet"));
        assert!(drawing(&log.read("", &format!("{PAGE}/ink"))?.unwrap()) == drawing(cuts[2]));
        assert_eq!(fs::read(&path)?, pen);
        assert_eq!(fs::read(&tree_path)?, tree(&pen));
    }
    Ok(())
}
