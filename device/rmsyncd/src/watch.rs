//! Xochitl replaces pages by rename. Wake that notebook on the replacement
//! and batch other changes. The writer always rechecks the complete save.
use crate::native_capture::{directory, regular_file, MAX_PAGE_BYTES};
use crate::server::AppState;
use crate::store::Store;
use notify::event::{ModifyKind, RenameMode};
use notify::{Event, EventKind, RecursiveMode, Watcher};
use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;
use tokio::sync::{broadcast, mpsc};
use tokio::time::{sleep_until, Instant};
use weft_revisions::catalogue::uuid;

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub enum Change {
    Book(String),
    Directory,
    Rescan,
}

pub fn start(state: &AppState) -> notify::Result<notify::RecommendedWatcher> {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let root = state.store.xochitl_dir.canonicalize()?;
    let watched = root.clone();
    let store = state.store.clone();
    let ready = state.events.clone();
    let mut watcher = notify::recommended_watcher(move |res| {
        observe(&store, &watched, &tx, &ready, res);
    })?;
    watcher.watch(&root, RecursiveMode::Recursive)?;
    let events = state.events.clone();
    tokio::spawn(async move {
        while let Some(first) = rx.recv().await {
            let mut batch = HashSet::from([first]);
            // Let a short save settle. A busy stylus extends that window
            // only up to the bound, so sustained writing is still captured.
            let limit = Instant::now() + Duration::from_secs(1);
            let quiet = || (Instant::now() + Duration::from_millis(120)).min(limit);
            let delay = sleep_until(quiet());
            tokio::pin!(delay);
            loop {
                tokio::select! {
                    biased;
                    _ = &mut delay => break,
                    Some(next) = rx.recv() => {
                        batch.insert(next);
                        delay.as_mut().reset(quiet());
                    }
                }
            }
            for change in batch {
                let _ = events.send(change);
            }
        }
    });
    Ok(watcher)
}

fn observe(
    store: &Store,
    root: &Path,
    tx: &mpsc::UnboundedSender<Change>,
    ready: &broadcast::Sender<Change>,
    res: notify::Result<Event>,
) {
    let Some(event) = res.ok().filter(|e| !e.need_rescan()) else {
        let _ = tx.send(Change::Rescan);
        return;
    };
    if matches!(event.kind, EventKind::Access(_)) {
        return;
    }
    for path in event.paths {
        if let Some(change) = changed(root, &path) {
            if let Change::Book(doc) = &change {
                // Only a proven echo may skip the native writer quiet gate.
                // Inotify can report two writes in the same timestamp
                // tick. Publication uses a rename (or a new link), so
                // in-place writes must always extend the quiet period.
                let publish = !cfg!(target_os = "linux")
                    || matches!(
                        event.kind,
                        EventKind::Create(_)
                            | EventKind::Modify(ModifyKind::Name(
                                RenameMode::To | RenameMode::Both
                            ))
                    );
                if !publish
                    || !path
                        .strip_prefix(root)
                        .is_ok_and(|name| store.published_event(name))
                {
                    store.native_write(doc);
                    // This only prompts a capture. It never clears the
                    // quiet period protecting a pen save from an install.
                    if replaced_page(event.kind, root, &path) && ready.send(change.clone()).is_ok()
                    {
                        continue;
                    }
                }
            }
            if path.extension().is_some_and(|ext| ext == "metadata") {
                let _ = tx.send(Change::Directory);
            }
            let _ = tx.send(change);
        }
    }
}

fn replaced_page(kind: EventKind, root: &Path, path: &Path) -> bool {
    match kind {
        // Inotify emits To, then possibly Both for the same move.
        EventKind::Modify(ModifyKind::Name(RenameMode::To)) => {}
        // FSEvents reports unpaired renames. Require the destination to exist.
        #[cfg(target_os = "macos")]
        EventKind::Modify(ModifyKind::Name(RenameMode::Any)) => {}
        _ => return false,
    }
    // changed() already checked the document UUID. Only direct page files
    // are replacements. Assets, staging paths and subdirectories still settle.
    let Some(book) = path.parent().filter(|p| p.parent() == Some(root)) else {
        return false;
    };
    let Some(name) = path.file_name() else {
        return false;
    };
    name.to_str()
        .and_then(|s| s.strip_suffix(".rm"))
        .is_some_and(uuid)
        && directory(book)
            .and_then(|dir| regular_file(&dir, name, MAX_PAGE_BYTES))
            .is_ok()
}

