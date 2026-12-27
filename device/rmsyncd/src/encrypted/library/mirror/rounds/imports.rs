// Two new one-page downloads with ink from separate cuts of the recording.
use super::*;

const IDS: [(&str, &str); 2] = [
    (
        "80000000-1111-4222-a333-444444444444",
        "90000000-1111-4222-a333-444444444444",
    ),
    (
        "a0000000-1111-4222-a333-444444444444",
        "b0000000-1111-4222-a333-444444444444",
    ),
];

pub(super) fn arrive(root: &Path) -> io::Result<()> {
    for (i, (doc, page)) in IDS.into_iter().enumerate() {
        fs::create_dir(root.join(doc))?;
        fs::write(
            root.join(format!("{doc}.metadata")),
            format!(r#"{{"type":"DocumentType","parent":"","visibleName":"Import {i}"}}"#),
        )?;
        fs::write(
            root.join(format!("{doc}.content")),
            format!(
                r#"{{"fileType":"pdf","formatVersion":1,"originalPageCount":1,"pageCount":1,"pages":["{page}"],"redirectionPageMap":[0],"coverPageNumber":0}}"#
            ),
        )?;
        fs::write(root.join(format!("{doc}.pdf")), pdf::source_pdf(1, 610 + i))?;
        fs::write(
            root.join(doc).join(format!("{page}.rm")),
            crate::encrypted::recordings()[11 + i],
        )?;
    }
    Ok(())
}

type Snapshot = Vec<(String, String, Files)>;

// Bind both registered identities to the files first captured during the hold.
pub(super) fn snapshot(dir: &Directory, state: &AppState) -> io::Result<Snapshot> {
    if !state.store.stock_owns_index {
        assert_eq!(
            documents(&state.store.xochitl_dir)?.books.len(),
            1 + IDS.len()
        );
    }
    let mut snapshots = vec![];
    for (i, (doc, page)) in IDS.into_iter().enumerate() {
        let (scope, journal) = if let Some(p) = dir.local.books.get(doc) {
            assert!(p.stock && state.store.stock_owns_index);
            (&p.library, p.log.as_ref().unwrap())
        } else {
            let b = dir.opened[doc].as_ref().unwrap();
            (&b.key.library, &b.journal)
        };
        let log = journal.lock().unwrap();
        let pin = log.initial().unwrap();
        assert_eq!(log.ids().len(), 1);
        assert!(log.matches_entry(pin, "document", doc.as_bytes()));
        let writer =
            relay::Relay::book_writer(&dir.relay.writer, scope, state.store.stock_owns_index);
        let tip = log.head(&writer).unwrap();
        let files = inventory(&state.store, doc)?;
        assert_eq!(files.len(), 4);
        assert!(log.matches_entry(pin, "pdf", &pdf::source_pdf(1, 610 + i)));
        assert!(log.matches_entry(
            pin,
            &format!("{page}/ink"),
            crate::encrypted::recordings()[11 + i]
        ));
        if !dir.local.books.contains_key(doc) {
            assert!(log.fully_confirmed() && !log.needs_install(&writer));
        }
        for key in ["pdf", "metadata", "content", &format!("{page}/ink")] {
            let bytes = fs::read(&files[key].0)?;
            assert!(log.matches_entry(pin, key, &bytes));
            assert!(log.verify_entry(&tip, key, &bytes)?);
        }
        snapshots.push((scope.clone(), pin.to_owned(), files));
    }
    assert_ne!(snapshots[0].0, snapshots[1].0);
    Ok(snapshots)
}

// Model only the acknowledgement, then use the normal registration and
// editor workers to reopen their journals and install the two downloads.
pub(super) fn confirm(dir: &Directory, added: &[Entry]) -> io::Result<()> {
    assert_eq!(added.len(), IDS.len());
    for (doc, _) in IDS {
        let entry = added.iter().find(|e| e.document == doc).unwrap();
        let key = entry.book.as_ref().unwrap();
        let p = &dir.local.books[doc];
        assert_eq!(key.library, p.library);
        let mut log = p.log.as_ref().unwrap().lock().unwrap();
        assert_eq!(log.initial(), Some(key.revision.as_str()));
        let inventory = log.inventory();
        log.confirm(&inventory)?;
    }
    Ok(())
}

pub(super) async fn follow(
    dir: &mut Directory,
    added: &mut [Entry],
    sync: &Arc<relay::Connection>,
    state: &AppState,
    registry: &Registry,
) -> io::Result<()> {
    // Unsurveyed local registrations pause their own network workers.
    assert!(dir.window.may_defer());
    let root = relay::Signal::new(&dir.journal.lock().unwrap());
    registry
        .lock()
        .unwrap()
        .insert(String::new(), (dir.library.clone(), root.clone()));
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            dir.follow(added, sync, state, registry, false).await?;
            dir.opening.finish();
            if dir.opening.jobs.is_empty() {
                break;
            }
            dir.opening.ready(|| None).await;
        }
        assert!(dir.local.books.is_empty());
        if dir.dirty {
            dir.persist_enrollment()?;
        }
        for (doc, _) in IDS {
            let signal = registry.lock().unwrap()[doc].1.clone();
            assert!(signal.paused());
            while !signal.recording.load(Ordering::Acquire) {
                root.received.notified().await;
            }
        }
        Ok::<_, io::Error>(())
    })
    .await?
}

pub(super) async fn stop(dir: &mut Directory) {
    for (doc, _) in IDS {
        let open = dir.opened.get_mut(doc).unwrap().as_mut().unwrap();
        let task = open.task.take().unwrap();
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
    }
}
