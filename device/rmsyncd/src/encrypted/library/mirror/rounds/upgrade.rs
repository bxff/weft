//! A real interrupted stock handoff. The old writer committed the 637-byte
//! projection to disk and exited before recording the acknowledgement.
use super::*;
use weft_revisions::log::{Batch, Objects, Save};

const SHEET: &str = "11111111-1111-1111-1111-111111111111";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn previous_formatter_in_stopped_stock_is_only_an_install() -> io::Result<()> {
    let data: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../revisions/previous-format.fixture.json"
    )))?;
    let saves: Vec<Save> = serde_json::from_value(data["saves"].clone())?;
    // The v1 postcard starts with the rules byte and the varint length.
    let record = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/format-origin-v1.postcard"
    ));
    assert_eq!(&record[..3], [1, 0xfd, 4]);
    let old = &record[3..640];
    let key = format!("{SHEET}/ink");
    for (changed, second) in [(true, false), (false, false), (true, true), (false, true)] {
        let tmp = tempfile::tempdir()?;
        let live = tempfile::tempdir()?;
        let root = &live.path().canonicalize()?;
        let (_, _, stock) = test_stock(tmp.path(), root)?;
        let dir = tmp.path().join("journal");
        fs::create_dir(&dir)?;
        let open = || Journal::open(&dir, Vault::new(&[61; 16], &[62; 32]).unwrap());
        let mut log = open()?;
        let scope = "3d".repeat(16);
        let writer = "77".repeat(16);
        let pages = if second {
            vec![SHEET, OTHER]
        } else {
            vec![SHEET]
        };
        let content = serde_json::json!({"fileType":"notebook","pages":pages}).to_string();
        let meta = r#"{"type":"DocumentType","parent":"","visibleName":"Page","version":1}"#;
        log.capture(
            &scope,
            [("document", DOC), ("content", &content), ("metadata", meta)]
                .map(|(k, v)| Ok((k.into(), v.as_bytes().to_vec()))),
            || Ok(()),
        )?;
        log.receive(&saves[0], &Objects::new())?;
        log.confirm(&log.inventory())?;
        log.attach(&writer, Provenance::Stock, Some(&log.inventory().tag))?;
        log.receive(&saves[1], &Objects::new())?;
        let other = weft_revisions::ink::empty_page(OTHER).unwrap();
        if second {
            let mut batch = Batch::default();
            batch
                .put(format!("{OTHER}/ink"), None, Some(other.clone()))
                .map_err(io::Error::other)?;
            log.publish("edit", batch)?;
        }
        log.confirm(&log.inventory())?;
        let versions = log.log().versions();
        let current = log.read("", &key)?.unwrap();
        assert_eq!(current.len(), 604);
        let delivery = log.delivery(&writer, false)?.unwrap();
        assert_eq!(delivery.keys.len(), 1 + usize::from(second));
        log.stage_delivery(&delivery)?;
        drop(log);
        fs::create_dir(root.join(DOC))?;
        fs::write(root.join(format!("{DOC}.metadata")), meta)?;
        fs::write(root.join(format!("{DOC}.content")), &content)?;
        let file = root.join(DOC).join(format!("{SHEET}.rm"));
        let mut physical = old.to_vec();
        if changed {
            physical[64] ^= 1;
        }
        fs::write(&file, &physical)?;
        let sibling = root.join(DOC).join(format!("{OTHER}.rm"));
        if second {
            fs::write(&sibling, &other)?;
        }
        let mut book = Notebook {
            document: DOC.into(),
            library: scope.clone(),
            kind: Some("notebook".into()),
            journal: Arc::new(Mutex::new(open()?)),
            relay: None,
            stamps: Files::new(),
            indexed: None,
        };
        let local = Local {
            state: &stock,
            stock: Some(&|| true),
            writer: Some(&writer),
            wake: &tokio::sync::Notify::new(),
            deliver: false,
        };
        let result = book.update(local).await;
        assert_eq!(fs::read(&file)?, physical);
        if changed {
            assert!(result.is_err());
            assert!(book
                .journal
                .lock()
                .unwrap()
                .delivery(&writer, true)?
                .is_some());
        } else {
            result?;
            assert!(book
                .journal
                .lock()
                .unwrap()
                .delivery(&writer, true)?
                .is_none());
            assert!(book.journal.lock().unwrap().needs_install(&writer));
            assert!(
                book.deliver(
                    Local {
                        deliver: true,
                        ..local
                    },
                    None
                )
                .await?
            );
            assert_eq!(fs::read(&file)?, current);
            book.update(local).await?;
        }
        if second {
            assert_eq!(fs::read(&sibling)?, other);
        }
        drop(book);
        let log = open()?;
        assert_eq!(log.log().versions(), versions);
        assert_eq!(log.read("", &key)?, Some(current));
        assert_eq!(log.delivery(&writer, true)?.is_some(), changed);
    }
    Ok(())
}

