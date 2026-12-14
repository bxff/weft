//! Xochitl saves through temporary files. Wake the affected notebook once
//! per burst. The writer rechecks the complete save before publishing it.
use crate::server::AppState;
use crate::store::valid_asset_filename;
use notify::{Event, EventKind, RecursiveMode, Watcher};
use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;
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
            let delay = tokio::time::sleep(Duration::from_millis(250));
            tokio::pin!(delay);
            loop {
                tokio::select! {
                    _ = &mut delay => break,
                    Some(next) = rx.recv() => { batch.insert(next); }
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
    let head = parts.next()?.to_str()?;
    let Some(next) = parts.next() else {
        let (doc, ext) = head.rsplit_once('.')?;
        return (uuid(doc) && matches!(ext, "metadata" | "content" | "pagedata" | "pdf" | "epub"))
            .then(|| Change::Book(doc.into()));
    };
    let next = next.to_str()?;
    if let Some(image) = parts.next() {
        return (uuid(head)
            && uuid(next)
            && valid_asset_filename(image.to_str()?)
            && parts.next().is_none())
        .then(|| Change::Book(head.into()));
    }
    if head.strip_suffix(".thumbnails").is_some_and(uuid)
        && next.strip_suffix(".png").is_some_and(uuid)
    {
        return Some(Change::Directory);
    }
    (uuid(head) && next.strip_suffix(".rm").is_some_and(uuid)).then(|| Change::Book(head.into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_native_files_wake_a_writer() {
        let root = Path::new("/store");
        let check = |rel: String| changed(root, &root.join(rel));
        let doc = "11111111-1111-4111-a111-111111111111";
        let page = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
        for file in [
            format!("{doc}/{page}.rm"),
            format!("{doc}/{page}/image.jpg"),
            format!("{doc}.pdf"),
            format!("{doc}.metadata"),
        ] {
            assert_eq!(check(file), Some(Change::Book(doc.into())));
        }
        assert_eq!(
            check(format!("{doc}.thumbnails/{page}.png")),
            Some(Change::Directory)
        );
        for file in [
            format!("{doc}/.weft-tmp-{page}.rm"),
            format!("{doc}/notes.rm"),
            format!("{doc}/{page}X.rm"),
            format!("invalid/{page}.rm"),
            format!("{doc}/sub/{page}.rm"),
            format!("{doc}/{page}.json"),
            format!("{page}.rm"),
        ] {
            assert_eq!(check(file), None);
        }
    }
}