fn changed(root: &Path, path: &Path) -> Option<Change> {
    let mut parts = path.strip_prefix(root).ok()?.iter();
    // Classify even an invalid suffix by its ASCII document prefix.
    // The inventory then surfaces the bad native name as a pending error.
    let name = parts.next()?.to_string_lossy();
    let head = name.as_ref();
    let Some(next) = parts.next() else {
        // A populated notebook folder can arrive by a single rename. The
        // watcher need not receive a separate event for each file below it.
        if uuid(head) {
            return Some(Change::Book(head.into()));
        }
        let (doc, ext) = head.split_once('.')?;
        if !uuid(doc) {
            return None;
        }
        return match ext {
            "tombstone" | "cloudarchive" => Some(Change::Directory),
            "thumbnails" => None,
            _ => Some(Change::Book(doc.into())),
        };
    };
    let next = next.to_string_lossy();
    // Unknown nested resources have the same durability requirements as
    // native ink. Ignore only this daemon's own unpublished staging names.
    (uuid(head)
        && !next.starts_with(".weft-")
        && !parts.any(|part| part.as_encoded_bytes().starts_with(b".weft-")))
    .then(|| Change::Book(head.into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const BOOK: &str = "11111111-1111-4111-a111-111111111111";
    const PAGE: &str = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa.rm";
    const OTHER: &str = "22222222-2222-4222-a222-222222222222";

    fn rename(mode: RenameMode, path: &Path) -> Event {
        Event::new(EventKind::Modify(ModifyKind::Name(mode))).add_path(path.into())
    }

    #[test]
    fn final_rename_wakes_the_page_even_during_an_unrelated_burst() {
        let dir = tempfile::tempdir().unwrap();
        let canonical = dir.path().canonicalize().unwrap();
        let root = canonical.as_path();
        let store = Store::new(root.into());
        let (batch, mut later) = mpsc::unbounded_channel();
        let (ready, mut now) = broadcast::channel(4);
        let post = |event| observe(&store, root, &batch, &ready, Ok(event));
        let book = root.join(BOOK);
        fs::create_dir(&book).unwrap();
        let page = book.join(PAGE);
        let temp = book.join("temporary.rm");
        fs::write(&page, b"before").unwrap();
        fs::write(&temp, b"after").unwrap();
        let noise = Event::new(EventKind::Modify(ModifyKind::Any))
            .add_path(root.join(OTHER).join("pending"));
        for _ in 0..128 {
            post(noise.clone());
        }
        fs::rename(&temp, &page).unwrap();
        post(rename(RenameMode::From, &temp));
        post(rename(RenameMode::To, &page));
        post(rename(RenameMode::Both, &temp).add_path(page));
        post(noise);
        assert_eq!(now.try_recv().unwrap(), Change::Book(BOOK.into()));
        assert!(now.try_recv().is_err());
        assert!(store.quiet_in(BOOK).is_some());
        assert_eq!(later.try_recv().unwrap(), Change::Book(OTHER.into()));
        #[cfg(target_os = "macos")]
        {
            post(rename(RenameMode::Any, &book.join(PAGE)));
            assert_eq!(now.try_recv().unwrap(), Change::Book(BOOK.into()));
        }
    }

    fn asset_event(first: bool) -> std::io::Result<()> {
        use notify::event::CreateKind;

        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let store = Store::new(root.clone());
        let (batch, mut later) = mpsc::unbounded_channel();
        let (ready, mut now) = broadcast::channel(4);
        let post = |event| observe(&store, &root, &batch, &ready, Ok(event));
        let page = PAGE.strip_suffix(".rm").unwrap();
        let name = format!("{OTHER}.png");
        let folder = root.join(BOOK).join(page);
        let file = folder.join(&name);
        fs::create_dir(root.join(BOOK))?;
        if !first {
            fs::create_dir(&folder)?;
        }
        let png = include_bytes!("../../../fixtures/test-photo.png");
        assert!(weft_revisions::catalogue::valid_image(&name, png));
        let _proof = store.write_asset_if(BOOK, page, &name, png, true, || Ok(()))?;
        store.certify_initial_asset(BOOK, page, &file)?;
        assert_eq!(fs::read(&file)?, png);

        // Isolate the folder notification from the child rename. Even a
        // duplicate echo should schedule capture without delaying reload.
        let published = if first { &folder } else { &file };
        if first {
            post(Event::new(EventKind::Create(CreateKind::Folder)).add_path(folder.clone()));
        }
        for mode in [RenameMode::To, RenameMode::Both] {
            post(rename(mode, published));
            store.check_quiet(BOOK)?;
            assert_eq!(later.try_recv().unwrap(), Change::Book(BOOK.into()));
        }
        assert!(now.try_recv().is_err());

        // A different directory or an identical PNG in a different inode
        // at the same path is a native event, even while the proof lives.
        let other = root.join("outside");
        if first {
            fs::rename(&folder, &other)?;
            fs::create_dir(&folder)?;
        } else {
            fs::write(&other, png)?;
            fs::rename(&other, &file)?;
        }
        post(rename(RenameMode::To, published));
        assert_eq!(
            store.check_quiet(BOOK).unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
        Ok(())
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_move_away_is_not_an_echo_even_if_the_same_folder_returns() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let store = Store::new(root.clone());
        let (batch, _later) = mpsc::unbounded_channel();
        let (ready, _now) = broadcast::channel(4);
        let page = PAGE.strip_suffix(".rm").unwrap();
        let folder = root.join(BOOK).join(page);
        fs::create_dir(root.join(BOOK))?;
        let _proof = store.publish_directory(&folder)?;
        let away = root.join("outside");
        fs::rename(&folder, &away)?;
        fs::write(
            away.join(format!("{OTHER}.png")),
            include_bytes!("../../../fixtures/test-photo.png"),
        )?;
        fs::rename(&away, &folder)?;
        assert!(store.published_event(folder.strip_prefix(&root).unwrap()));
        // The listener sees the move-out only after the move-back.
        observe(
            &store,
            &root,
            &batch,
            &ready,
            Ok(rename(RenameMode::From, &folder)),
        );
        assert!(store.quiet_in(BOOK).is_some());
        Ok(())
    }

    #[test]
    fn first_image_folder_does_not_defer_reload() -> std::io::Result<()> {
        asset_event(true)
    }

    #[test]
    fn image_rename_in_existing_folder_does_not_defer_reload() -> std::io::Result<()> {
        asset_event(false)
    }

    #[test]
    fn only_a_native_regular_page_destination_can_skip_settling() {
        use notify::event::{CreateKind, DataChange, Flag};
        let dir = tempfile::tempdir().unwrap();
        let canonical = dir.path().canonicalize().unwrap();
        let root = canonical.as_path();
        let store = Store::new(root.into());
        let (batch, mut later) = mpsc::unbounded_channel();
        let (ready, mut now) = broadcast::channel(8);
        let post = |event| observe(&store, root, &batch, &ready, Ok(event));
        let book = root.join(BOOK);
        let page = book.join(PAGE);
        fs::create_dir(&book).unwrap();
        store.publish_file(&page, b"ours", true, || Ok(())).unwrap();
        post(rename(RenameMode::To, &page));
        assert!(store.quiet_in(BOOK).is_none());
        assert_eq!(later.try_recv().unwrap(), Change::Book(BOOK.into()));
        post(rename(RenameMode::To, &page).set_flag(Flag::Rescan));
        assert_eq!(later.try_recv().unwrap(), Change::Rescan);
        fs::write(&page, b"partial native rewrite").unwrap();
        for kind in [
            EventKind::Create(CreateKind::File),
            EventKind::Modify(ModifyKind::Data(DataChange::Content)),
            EventKind::Modify(ModifyKind::Name(RenameMode::From)),
        ] {
            post(Event::new(kind).add_path(page.clone()));
            assert_eq!(later.try_recv().unwrap(), Change::Book(BOOK.into()));
        }
        assert!(store.quiet_in(BOOK).is_some());
        #[cfg(target_os = "linux")]
        post(rename(RenameMode::Any, &page));
        fs::create_dir(book.join("nested")).unwrap();
        for path in [
            book.join("nested").join(PAGE),
            book.join("temporary.rm"),
            root.join(format!("{BOOK}.metadata")),
        ] {
            fs::write(&path, b"other").unwrap();
            post(rename(RenameMode::To, &path));
        }
        fs::remove_file(&page).unwrap();
        post(rename(RenameMode::To, &page));
        fs::hard_link(book.join("temporary.rm"), &page).unwrap();
        post(rename(RenameMode::To, &page));
        fs::remove_file(&page).unwrap();
        std::os::unix::fs::symlink(book.join("temporary.rm"), &page).unwrap();
        post(rename(RenameMode::To, &page));
        std::os::unix::fs::symlink(book.join("nested"), root.join(OTHER)).unwrap();
        post(rename(RenameMode::To, &root.join(OTHER).join(PAGE)));
        assert!(now.try_recv().is_err());
        assert!(std::iter::from_fn(|| later.try_recv().ok()).any(|c| c == Change::Directory));
    }

    #[test]
    fn native_and_unrecognized_files_wake_only_the_affected_writer() {
        let root = Path::new("/store");
        let check = |rel: String| changed(root, &root.join(rel));
        let doc = "11111111-1111-4111-a111-111111111111";
        let page = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
        for file in [
            doc.to_string(),
            format!("{doc}/{page}.rm"),
            format!("{doc}/{page}/image.jpg"),
            format!("{doc}.pdf"),
            format!("{doc}.metadata"),
            format!("{doc}.lines"),
            format!("{doc}/notes.rm"),
            format!("{doc}/{page}X.rm"),
            format!("{doc}/sub/{page}.rm"),
            format!("{doc}/{page}.json"),
            format!("{doc}/{page}/attachments/photo.webp"),
        ] {
            assert_eq!(check(file), Some(Change::Book(doc.into())));
        }
        for suffix in ["tombstone", "cloudarchive"] {
            assert_eq!(check(format!("{doc}.{suffix}")), Some(Change::Directory));
        }
        for file in [
            format!("{doc}.thumbnails"),
            format!("{doc}.thumbnails/{page}.png"),
            format!("{doc}/.weft-tmp-{page}.rm"),
            format!("{doc}/{page}/.weft-retire-test.png"),
            format!("invalid/{page}.rm"),
            format!("{doc}.thumbnails/{page}.tmp"),
        ] {
            assert_eq!(check(file), None);
        }
    }
}
