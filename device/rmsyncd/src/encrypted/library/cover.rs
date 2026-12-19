//! Only Xochitl's rendered cover is eligible. This cache has no bearing on
//! edit history, upload progress or the Free window.
use super::*;
use crate::{
    native_capture::{check_directory_path, directory, optional_directory},
    store::{read_stable, Store},
};
use std::sync::atomic::Ordering::Acquire;
use std::time::Instant;
use weft_revisions::{
    catalogue::{document_order, valid_image},
    Kind,
};

const LIMIT: u64 = 4 << 20;
const RETRY: Duration = Duration::from_secs(60);
const RECHECK: Duration = Duration::from_secs(60 * 60);

fn selected(content: &serde_json::Value, meta: &serde_json::Value) -> Option<String> {
    let order = document_order(content)?;
    let index = match content.get("coverPageNumber") {
        Some(n) if n != -1 => n.as_u64()?,
        _ if content["formatVersion"] == 2 => {
            if let Some(page) = order
                .iter()
                .find(|id| content["cPages"]["lastOpened"]["value"] == **id)
            {
                return Some(page.clone());
            }
            0
        }
        _ => meta["lastOpenedPage"].as_u64().unwrap_or(0),
    };
    order
        .get(usize::try_from(index).ok()?)
        .or_else(|| order.first())
        .cloned()
}

pub(super) struct Seen {
    page: String,
    content: FileStamp,
    metadata: FileStamp,
    image: FileStamp,
    check_receipt: Instant,
}

impl Seen {
    // Leave a retry scheduled until the relay confirms presence or accepts
    // a repair. A busy transfer or directory change can end the batch early.
    fn probe(&mut self, now: Instant) -> bool {
        if now < self.check_receipt {
            return false;
        }
        self.check_receipt = now + RETRY;
        true
    }

    fn needs_repair(
        &mut self,
        now: Instant,
        scope: &str,
        missing: &io::Result<Vec<String>>,
    ) -> bool {
        let Ok(ids) = missing else {
            return false;
        };
        if ids.iter().any(|id| id == scope) {
            return true;
        }
        self.check_receipt = now + RECHECK;
        false
    }
}

fn stamp(file: &File) -> io::Result<FileStamp> {
    FileStamp::from_metadata(&file.metadata()?).ok_or_else(invalid)
}

struct Upload {
    seen: Seen,
    tip: String,
    hash: String,
    sealed: Vec<u8>,
    repair: bool,
}

struct Job {
    doc: String,
    key: Book,
    log: Arc<Mutex<Journal>>,
    signal: Arc<relay::Signal>,
    seen: Arc<Mutex<Option<Seen>>>,
}

impl Job {
    fn current(&self, store: &Store) -> bool {
        self.signal.ready()
            && !self.signal.paused()
            && self.signal.recording.load(Acquire)
            && !self.signal.held.load(Acquire)
            && matches!(store.hidden(&self.doc), Ok(false))
    }

