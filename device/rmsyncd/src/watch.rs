//! Xochitl saves through a temporary file. Coalesce the resulting events
//! before notifying sync which notebook or page changed.

use notify::{Event, EventKind, RecursiveMode, Watcher};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
pub(crate) use weft_revisions::catalogue::uuid as is_uuid;

use crate::server::AppState;

const DEBOUNCE: Duration = Duration::from_millis(250);

pub fn start(state: AppState) -> notify::Result<notify::RecommendedWatcher> {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<PathBuf>();

    let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
        let Ok(event) = res else { return };
        if !matches!(
            event.kind,
            EventKind::Create(_) | EventKind::Modify(_) | EventKind::Any
        ) {
            return;
        }
        for path in event.paths {
            match path.extension().and_then(|e| e.to_str()) {
                Some("rm") | Some("metadata") | Some("content") => {
                    let _ = tx.send(path);
                }
                _ => {}
            }
        }
    })?;
    let root = state.store.xochitl_dir.canonicalize()?;
    watcher.watch(&root, RecursiveMode::Recursive)?;

    // One owner for the debounce map. Writes during a probe wait in rx.
    tokio::spawn(async move {
        let mut pending = HashMap::new();
        let mut tick = tokio::time::interval(Duration::from_millis(100));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                path = rx.recv() => {
                    let Some(path) = path else { return };
                    pending.insert(path, Instant::now());
                }
                _ = tick.tick(), if !pending.is_empty() => {
                    pending.retain(|path, stamp| {
                        if stamp.elapsed() < DEBOUNCE { return true; }
                        *stamp = Instant::now();
                        !emit_change(&state, &root, path)
                    });
                }
            }
        }
    });

    Ok(watcher)
}

/// Returns true when the event is fully handled (or permanently skippable);
/// false means a transient failure the debounce loop should retry.
fn emit_change(state: &AppState, root: &Path, path: &Path) -> bool {
    if path.parent() == Some(root) {
        if matches!(
            path.extension().and_then(|e| e.to_str()),
            Some("metadata" | "content")
        ) {
            if let Some(doc) = path
                .file_stem()
                .and_then(|s| s.to_str())
                .filter(|s| is_uuid(s))
            {
                let _ = state.events.send((doc.to_owned(), None));
            }
        }
        return true;
    }
    let Some((doc, page)) = doc_page_of(root, path) else {
        return true;
    };
    // existence probe only: the consumer (cloud.rs push loop) re-hashes the
    // file itself, so don't hash here.
    match std::fs::metadata(path) {
        Ok(_) => {}
        // page deleted: nothing to emit
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return true,
        // mid-rename / transient: retry
        Err(_) => return false,
    }
    let _ = state.events.send((doc, Some(page)));
    true
}

fn doc_page_of(root: &Path, path: &Path) -> Option<(String, String)> {
    let rel = path.strip_prefix(root).ok()?;
    let mut parts = rel.components();
    let doc = parts.next()?.as_os_str().to_str()?.to_string();
    let file = parts.next()?.as_os_str().to_str()?;
    if parts.next().is_some() {
        return None;
    }
    let page = file.strip_suffix(".rm")?.to_string();
    // real xochitl page files only: both ids must be UUIDs (rejects temp files)
    if !is_uuid(&doc) || !is_uuid(&page) {
        return None;
    }
    Some((doc, page))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOT: &str = "/store";

    fn dp(rel: &str) -> Option<(String, String)> {
        doc_page_of(Path::new(ROOT), &Path::new(ROOT).join(rel))
    }

    #[test]
    fn doc_page_of_accepts_only_uuid_pairs() {
        let doc = "11111111-1111-4111-a111-111111111111";
        let page = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
        assert_eq!(
            dp(&format!("{doc}/{page}.rm")),
            Some((doc.into(), page.into()))
        );

        // temp files and non-uuid names
        assert_eq!(dp(&format!("{doc}/.weft-tmp-{page}.rm")), None);
        assert_eq!(dp(&format!(".tmp/{page}.rm")), None);
        assert_eq!(dp(&format!("{doc}/notes.rm")), None);
        assert_eq!(dp(&format!("{doc}/{page}X.rm")), None); // 37 chars
        assert_eq!(dp("not-a-uuid/also-not.rm"), None);
        // wrong nesting / extension
        assert_eq!(dp(&format!("{doc}/sub/{page}.rm")), None);
        assert_eq!(dp(&format!("{doc}/{page}.json")), None);
        assert_eq!(dp(&format!("{page}.rm")), None);
    }
}
