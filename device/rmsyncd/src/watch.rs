//! Xochitl saves through temporary files. Wake the affected notebook once
//! per burst. The writer rechecks the complete save before publishing it.
use crate::server::AppState;
use notify::{Event, EventKind, RecursiveMode, Watcher};
use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;
use tokio::time::{sleep_until, Instant};
use weft_revisions::catalogue::uuid;

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub enum Change {
    Book(String),
    Directory,
    Rescan,
}

pub fn start(state: &AppState) -> notify::Result<notify::RecommendedWatcher> {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let root = state.store.xochitl_dir.canonicalize()?;
    let watched = root.clone();
    let store = state.store.clone();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
        let Some(event) = res.ok().filter(|e| !e.need_rescan()) else {
            let _ = tx.send(Change::Rescan);
            return;
        };
        if matches!(event.kind, EventKind::Access(_)) {
            return;
        }
        for path in event.paths {
            if let Some(change) = changed(&watched, &path) {
                if let Change::Book(doc) = &change {
                    // Always queue the inventory scan below. Only a proven
                    // echo may skip extending the native writer quiet gate.
                    // Inotify can report two writes in the same timestamp
                    // tick. Publication uses a rename (or a new link), so
                    // in-place writes must always extend the quiet period.
                    let publish = !cfg!(target_os = "linux")
                        || matches!(
                            event.kind,
                            EventKind::Create(_)
                                | EventKind::Modify(notify::event::ModifyKind::Name(_))
                        );
                    if !publish
                        || !path
                            .strip_prefix(&watched)
                            .is_ok_and(|name| store.installed_page_event(name))
                    {
                        store.native_write(doc);
                    }
                }
                if path.extension().is_some_and(|ext| ext == "metadata") {
                    let _ = tx.send(Change::Directory);
                }
                let _ = tx.send(change);
            }
        }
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
