//! Run a stopped private scan, a real journal restart and repeat scans.
//! The oracle is the original filesystem, not the projection code.
mod imports;
mod neighbor;
use neighbor::Neighbor;
mod pdf;
mod upgrade;
use super::*;
use crate::encrypted::opaque;
use pdf::Document;
use std::sync::atomic::Ordering;

const DOC: &str = "00000000-1111-4222-a333-444444444444";
const PAGE: &str = "10000000-1111-4222-a333-444444444444";
const OTHER: &str = "20000000-1111-4222-a333-444444444444";

const PDF_START: u64 = 1280;
const PERIOD: u64 = 3840;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Arrival {
    None,
    BeforeRestart,
    BeforeInstall,
    AfterInstall,
    Both,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Schedule {
    layout: Option<u64>,
    arrival: Arrival,
    late_ink: bool,
    rename: bool,
    start: usize,
    added: usize,
}

fn schedule(seed: u64) -> Schedule {
    let n = seed % PERIOD;
    // Keep the original notebook prefix. The low four bits always choose
    // marker, backup, directory order and writer readiness.
    let (layout, arrival, late_ink, rename, cut) = if n < PDF_START {
        (None, Arrival::None, false, n >= 640, n / 16)
    } else {
        let group = (n - PDF_START) / 16;
        let arrival = [
            Arrival::None,
            Arrival::BeforeRestart,
            Arrival::BeforeInstall,
            Arrival::AfterInstall,
            Arrival::Both,
        ][(group % 5) as usize];
        let variant = group / 5;
        // Vary the recording without changing it when replaying the same
        // schedule at another sibling arrival time.
        (
            Some(variant % 8),
            arrival,
            variant & 8 != 0,
            variant & 16 != 0,
            variant + 3 * (n % 16),
        )
    };
    Schedule {
        layout,
        arrival,
        late_ink,
        rename,
        start: (cut % 10) as usize,
        added: (cut / 10 % 4 + 1) as usize,
    }
}

#[test]
fn paired_schedule_boundaries() {
    assert_eq!(schedule(PDF_START - 1).layout, None);
    assert_eq!(schedule(PDF_START).layout, Some(0));
    assert_eq!(schedule(PERIOD - 1).layout, Some(7));
    assert_eq!(schedule(PERIOD), schedule(0));
    assert_eq!(schedule(u64::MAX), schedule(u64::MAX % PERIOD));
    let mut cases = BTreeSet::new();
    for seed in PDF_START..PERIOD {
        let s = schedule(seed);
        assert!(cases.insert((seed % 16, s.layout, s.arrival, s.late_ink, s.rename)));
        let first = schedule(seed - ((seed - PDF_START) / 16 % 5) * 16);
        assert_eq!(
            s,
            Schedule {
                arrival: s.arrival,
                ..first
            }
        );
    }
}

async fn replay(seed: u64) -> Vec<i32> {
    use futures_util::FutureExt;
    match std::panic::AssertUnwindSafe(scenario(seed, false))
        .catch_unwind()
        .await
    {
        Ok(Ok(pages)) => pages,
        Ok(Err(e)) => panic!("paired round {seed}: {e:?}"),
        Err(e) => {
            eprintln!("replay paired_rounds_seeded with WEFT_HISTORY_SEED={seed}");
            std::panic::resume_unwind(e);
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn paired_rounds_seeded() -> io::Result<()> {
    let number = |key| std::env::var(key).ok().map(|s| s.parse::<u64>().unwrap());
    let start = number("WEFT_HISTORY_SEED");
    let count = number("WEFT_HISTORY_CASES").unwrap_or(if start.is_some() { 1 } else { 16 });
    assert!((1..=512).contains(&count));
    for i in 0..count {
        let seed = start.unwrap_or(0).wrapping_add(i);
        replay(seed).await;
    }
    if let Some(first) = start {
        eprintln!("checked {count} paired restarts, first seed {first}");
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn paired_pdf_page_upgrade() {
    // One real run per layout × arrival time. Rotate the remaining inputs
    // and check breadth against the schedules that actually completed.
    let mut runs = vec![];
    let mut layouts = BTreeSet::new();
    for i in 0..40 {
        let flags = (i + i / 4) % 16;
        let seed = PDF_START + 16 * (i + 40 * (i % 4)) + flags;
        let result = replay(seed).await;
        let plan = schedule(seed);
        assert!(
            layouts.insert((result, plan.arrival)),
            "duplicate page map at {seed}"
        );
        runs.push((flags, plan));
    }
    fn count<T: Ord>(items: impl Iterator<Item = T>) -> usize {
        items.collect::<BTreeSet<_>>().len()
    }
    assert_eq!(layouts.len(), 40);
    assert_eq!(count(runs.iter().map(|(f, s)| (f & 6, s.arrival))), 20);
    assert_eq!(count(runs.iter().map(|(f, s)| (f & 9, s.arrival))), 20);
    assert_eq!(count(runs.iter().map(|(f, _)| *f)), 16);
    assert_eq!(
        count(runs.iter().map(|(_, s)| (s.layout, s.late_ink, s.rename))),
        32
    );
    assert_eq!(count(runs.iter().map(|(_, s)| s.start)), 10);
    assert_eq!(count(runs.iter().map(|(_, s)| s.added)), 4);
}

// A writer can renumber author slots. Check the recorded stroke bodies
// directly, independently of the state hash used to check their identities.
fn strokes(bytes: &[u8]) -> Vec<&[u8]> {
    use weft_revisions::codec;
    let mut rest = bytes.strip_prefix(codec::HEADER).unwrap();
    let mut strokes = vec![];
    while !rest.is_empty() {
        let frame = codec::read_frame(&mut rest).unwrap();
        if frame.header[3] == 5 {
            let mut data = frame.payload;
            for tag in [0x1f, 0x2f, 0x3f, 0x4f] {
                data = data.strip_prefix(&[tag]).unwrap();
                codec::read_id(&mut data).unwrap();
            }
            strokes.push(data);
        }
    }
    strokes.sort_unstable();
    strokes
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn paired_imports_during_pdf_upgrade() -> io::Result<()> {
    // Insert a note between printed pages with a delayed desktop v1 list.
    let seed = PDF_START + 16 * (3 * 5 + 1) + 8;
    for neighbor in 0..=5 {
        assert_eq!(
            scenario(seed + PERIOD * neighbor, true).await?,
            [0, -1, 2, 1]
        );
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn confirmed_neighbors_never_starve_other_books() {
    for neighbor in 1..=5 {
        for flags in [0, 4, 8, 12, PDF_START + 9, PDF_START + 16 * 159 + 15] {
            replay(PERIOD * neighbor + flags).await;
        }
    }
}

async fn scenario(seed: u64, imports: bool) -> io::Result<Vec<i32>> {
    let cache = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let stock_root = tempfile::tempdir()?;
    let root = &stock_root.path().canonicalize()?;
    let editor = &live.path().canonicalize()?;
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(root, fs::Permissions::from_mode(0o700))?;
    let (mut dir, sync, stock) = test_stock(cache.path(), root)?;
    let sync = Arc::new(sync);
    let scope = "01".repeat(16);
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let folder = dir.path.join(&scope);
    fs::create_dir(&folder)?;
    let writer = relay::Relay::book_writer(&dir.relay.writer, &scope, true);
    let mut log = Journal::open(&folder, vault.clone())?;
    let meta = format!(
        r#"{{"type":"DocumentType","parent":"","visibleName":"Book{seed}","lastOpened":"12","version":1,"lastModified":"10"}}"#
    );
    let plan = schedule(seed);
    let cuts = crate::encrypted::recordings();
    let before = cuts[plan.start];
    let ink = cuts[plan.start + plan.added];
    assert_eq!(strokes(ink).len(), strokes(before).len() + plan.added);
    // Give every other sheet its own recording so a swap cannot pass.
    let mut spare = cuts.into_iter().filter(|&c| c != before && c != ink);
    let mut prior = Document::initial(plan.layout, before, &mut spare);
    let key = format!("{PAGE}/ink");
    let suffix = if seed & 2 == 0 {
        "clean"
    } else {
        "bak-crosshatch"
    };
    let relative = format!("{DOC}/{PAGE}.rm.{suffix}");
    let sidecar = editor.join(&relative);
    fs::create_dir(editor.join(DOC))?;
    fs::write(&sidecar, before)?;
    let proof = opaque::read(
        editor,
        &opaque::key(&relative),
        &sidecar,
        &FileStamp::from_metadata(&fs::metadata(&sidecar)?).unwrap(),
    )?;
    log.capture(
        &scope,
        [
            ("document".into(), DOC.as_bytes()),
            ("metadata".into(), meta.as_bytes()),
            (opaque::key(&relative), &proof),
        ]
        .into_iter()
        .chain(prior.files())
        .map(|(name, data)| Ok((name, data.to_vec()))),
        || Ok(()),
    )?;
    let initial = log.initial().unwrap().to_owned();
    log.confirm(&log.inventory())?;
    let mut remote = sync.connect(&scope, Some(initial.clone()))?;
    remote.select_book();
    log.attach(&remote.writer, Provenance::Editor, Some(&initial))?;
    let book = Book {
        library: scope.clone(),
        key: "02".repeat(32),
        kind: if plan.layout.is_some() {
            "pdf"
        } else {
            "notebook"
        }
        .into(),
        revision: initial.clone(),
    };
    fs::write(editor.join(format!("{DOC}.metadata")), &meta)?;
    prior.save(editor, None)?;
    let state = AppState {
        store: crate::store::Store::new(editor.clone()),
        ..stock.clone()
    };
    let local = Local {
        state: &state,
        writer: Some(&remote.writer),
        stock: None,
        wake: &tokio::sync::Notify::new(),
        deliver: true,
    };
    let open_editor = |journal: &Arc<Mutex<Journal>>| Notebook {
        document: DOC.into(),
        library: scope.clone(),
        kind: Some(book.kind.clone()),
        journal: journal.clone(),
        relay: None,
        stamps: Files::new(),
        indexed: None,
    };
    let mut entries = vec![
        Entry {
            document: DOC.into(),
            metadata: meta.clone(),
            excluded: false,
            trashed_by: BTreeSet::new(),
            book: Some(book.clone()),
            indexed: None,
        },
        Entry {
            document: OTHER.into(),
            metadata: r#"{"visibleName":"Other","type":"CollectionType","parent":""}"#.into(),
            excluded: false,
            trashed_by: BTreeSet::new(),
            book: None,
            indexed: None,
        },
    ];
    let registry = Registry::default();
    let neighbor = Neighbor::for_seed(seed);
    if let Some(n) = neighbor {
        entries.push(n.attach(&mut dir, &sync, &registry)?);
    }
    if seed & 4 != 0 {
        entries.reverse();
    }
    let originals = entries.len();
    let attach = |dir: &mut Directory, log: Journal| -> io::Result<_> {
        #[cfg(target_os = "linux")]
        {
            // Directory::spawn starts a paired session with no scan result.
            dir.offline.0.lock().unwrap().stock_pending = true;
        }
        let signal = relay::Signal::new(&log);
        signal.recording.store(true, Ordering::Release);
        if seed & 8 != 0 {
            signal.resume(&remote, &log);
            assert!(signal.ready());
        } else {
            dir.local.deferred.insert(scope.clone(), 0);
        }
        registry
            .lock()
            .unwrap()
            .insert(DOC.into(), (scope.clone(), signal));
        let journal = Arc::new(Mutex::new(log));
        dir.opened
            .insert(DOC.into(), Some(OpenBook::new(&book, &journal)));
        Ok(journal)
    };
    let main = root.join(DOC).join(format!("{PAGE}.rm"));
    // A different download has its first page and is still waiting for
    // another. Its partial bytes must remain private across the restart.
    let partial = "30000000-1111-4222-a333-444444444444";
    fs::create_dir(root.join(partial))?;
    fs::write(root.join(format!("{partial}.metadata")), &meta)?;
    fs::write(
        root.join(format!("{partial}.content")),
        format!(r#"{{"fileType":"notebook","pages":["{PAGE}","{partial}"]}}"#),
    )?;
    let arriving = root.join(partial).join(format!("{PAGE}.rm"));
    fs::write(&arriving, before)?;
    let index = root.join(".tree");
    use sha2::{Digest, Sha256};
    let mut saved_index = format!("{DOC}/{PAGE}.rm\0\0 ").into_bytes();
    saved_index.extend(Sha256::digest(before));
    fs::write(&index, &saved_index)?;
    let stamp_of = |file: &Path| FileStamp::from_metadata(&fs::metadata(file).unwrap()).unwrap();
    let index_stamp = stamp_of(&index);
    let dirty = root.join(format!("{DOC}.dirty"));
    if seed & 1 != 0 {
        fs::write(&dirty, [])?;
    }
    let stamp = || {
        fs::metadata(&dirty)
            .ok()
            .and_then(|m| FileStamp::from_metadata(&m))
    };
    let expected = stamp();
    let check = || -> io::Result<()> {
        assert!(stamp() == expected, "dirty marker changed at {seed}");
        assert_eq!(fs::read(&index)?, saved_index);
        assert!(
            stamp_of(&index) == index_stamp,
            "rewrote stock index at {seed}"
        );
        assert!(!root.join(&relative).exists());
        assert!(fs::read(&sidecar)? == before);
        Ok(())
    };
    #[cfg(target_os = "linux")]
    let mut peer = crate::paired::Peer::stopped_for_test(root, editor)?;
    let scan = async |dir: &mut Directory,
                      entries: &[Entry],
                      #[cfg(target_os = "linux")] peer: &crate::paired::Peer,
                      baseline: bool|
           -> io::Result<Vec<Entry>> {
        let mut added = vec![];
        dir.moves.begin(entries)?;
        #[cfg(target_os = "linux")]
        {
            if baseline {
                peer.test_baseline()?;
            }
            let result = dir
                .project(entries, &registry, peer, &stock, &sync, &mut added)
                .await;
            assert_eq!(peer.test_receipt(), result.is_ok());
            assert_eq!(dir.offline.0.lock().unwrap().stock_pending, result.is_err());
            result?;
        }
        #[cfg(not(target_os = "linux"))]
        dir.mirror(
            entries,
            &registry,
            &stock,
            &|| true,
            baseline,
            (&sync, &mut added),
        )
        .await?;
        check()?;
        Ok(added)
    };
    let first = attach(&mut dir, log)?;
    macro_rules! pass {
        ($baseline:expr) => {
            scan(
                &mut dir,
                &entries,
                #[cfg(target_os = "linux")]
                &peer,
                $baseline,
            )
            .await
        };
    }
    pass!(false)?;
    assert!(!main.exists());
    pass!(true)?;
    pass!(true)?;
    if let Some(n) = neighbor {
        n.check(&dir, &registry, root, false)?;
    }
    assert!(fs::read(&main)? == before, "initial install at {seed}");
    assert!(root.join(format!("{OTHER}.metadata")).exists());
    let writers = [writer.as_str(), remote.writer.as_str()];
    let mut device = open_editor(&first);
    device.update(local).await?;
    let mut saves = 1;
    prior.verify(root, editor, &first.lock().unwrap(), writers)?;
    let legacy = prior.content.clone();
    if matches!(plan.layout, Some(5..=7)) {
        // Deliver a real first note, so the next edit has to retain it and
        // the private writer has already acknowledged a v2 catalogue.
        let mut next = prior.clone();
        next.upgrade(4, spare.next().unwrap());
        next.save(editor, Some(&prior))?;
        device.update(local).await?;
        {
            let mut j = first.lock().unwrap();
            let inventory = j.inventory();
            j.confirm(&inventory)?;
        }
        device.update(local).await?;
        pass!(true)?;
        next.verify(root, editor, &first.lock().unwrap(), writers)?;
        prior = next;
        saves += 1;
    }
    let mut next = prior.clone();
    if let Some(layout) = plan.layout {
        next.upgrade(layout, spare.next().unwrap());
    }
    if !plan.late_ink {
        next.write(PAGE, ink);
    }
    assert_eq!(first.lock().unwrap().ids().len(), saves);
    next.save(editor, Some(&prior))?;
    device.update(local).await?;
    saves += 1;
    assert_eq!(first.lock().unwrap().ids().len(), saves);
    assert!(!first.lock().unwrap().fully_confirmed());
    let sibling = root.join(format!("{DOC}.content.remote"));
    // A delayed Mac v1 can cross two tablet saves. The other two
    // follow-up layouts deliver the immediately preceding v2 instead.
    let delayed = if plan.layout == Some(5) {
        &legacy
    } else {
        &prior.content
    };
    if plan.arrival == Arrival::BeforeRestart {
        fs::write(&sibling, delayed)?;
    }
    if !plan.rename {
        fs::write(&arriving, ink)?;
    } else {
        let tmp = arriving.with_extension("writing");
        fs::write(&tmp, ink)?;
        fs::rename(tmp, &arriving)?;
    }
    let arrivals = if imports {
        // The editor changed the first printed page. Stock independently
        // added ink to the second, and delivered two unrelated PDFs.
        let other = root.join(DOC).join(format!("{}.rm", pdf::SECOND));
        let stroke = crate::encrypted::recordings()[4];
        let base = fs::read(&other)?;
        assert!(stroke.starts_with(&base) && strokes(stroke).len() > strokes(&base).len());
        fs::write(&other, stroke)?;
        next.write(pdf::SECOND, stroke);
        imports::arrive(root)?;
        let lock = root.join(format!("{DOC}.lock"));
        fs::write(&lock, [])?;
        assert!(pass!(true).is_err_and(|e| e.kind() == io::ErrorKind::WouldBlock));
        check()?;
        assert_eq!(first.lock().unwrap().ids().len(), saves);
        assert_eq!(fs::read(&other)?, stroke);
        assert_eq!(fs::read(&sibling)?, delayed.as_slice());
        let captured = imports::snapshot(&dir, &stock)?;
        fs::remove_file(lock)?;
        let added = pass!(true)?;
        saves += 1;
        {
            let j = first.lock().unwrap();
            assert_eq!(j.ids().len(), saves);
            assert!(j.matches_entry(
                &j.head(&writer).unwrap(),
                &format!("{}/ink", pdf::SECOND),
                stroke
            ));
        }
        assert_eq!(documents(editor)?.books.len(), 1);
        imports::confirm(&dir, &added)?;
        entries.extend(added);
        imports::follow(
            &mut dir,
            &mut entries[originals..],
            &sync,
            &state,
            &registry,
        )
        .await?;
        assert!(pass!(true)?.is_empty());
        assert!(imports::snapshot(&dir, &stock)? == captured);
        let installed = imports::snapshot(&dir, &state)?;
        imports::stop(&mut dir).await;
        Some((captured, installed))
    } else {
        pass!(true)?;
        None
    };
    assert!(
        fs::read(&main)? == before,
        "published before confirmation at {seed}"
    );
    assert_eq!(
        fs::read(root.join(format!("{DOC}.content")))?,
        prior.content
    );
    if plan.arrival == Arrival::BeforeRestart {
        assert_eq!(&fs::read(&sibling)?, delayed);
    }
    #[cfg(target_os = "linux")]
    {
        peer.test_disconnect();
        assert!(!peer.test_receipt());
        assert!(dir
            .project(&entries, &registry, &peer, &stock, &sync, &mut vec![])
            .await
            .is_err());
        peer = crate::paired::Peer::stopped_for_test(root, editor)?;
    }
    drop(device);
    drop(first);
    drop(dir);
    registry.lock().unwrap().clear();
    dir = test_stock(cache.path(), root)?.0;
    let mut log = Journal::open(&folder, vault)?;
    log.confirm(&log.inventory())?;
    let last = attach(&mut dir, log)?;
    if let Some(n) = neighbor {
        n.attach(&mut dir, &sync, &registry)?;
    }
    let mut device = open_editor(&last);
    device.update(local).await?;
    if matches!(plan.arrival, Arrival::BeforeInstall | Arrival::Both) {
        fs::write(&sibling, delayed)?;
    }
    if imports {
        imports::follow(
            &mut dir,
            &mut entries[originals..],
            &sync,
            &state,
            &registry,
        )
        .await?;
    }
    assert!(pass!(true)?.is_empty());
    next.verify(root, editor, &last.lock().unwrap(), writers)?;
    assert!(!sibling.exists());
    if matches!(plan.arrival, Arrival::AfterInstall | Arrival::Both) {
        fs::write(&sibling, delayed)?;
    }
    if plan.late_ink {
        let installed = next.clone();
        next.write(PAGE, ink);
        next.save(editor, Some(&installed))?;
        device.update(local).await?;
        {
            let mut j = last.lock().unwrap();
            let inventory = j.inventory();
            j.confirm(&inventory)?;
        }
        device.update(local).await?;
        saves += 1;
    }
    assert!(pass!(true)?.is_empty());
    assert!(!sibling.exists());
    next.verify(root, editor, &last.lock().unwrap(), writers)?;
    let private = |dir: &Directory| -> io::Result<_> {
        let (writer, history) = dir
            .local_history("stock-partial", &dir.relay.writer, partial, true)?
            .unwrap();
        let tip = history.head(&writer).unwrap();
        assert!(
            history.matches_entry(&tip, &archive_key(&key), ink),
            "missed sibling edit at {seed}"
        );
        let ids = history.ids().cloned().collect::<Vec<_>>();
        Ok((tip, ids))
    };
    let folder_metadata = root.join(format!("{OTHER}.metadata"));
    let stamps = || {
        (
            next.paths(root)
                .chain(next.paths(editor))
                .map(|p| stamp_of(&p))
                .collect::<Vec<_>>(),
            [&arriving, &folder_metadata, &sidecar].map(|p| stamp_of(p)),
        )
    };
    let ids = || last.lock().unwrap().ids().cloned().collect::<Vec<_>>();
    let saved = ids();
    let stable = stamps();
    let pending = private(&dir)?;
    for _ in 0..2 {
        assert!(!device.update(local).await?);
        assert!(pass!(true)?.is_empty());
        if let Some((captured, installed)) = &arrivals {
            assert!(&imports::snapshot(&dir, &stock)? == captured);
            assert!(&imports::snapshot(&dir, &state)? == installed);
        }
        assert_eq!(ids(), saved, "quiet scan changed the journal at {seed}");
        assert!(!sibling.exists());
        assert!(stable == stamps(), "a quiet scan rewrote a file at {seed}");
        assert!(
            private(&dir)? == pending,
            "a quiet scan changed partial history at {seed}"
        );
    }
    assert!(fs::read(&arriving)? == ink);
    assert!(!registry.lock().unwrap().contains_key(partial));
    if imports {
        imports::stop(&mut dir).await;
    }
    if let Some(n) = neighbor {
        n.check(&dir, &registry, root, false)?;
        if n == Neighbor::Photo {
            Neighbor::late_photo(&dir)?;
            pass!(true)?;
            pass!(true)?;
            n.check(&dir, &registry, root, true)?;
        }
    }
    let final_log = last.lock().unwrap();
    let pages = next.verify(root, editor, &final_log, writers)?;
    assert_eq!(final_log.ids().len(), saves, "unexpected saves at {seed}");
    assert!(dir.incomplete[1].keys().map(String::as_str).eq([partial]));
    // Discovery schedules the incomplete neighbor for retry. No active
    // document should appear here and nothing exceeded the file limit.
    assert_eq!(
        dir.offline.0.lock().unwrap().skipped[1],
        BTreeMap::from([(partial.to_owned(), false)])
    );
    assert!(final_log.pending_keys().is_empty());
    let book = dir.opened[DOC].as_ref().unwrap();
    assert_eq!(book.stock_state, StockState::Clear);
    Ok(pages)
}
