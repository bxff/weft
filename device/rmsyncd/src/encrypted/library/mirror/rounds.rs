//! Run a stopped private scan, a real journal restart and repeat scans.
//! The oracle is the original filesystem, not the projection code.
use super::*;
use crate::encrypted::opaque;
use std::sync::atomic::Ordering;

const DOC: &str = "00000000-1111-4222-a333-444444444444";
const PAGE: &str = "10000000-1111-4222-a333-444444444444";
const OTHER: &str = "20000000-1111-4222-a333-444444444444";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn paired_rounds_seeded() -> io::Result<()> {
    let number = |key| std::env::var(key).ok().map(|s| s.parse::<u64>().unwrap());
    let start = number("WEFT_HISTORY_SEED");
    let count = number("WEFT_HISTORY_CASES").unwrap_or(if start.is_some() { 1 } else { 16 });
    assert!((1..=512).contains(&count));
    for i in 0..count {
        let seed = start.unwrap_or(0).wrapping_add(i);
        scenario(seed)
            .await
            .unwrap_or_else(|e| panic!("paired round {seed}: {e:?}"));
    }
    if let Some(first) = start {
        eprintln!("checked {count} paired restarts, first seed {first}");
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn paired_pdf_page_upgrade() -> io::Result<()> {
    for seed in [1280, 1281, 1286, 1295] {
        scenario(seed).await?;
    }
    Ok(())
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
    assert!(!strokes.is_empty());
    strokes.sort_unstable();
    strokes
}

async fn scenario(seed: u64) -> io::Result<()> {
    let cache = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let stock_root = tempfile::tempdir()?;
    let root = &stock_root.path().canonicalize()?;
    let editor = &live.path().canonicalize()?;
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(root, fs::Permissions::from_mode(0o700))?;
    let (mut dir, sync, stock) = test_stock(cache.path(), root)?;
    let scope = "01".repeat(16);
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let folder = dir.path.join(&scope);
    fs::create_dir(&folder)?;
    let writer = relay::Relay::book_writer(&dir.relay.writer, &scope, true);
    let mut log = Journal::open(&folder, vault.clone())?;
    let meta = format!(
        r#"{{"type":"DocumentType","parent":"","visibleName":"Book{seed}","lastOpened":"12","version":1,"lastModified":"10"}}"#
    );
    // A desktop PDF can stay in the old layout until the first note page
    // is inserted on the tablet. The original PDF remains immutable.
    let pdf = (seed / 1280) & 1 != 0;
    let content = if pdf {
        serde_json::json!({"fileType":"pdf", "formatVersion":1, "originalPageCount":1,
            "pageCount":1,"pages":[PAGE],"redirectionPageMap":[0],"coverPageNumber":0})
        .to_string()
    } else {
        format!(r#"{{"fileType":"notebook","pages":["{PAGE}"]}}"#)
    };
    let paper = b"%PDF-1.7\n%%EOF";
    let note = "40000000-1111-4222-a333-444444444444";
    let cuts = crate::encrypted::recordings();
    let offset = (seed / 16 % 10) as usize;
    let before = cuts[offset];
    let ink = cuts[offset + 1 + (seed / 160 % 4) as usize];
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
            ("content".into(), content.as_bytes()),
            (key.clone(), before),
            (opaque::key(&relative), &proof),
        ]
        .map(|(name, data)| Ok((name, data.to_vec())))
        .into_iter()
        .chain(pdf.then(|| Ok(("pdf".into(), paper.to_vec())))),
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
        kind: if pdf { "pdf" } else { "notebook" }.into(),
        revision: initial.clone(),
    };
    let mut entries = [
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
    if seed & 4 != 0 {
        entries.reverse();
    }
    let registry = Registry::default();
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
                      #[cfg(target_os = "linux")] peer: &crate::paired::Peer,
                      baseline: bool|
           -> io::Result<()> {
        dir.moves.begin(&entries)?;
        #[cfg(target_os = "linux")]
        {
            if baseline {
                peer.test_baseline()?;
            }
            dir.project(&entries, &registry, peer, &stock, &sync, &mut vec![])
                .await?;
            assert!(peer.test_receipt());
            assert!(!dir.offline.0.lock().unwrap().stock_pending);
        }
        #[cfg(not(target_os = "linux"))]
        dir.mirror(
            &entries,
            &registry,
            &stock,
            &|| true,
            baseline,
            (&sync, &mut vec![]),
        )
        .await?;
        check()
    };
    let first = attach(&mut dir, log)?;
    macro_rules! pass {
        ($baseline:expr) => {
            scan(
                &mut dir,
                #[cfg(target_os = "linux")]
                &peer,
                $baseline,
            )
            .await?
        };
    }
    pass!(false);
    assert!(!main.exists());
    pass!(true);
    pass!(true);
    assert!(fs::read(&main)? == before, "initial install at {seed}");
    assert!(root.join(format!("{OTHER}.metadata")).exists());
    {
        let mut j = first.lock().unwrap();
        assert_eq!(j.ids().len(), 1);
        let mut save = vec![Ok((key.clone(), ink.to_vec()))];
        if pdf {
            let v2 = serde_json::json!({
                "fileType":"pdf","formatVersion":2,"pageCount":2,"coverPageNumber":0,
                "cPages":{"original":{"timestamp":"1:1","value":1},
                    "lastOpened":{"timestamp":"1:4","value":note},
                    "uuids":[{"first":DOC,"second":1}],
                    "pages":[
                        {"id":PAGE,"idx":{"timestamp":"1:2","value":"ba"},
                         "redir":{"timestamp":"1:2","value":0},
                         "template":{"timestamp":"1:2","value":"Blank"}},
                        {"id":note,"idx":{"timestamp":"1:2","value":"bb"},
                         "template":{"timestamp":"1:2","value":"Blank"}}]}
            });
            save.push(Ok(("content".into(), serde_json::to_vec(&v2)?)));
            save.push(Ok((format!("{note}/ink"), before.to_vec())));
        }
        j.capture(&remote.writer, save, || Ok(()))?;
        assert_eq!(j.ids().len(), 2);
    }
    if (seed / 640) & 1 == 0 {
        fs::write(&arriving, ink)?;
    } else {
        let tmp = arriving.with_extension("writing");
        fs::write(&tmp, ink)?;
        fs::rename(tmp, &arriving)?;
    }
    pass!(true);
    assert!(
        fs::read(&main)? == before,
        "published before confirmation at {seed}"
    );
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
    drop(first);
    drop(dir);
    dir = test_stock(cache.path(), root)?.0;
    let mut log = Journal::open(&folder, vault)?;
    log.confirm(&log.inventory())?;
    let last = attach(&mut dir, log)?;
    let sibling = root.join(format!("{DOC}.content.remote"));
    if pdf && seed & 2 != 0 {
        fs::write(&sibling, content.as_bytes())?;
    }
    pass!(true);
    if pdf && seed & 4 != 0 {
        // A retry can encounter a late copy after installation, too.
        fs::write(&sibling, content.as_bytes())?;
    }
    pass!(true);
    assert!(!sibling.exists());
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
    let stamps = || [&main, &arriving, &folder_metadata, &sidecar].map(|p| stamp_of(p));
    let stable = stamps();
    let pending = private(&dir)?;
    for _ in 0..2 {
        pass!(true);
        assert!(stable == stamps(), "a quiet scan rewrote a file at {seed}");
        assert!(
            private(&dir)? == pending,
            "a quiet scan changed partial history at {seed}"
        );
    }
    assert!(fs::read(&arriving)? == ink);
    assert!(!registry.lock().unwrap().contains_key(partial));
    if pdf {
        let bytes = fs::read(root.join(format!("{DOC}.content")))?;
        let layout = weft_revisions::catalogue::page_index;
        assert_eq!(layout(&bytes, PAGE), Ok(0));
        assert_eq!(layout(&bytes, note), Ok(-1));
        assert_eq!(fs::read(root.join(format!("{DOC}.pdf")))?, paper);
        assert!(fs::read(root.join(DOC).join(format!("{note}.rm")))? == before);
    }
    let got = fs::read(&main)?;
    let final_log = last.lock().unwrap();
    let expected = final_log.read(&final_log.inventory().tag, &key)?.unwrap();
    assert!(
        got == expected,
        "disk differs from confirmed snapshot at {seed}"
    );
    assert!(
        strokes(&got) == strokes(ink),
        "changed stroke bodies at {seed}"
    );
    let hash = weft_revisions::ink::native_hash(&got).unwrap();
    assert_eq!(Some(hash), weft_revisions::ink::native_hash(ink));
    assert_eq!(
        final_log.ids().len(),
        2,
        "a scan generated extra saves at {seed}"
    );
    let tip = final_log.head(&writer).expect("no stock writer receipt");
    assert!(final_log.matches_entry(&tip, &key, &got));
    assert!(!final_log.needs_install(&writer));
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
    Ok(())
}