    fn prepare(&self, store: &Store, missing: bool) -> io::Result<Option<Upload>> {
        let root = &store.xochitl_dir;
        let base = directory(root)?;
        let name = format!("{}.thumbnails", self.doc);
        let Some(thumbs) = optional_directory(&base, name.as_ref())? else {
            return Ok(None);
        };
        let file = |ext| regular_file(&base, format!("{}.{ext}", self.doc).as_ref(), LIMIT);
        let image = |id: &str| regular_file(&thumbs, format!("{id}.png").as_ref(), LIMIT);
        let content = file("content")?;
        let metadata = file("metadata")?;
        let cs = stamp(&content)?;
        let ms = stamp(&metadata)?;
        if let Some(old) = self.seen.lock().unwrap().as_ref() {
            if !missing
                && old.content == cs
                && old.metadata == ms
                && old.image == stamp(&image(&old.page)?)?
            {
                return Ok(None);
            }
        }
        if !self.current(store) {
            return Err(invalid());
        }
        let body = read_stable(&content, LIMIT, Some(&cs))?;
        let meta = read_stable(&metadata, LIMIT, Some(&ms))?;
        let page = selected(
            &serde_json::from_slice(&body)?,
            &serde_json::from_slice(&meta)?,
        )
        .ok_or_else(invalid)?;
        let png = image(&page)?;
        let mut seen = Seen {
            page,
            content: cs,
            metadata: ms,
            image: stamp(&png)?,
            check_receipt: Instant::now() + RECHECK,
        };
        let bytes = read_stable(&png, LIMIT, Some(&seen.image))?;
        if !valid_image("cover.png", &bytes) {
            return Err(invalid());
        }
        let hash = Vault::id(&bytes);
        let (tip, repair) = {
            let log = self.log.try_lock().map_err(|_| invalid())?;
            let h = &*log;
            let scope = &self.key.library;
            let tip = h.live_head(scope).ok_or_else(invalid)?;
            if !h.is_confirmed(&tip)
                || !h.live_contains(scope, &self.key.revision)
                || !h.pending_keys().is_empty()
                || !log.matches_entry(&tip, "content", &body)
                || !log.matches_entry(&tip, "metadata", &meta)
            {
                return Err(invalid());
            }
            let cached = !log.begin_cover(&hash)?;
            if cached && !missing {
                let mut old = self.seen.lock().unwrap();
                seen.check_receipt = old.as_ref().map_or_else(Instant::now, |s| s.check_receipt);
                *old = Some(seen);
                return Ok(None);
            }
            (tip, cached)
        };
        let sealed = Vault::from_hex(&self.key.library, &self.key.key)
            .and_then(|v| v.seal(Kind::Cover, &bytes))
            .map_err(io::Error::other)?;
        if !self.current(store)
            || stamp(&file("content")?)? != seen.content
            || stamp(&file("metadata")?)? != seen.metadata
            || stamp(&image(&seen.page)?)? != seen.image
        {
            return Err(invalid());
        }
        check_directory_path(&base, root)?;
        check_directory_path(&thumbs, &root.join(name))?;
        Ok(Some(Upload {
            seen,
            tip,
            hash,
            sealed,
            repair,
        }))
    }
}

#[derive(Default)]
pub(super) struct Scan {
    next: usize,
    job: Option<tokio::task::JoinHandle<()>>,
}

impl Directory {
    pub(super) fn scan_covers(
        &mut self,
        live: Vec<String>,
        sync: &Arc<relay::Connection>,
        store: &Store,
        registry: &Registry,
    ) {
        if live.is_empty()
            || self.covers.job.as_ref().is_some_and(|j| !j.is_finished())
            || relay::TRANSFERS.available_permits() == 0
        {
            return;
        }
        let clients = registry.lock().unwrap();
        let Some((scope, root)) = clients.get("") else {
            return;
        };
        let directory = scope.clone();
        let root = root.clone();
        let listed = root.directory.lock().unwrap().clone();
        let mut jobs = vec![];
        // One background request at a time. Walk the library in bounded
        // batches and leave the normal edit transfer slots free.
        for _ in 0..live.len().min(48) {
            let doc = &live[self.covers.next % live.len()];
            self.covers.next = (self.covers.next + 1) % live.len();
            let Some(Some(book)) = self.opened.get(doc) else {
                continue;
            };
            let Some((scope, signal)) = clients.get(doc) else {
                continue;
            };
            if *scope != book.key.library
                || !self.window.available(scope)
                || book.stock_state == StockState::Unresolved
                || self.hidden.contains(doc)
            {
                continue;
            }
            jobs.push(Job {
                doc: doc.clone(),
                key: book.key.clone(),
                log: book.journal.clone(),
                signal: signal.clone(),
                seen: book.cover.clone(),
            });
        }
        if jobs.is_empty() {
            return;
        }
        let sync = sync.clone();
        let store = store.clone();
        self.covers.job = Some(tokio::spawn(async move {
            // Recheck durable receipts after reconnect and occasionally on
            // existing wakeups: a restore can omit the optional preview.
            let now = Instant::now();
            let mut scopes = Vec::new();
            for item in &jobs {
                let due = {
                    let mut seen = item.seen.lock().unwrap();
                    seen.as_mut().is_some_and(|s| s.probe(now))
                };
                if due && tokio::task::block_in_place(|| item.current(&store)) {
                    scopes.push(item.key.library.clone());
                }
            }
            scopes.sort_unstable();
            let missing = sync.missing_covers(&directory, &scopes).await;
            for item in jobs {
                if *root.directory.lock().unwrap() != listed {
                    break;
                }
                if relay::TRANSFERS.available_permits() == 0 {
                    break;
                }
                let scope = &item.key.library;
                let repair_missing = scopes.contains(scope) && {
                    let mut seen = item.seen.lock().unwrap();
                    seen.as_mut()
                        .is_some_and(|s| s.needs_repair(now, scope, &missing))
                };
                let Ok(Some(Upload {
                    seen,
                    tip,
                    hash,
                    sealed,
                    repair,
                })) = tokio::task::block_in_place(|| item.prepare(&store, repair_missing))
                else {
                    continue;
                };
                if *root.directory.lock().unwrap() != listed {
                    break;
                }
                if sync
                    .put_cover(&item.key.library, &tip, &listed, sealed, repair)
                    .await
                    .is_err()
                {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    continue;
                }
                *item.seen.lock().unwrap() = Some(seen);
                if let Ok(log) = item.log.try_lock() {
                    let _ = log.remember_cover(&hash);
                }
            }
        }));
    }
}

