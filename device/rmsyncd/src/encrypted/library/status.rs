//! First sync includes discovery and registration, not just local recording.
//! The relay receives a fixed-width encrypted count with no document IDs.
use super::*;
use std::time::Instant;
use tokio::sync::watch;

#[derive(Clone, Copy, Debug, PartialEq)]
struct Counts {
    scanned: u32,
    pending: u32,
    oversized: bool,
    checking: bool,
}

pub(super) struct Reports {
    vault: Vault,
    latest: watch::Sender<Option<Counts>>,
}

impl Reports {
    pub(super) fn new(vault: Vault) -> Self {
        Self {
            vault,
            latest: watch::channel(None).0,
        }
    }

    pub(super) fn checking(&self) {
        self.latest.send_replace(None);
    }

    // Coalesce busy imports. Only a fresh directory pass can renew a
    // heartbeat. A stalled scan must not advertise an old success forever.
    pub(super) fn start(&self, scope: &str, sync: Arc<relay::Connection>) {
        let vault = self.vault.clone();
        let scope = scope.to_owned();
        let mut reports = self.latest.subscribe();
        tokio::spawn(async move {
            let mut last: Option<(Option<Counts>, Instant)> = None;
            loop {
                let next = *reports.borrow_and_update();
                if last.is_none_or(|(prior, at)| {
                    prior != next || at.elapsed() >= Duration::from_secs(60)
                }) {
                    let mut body = [0u8; 9];
                    if let Some(counts) = next {
                        body[0] = if counts.oversized {
                            2
                        } else {
                            u8::from(!counts.checking)
                        };
                        body[1..5].copy_from_slice(&counts.scanned.to_be_bytes());
                        body[5..].copy_from_slice(&counts.pending.to_be_bytes());
                    }
                    let sent = match vault.seal(weft_revisions::Kind::TabletStatus, &body) {
                        Ok(sealed) => sync.put_status(&scope, sealed).await.is_ok(),
                        Err(_) => false,
                    };
                    last = Some((next, Instant::now()));
                    // This task never holds a transfer slot or delays sync.
                    tokio::time::sleep(Duration::from_secs(if sent { 3 } else { 60 })).await;
                }
                if reports.changed().await.is_err() {
                    return;
                }
            }
        });
    }
}

impl Directory {
    pub(super) fn report_status(&self, entries: &[Entry], publishing: bool) {
        let progress = self.offline.0.lock().unwrap();
        if !progress.scanned {
            // An oversized stock file can prevent a complete inventory.
            // Report the cause without claiming a total for the library.
            let blocked = progress
                .skipped
                .iter()
                .any(|s| s.values().any(|&large| large));
            self.status.latest.send_replace(blocked.then_some(Counts {
                scanned: 0,
                pending: 0,
                oversized: true,
                checking: true,
            }));
            return;
        }
        // Count the union. A missing source may appear in both locations
        // and may already have a writer waiting for a first upload.
        let mut pending: BTreeSet<_> = progress.skipped.iter().flat_map(|s| s.keys()).collect();
        pending.extend(
            self.incomplete[1]
                .keys()
                .filter(|doc| !self.hidden.contains(*doc)),
        );
        for (doc, book) in &self.local.books {
            if book.joined.is_none()
                && !self.hidden.contains(doc)
                && !(book.stock && self.trash[1].contains_key(doc))
            {
                pending.insert(doc);
            }
        }
        let mut confirmed = 0;
        for entry in entries {
            let Some(key) = &entry.book else { continue };
            let doc = &entry.document;
            let writer = progress.writers.get(doc);
            // A failed private capture has a placeholder writer. An absent
            // writer alone never proves either exclusion or completion.
            if self.no_install.contains(doc)
                || self.window.tablet_only(&key.library)
                || (self.hidden.contains(doc) && writer.is_none())
            {
                pending.remove(doc);
                continue;
            }
            if pending.contains(doc) {
                continue;
            }
            if let (Some(Some(book)), Some(signal)) =
                (self.opened.get(doc), writer.and_then(|w| w.upgrade()))
            {
                if !book.stock_pending
                    && book
                        .journal
                        .try_lock()
                        .is_ok_and(|log| signal.caught_up(&log))
                {
                    confirmed += 1;
                    continue;
                }
            }
            pending.insert(doc);
        }
        if pending.is_empty() && (publishing || self.local.waiting() || !self.renewing.is_empty()) {
            return self.status.checking();
        }
        // Only report a size refusal for a file included in these counts.
        let oversized = pending.iter().any(|&doc| {
            progress.skipped.iter().any(|s| s.get(doc) == Some(&true))
                || progress
                    .writers
                    .get(doc)
                    .and_then(|writer| writer.upgrade())
                    .is_some_and(|s| s.oversized.load(std::sync::atomic::Ordering::Acquire))
        });
        let pending = pending.len() as u32;
        self.status.latest.send_replace(Some(Counts {
            scanned: confirmed + pending,
            pending,
            oversized,
            // Completed local captures can be shown during paired discovery.
            // Never claim a final count before the stock scan succeeds.
            checking: progress.stock_pending,
        }));
    }
}