// Synthetic a50b3e0 journal. The stock copy joined a two-page PDF
// before a rename and a new typed column arrived in one save. v0.3.18
// installed the rename, held its first annotation and finished the delivery.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn previously_held_page_reaches_stock_without_another_save() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let root = &live.path().canonicalize()?;
    let (_, _, stock) = test_stock(tmp.path(), root)?;
    let dir = tmp.path().join("journal");
    fs::create_dir(&dir)?;
    let fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../revisions/tests/fixtures/held-v0318");
    for name in ["journal.v3", "saves.v3"] {
        fs::copy(fixture.join(name), dir.join(name))?;
    }
    let open = || Journal::open(&dir, Vault::new(&[61; 16], &[62; 32]).unwrap());
    let writer = "77".repeat(16);
    let key = format!("{PAGE}/ink");
    let raw = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/format-origin.rm"
    ));
    let log = open()?;
    let before = log.inventory();
    let versions = log.log().versions();
    assert_eq!(versions.len(), 2);
    assert!(log.fully_confirmed() && log.pending_keys().is_empty());
    assert!(log.delivery(&writer, true)?.is_none());
    assert!(log.verify_entry("", &key, raw)?);
    let local = log.head(&writer).unwrap();
    assert!(log.read(&local, &key)?.is_none());
    fs::create_dir(root.join(DOC))?;
    for name in ["content", "metadata"] {
        fs::write(
            root.join(format!("{DOC}.{name}")),
            log.read(&local, name)?.unwrap(),
        )?;
    }
    let file = root.join(DOC).join(format!("{PAGE}.rm"));
    fs::write(root.join(format!("{DOC}.pdf")), pdf::source_pdf(2, 610))?;
    let sibling = root.join(DOC).join(format!("{OTHER}.rm"));
    let other = weft_revisions::ink::empty_page(OTHER).unwrap();
    assert!(log.verify_entry(&local, &format!("{OTHER}/ink"), &other)?);
    fs::write(&sibling, &other)?;
    let mut book = Notebook {
        document: DOC.into(),
        library: "3d".repeat(16),
        kind: Some("pdf".into()),
        journal: Arc::new(Mutex::new(log)),
        relay: None,
        stamps: Files::new(),
        indexed: None,
    };
    let local = Local {
        state: &stock,
        stock: Some(&|| true),
        writer: Some(&writer),
        wake: &tokio::sync::Notify::new(),
        deliver: true,
    };
    assert!(
        book.update(local).await?,
        "the held page never reached stock"
    );
    assert_eq!(fs::read(&file)?, raw);
    assert_eq!(fs::read(&sibling)?, other);
    assert!(!book.update(local).await?);
    drop(book);
    let log = open()?;
    assert_eq!(log.inventory().tag, before.tag);
    assert_eq!(log.log().versions(), versions);
    assert!(log.verify_entry(&log.head(&writer).unwrap(), &key, raw)?);
    assert!(!log.needs_install(&writer));
    Ok(())
}