#[test]
fn receipt_retries_after_failure_or_busy_transfer_and_rechecks_after_restore() -> io::Result<()> {
    let file = tempfile::tempfile()?;
    let now = Instant::now();
    let mut seen = Seen {
        page: String::new(),
        content: stamp(&file)?,
        metadata: stamp(&file)?,
        image: stamp(&file)?,
        check_receipt: now,
    };
    let scope = "ab".repeat(16);
    assert!(seen.probe(now));
    assert!(!seen.needs_repair(now, &scope, &Err(io::ErrorKind::TimedOut.into())));
    assert!(!seen.probe(now + RETRY / 2));
    let retry = now + RETRY;
    assert!(seen.probe(retry));
    // Transfers became busy after the query. No response was applied.
    assert!(!seen.probe(retry));
    let next = retry + RETRY;
    assert!(seen.probe(next));
    assert!(!seen.needs_repair(next, &scope, &Ok(vec![])));
    assert!(!seen.probe(next + RETRY));
    let restored = next + RECHECK;
    assert!(seen.probe(restored));
    assert!(seen.needs_repair(restored, &scope, &Ok(vec![scope.clone()])));
    // A refused upload leaves another bounded opportunity for repair.
    assert!(!seen.probe(restored));
    assert!(seen.probe(restored + RETRY));
    Ok(())
}

#[test]
fn selection_uses_visible_pages_and_respects_the_cover_preference() {
    use serde_json::json;
    let [a, b, c] = [1, 2, 3].map(|n| format!("{n:08}-1111-4111-8111-111111111111"));
    let meta = json!({"lastOpenedPage":1});
    let mut doc = json!({"fileType":"notebook","formatVersion":2,"cPages":{"pages":[
        {"id":a,"deleted":{"value":1}},{"id":b,"idx":{"value":"aa"}},{"id":c,"idx":{"value":"ab"}}
    ],"lastOpened":{"value":c}}});
    assert_eq!(selected(&doc, &meta), Some(c.clone()));
    doc["coverPageNumber"] = json!(0);
    assert_eq!(selected(&doc, &meta), Some(b.clone()));
    doc["coverPageNumber"] = json!(-1);
    doc["cPages"]["lastOpened"]["value"] = json!(a);
    assert_eq!(selected(&doc, &meta), Some(b.clone()));
    assert_eq!(
        selected(&json!({"fileType":"pdf","pages":[b,c]}), &meta),
        Some(c)
    );
}
