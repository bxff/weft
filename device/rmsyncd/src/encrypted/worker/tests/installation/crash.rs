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
    let bus = if point == "reload" {
        private_bus().await
    } else {
        None
    };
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
        assert_ne!(point, "reload");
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
        crate::encrypted::delivery::INSTALL_EXIT.set(point).unwrap();
        let bus = match env::var(ADDRESS) {
            Ok(addr) => Some(on_private_bus(&addr).await),
            Err(_) => None,
        };
        advance(&env::current_dir()?, bus).await?;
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
                &crate::store::sha256_hex(cuts[0]),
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

mod index;
pub(super) use index::exercise as indexed_restart;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interrupted_private_temp_before_intent_is_ignored_on_reopen() -> io::Result<()> {
    let f = Fixture::new()?;
    let root = f._temp.path().canonicalize()?;
    let page = f.page();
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
    assert_eq!(delivery.keys, [format!("{PAGE}/ink")]);
    let expected = f.projection.clone();
    drop(f.book);
    interrupt(&root, "private-temp", &[&format!("{DOC}/{PAGE}.rm")]).await?;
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
