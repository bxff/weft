//! First sync includes discovery and registration, not just local recording.
//! The relay receives a fixed-width encrypted count with no document IDs.
use super::*;
use std::time::Instant;
use tokio::sync::watch;

#[derive(Clone, Copy, Debug, PartialEq)]
struct Counts {
    scanned: u32,
    pending: u32,
    transferring: u32,
    paired: u32,
    oversized: bool,
    reader_update: bool,
    checking: bool,
}

impl Counts {
    fn encode(self, stalled: bool) -> [u8; 9] {
        // Extended progress shares the fixed encrypted envelope. Preserve
        // full-width legacy counts for large inventories and error reports.
        // The low nibble holds the phase, bits 4 and 5 the display.
        // Only signal the reason within this tablet's encrypted report.
        let flags = if self.reader_update && (self.pending > 0 || self.paired > 0) {
            0x40
        } else {
            0
        };
        let counts = [self.scanned, self.pending, self.transferring, self.paired];
        // A paired survey may stay incomplete indefinitely. Report a wait
        // only for files already known to be pending. An unknown total or
        // zero outstanding files must never look like a completed survey.
        let stalled = stalled && self.pending > 0 && self.transferring == 0;
        if !self.oversized
            && (!self.checking || stalled)
            && self.pending > 0
            && counts.iter().all(|&n| n <= u16::MAX as u32)
        {
            let mut body = [0; 9];
            body[0] = flags | if stalled { 6 } else { 5 };
            for (field, count) in body[1..].chunks_exact_mut(2).zip(counts) {
                field.copy_from_slice(&(count as u16).to_be_bytes());
            }
            return body;
        }
        // Preserve the legacy encrypted envelope. Only phase 3 repurposes
        // the pending count, after all Weft journals have receipts.
        let (phase, count) = if self.oversized {
            (2, self.pending)
        } else if self.checking && !stalled {
            (0, self.pending)
        } else if self.pending == 0 && self.paired > 0 {
            (3, self.paired)
        } else if stalled {
            (4, self.pending)
        } else {
            (1, self.pending)
        };
        let mut body = [0u8; 9];
        body[0] = flags | phase;
        body[1..5].copy_from_slice(&self.scanned.to_be_bytes());
        body[5..].copy_from_slice(&count.to_be_bytes());
        body
    }
}

// Read newest first. A busy stock sync can write thousands of unrelated
// lines between display transitions. Stop at the latest transition, even
// if the new state is unknown. Bound both the byte budget and wall time.
async fn screen(events: impl tokio::io::AsyncRead + Unpin) -> Option<u8> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
    let mut events = BufReader::new(events.take(4 * 1024 * 1024));
    let mut line = Vec::new();
    loop {
        line.clear();
        events.read_until(b'\n', &mut line).await.ok()?;
        if line.last() != Some(&b'\n') {
            return None;
        }
        let event = String::from_utf8_lossy(&line);
        if !event.contains("rm.batterymanager") {
            continue;
        }
        let Some((_, change)) = event.split_once("Changing display state from ") else {
            continue;
        };
        return match change
            .split_once(" to ")?
            .1
            .split(|c: char| !c.is_ascii_alphabetic())
            .next()?
        {
            "Normal" => Some(0x10),
            "LightSleep" | "DeepSleep" => Some(0x20),
            _ => None,
        };
    }
}

// A heartbeat proves connectivity, not screen state. Never reuse events
// across Xochitl restarts.
async fn display() -> u8 {
    if !cfg!(target_os = "linux") {
        return 0;
    }
    let query = async {
        let output = tokio::process::Command::new("/usr/bin/systemctl")
            .args(["show", "-p", "InvocationID", "--value", "xochitl.service"])
            .kill_on_drop(true)
            .output()
            .await
            .ok()?;
        let id = std::str::from_utf8(&output.stdout).ok()?.trim();
        if !output.status.success() || id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return None;
        }
        let mut journal = tokio::process::Command::new("/usr/bin/journalctl")
            .args([
                "-b",
                &format!("_SYSTEMD_INVOCATION_ID={id}"),
                "--since",
                "1 hour ago",
                "-r",
                "-o",
                "cat",
                "--no-pager",
            ])
            .kill_on_drop(true)
            .stdout(std::process::Stdio::piped())
            .spawn()
            .ok()?;
        screen(journal.stdout.take()?).await
    };
    tokio::time::timeout(Duration::from_secs(1), query)
        .await
        .ok()
        .flatten()
        .unwrap_or(0)
}

pub(super) struct Reports {
    vault: Vault,
    latest: watch::Sender<Option<Counts>>,
}

// Age only consecutive, unchanged samples. A new survey or a transfer
// resets the timer even if the pending file count happens to stay equal.
#[derive(Default)]
struct Progress(Option<(Counts, Instant)>);

impl Progress {
    fn encode(&mut self, next: Option<Counts>, now: Instant) -> [u8; 9] {
        let Some(counts) = next else {
            self.0 = None;
            return [0; 9];
        };
        let since = match self.0 {
            Some((previous, since)) if previous == counts => since,
            _ => now,
        };
        self.0 = Some((counts, since));
        counts.encode(now.duration_since(since) >= Duration::from_secs(120))
    }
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
            let mut progress = Progress::default();
            let mut display_sample = None;
            loop {
                let next = *reports.borrow_and_update();
                if last.is_none_or(|(prior, at)| {
                    prior != next || at.elapsed() >= Duration::from_secs(60)
                }) {
                    let mut body = progress.encode(next, Instant::now());
                    let state = match display_sample {
                        Some((state, at))
                            if Instant::now().duration_since(at) < Duration::from_secs(30) =>
                        {
                            state
                        }
                        _ => {
                            let state = display().await;
                            display_sample = Some((state, Instant::now()));
                            state
                        }
                    };
                    body[0] |= state;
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
        let progress = &mut *self.offline.0.lock().unwrap();
        progress.paired_pending = None;
        if !progress.scanned {
            // An oversized stock file can prevent a complete inventory.
            // Report the cause without claiming a total for the library.
            let blocked = progress
                .skipped
                .iter()
                .any(|s| s.values().any(|&large| large));
            self.status.latest.send_replace(blocked.then_some(Counts {
                scanned: 0,
                paired: 0,
                pending: 0,
                transferring: 0,
                oversized: true,
                reader_update: false,
                checking: true,
            }));
            return;
        }
        // Count the union. A missing source may appear in both locations
        // and may already have a writer waiting for a first upload.
        let mut pending: BTreeSet<_> = progress.skipped.iter().flat_map(|s| s.keys()).collect();
        let mut paired: BTreeSet<_> = self.incomplete[1]
            .keys()
            .filter(|doc| !self.hidden.contains(*doc))
            .collect();
        for (doc, book) in &self.local.books {
            if book.joined.is_none()
                && !self.hidden.contains(doc)
                && !(book.stock && self.trash[1].contains_key(doc))
            {
                pending.insert(doc);
            }
        }
        let mut confirmed = 0;
        let mut reader_update = false;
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
                paired.remove(doc);
                continue;
            }
            if let (Some(Some(book)), Some(signal)) =
                (self.opened.get(doc), writer.and_then(|w| w.upgrade()))
            {
                let queued = pending.contains(doc);
                let stock_waiting = book.stock_state != StockState::Clear;
                if stock_waiting && !queued {
                    paired.insert(doc);
                }
                let current = !queued && signal.sample(&book.journal);
                // Only an included, unconfirmed copy can raise a warning.
                // A worker can finish while this directory is being sampled.
                if !self.hidden.contains(doc) && !signal.hidden() && book.key.library == key.library
                {
                    reader_update |= stock_waiting && book.stock_reader_update
                        || !current
                            && signal
                                .reader_update
                                .load(std::sync::atomic::Ordering::Acquire);
                }
                if current {
                    confirmed += 1;
                    continue;
                }
            }
            pending.insert(doc);
        }
        // The local health report and encrypted heartbeat use the same union.
        progress.paired_pending = Some(paired.len());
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
        let transferring = pending
            .iter()
            .filter(|doc| {
                self.renewing
                    .get(**doc)
                    .is_some_and(|job| job.transferring())
                    || self
                        .local
                        .books
                        .get(**doc)
                        .and_then(|b| b.download.as_ref())
                        .is_some_and(|job| job.transferring())
                    || progress
                        .writers
                        .get(**doc)
                        .and_then(|w| w.upgrade())
                        .is_some_and(|s| s.transferring())
            })
            .count() as u32;
        let pending = pending.len() as u32;
        self.status.latest.send_replace(Some(Counts {
            scanned: confirmed + pending,
            transferring,
            paired: paired.len() as u32,
            pending,
            oversized,
            reader_update,
            // Completed local captures can be shown during paired discovery.
            // Never claim a final count before the stock scan succeeds.
            checking: progress.stock_pending,
        }));
    }
}

#[test]
fn report_separates_stock_waits_from_weft_and_preserves_error_precedence() {
    let mut c = Counts {
        scanned: 273,
        transferring: 0,
        pending: 0,
        paired: 16,
        oversized: false,
        reader_update: false,
        checking: false,
    };
    assert_eq!(c.encode(true), [3, 0, 0, 1, 17, 0, 0, 0, 16]);
    let update = |c| Counts {
        reader_update: true,
        ..c
    };
    assert_eq!(update(c).encode(true), [0x43, 0, 0, 1, 17, 0, 0, 0, 16]);
    assert_eq!(update(Counts { paired: 0, ..c }).encode(true)[0], 1);
    c.pending = 1;
    assert_eq!(c.encode(false), [5, 1, 17, 0, 1, 0, 0, 0, 16]);
    assert_eq!(c.encode(true)[0], 6);
    assert_eq!(update(c).encode(true), [0x46, 1, 17, 0, 1, 0, 0, 0, 16]);
    c.transferring = 1;
    assert_eq!(c.encode(false), [5, 1, 17, 0, 1, 0, 1, 0, 16]);
    c.checking = true;
    assert_eq!(c.encode(true)[0], 0);
    assert_eq!(update(c).encode(true)[0], 0x40);
    c.oversized = true;
    assert_eq!(c.encode(true)[0], 2);
    assert_eq!(update(c).encode(true)[0], 0x42);
}

#[tokio::test]
async fn screen_uses_the_latest_transition_even_after_a_busy_sync() {
    let sleep = "rm.batterymanager Changing display state from Normal to LightSleep\n";
    let wake = "rm.batterymanager Changing display state from LightSleep to Normal\x1b[0m\n";
    let noise = "unrelated\n".repeat(4000);
    assert_eq!(
        screen(format!("{noise}{wake}{sleep}").as_bytes()).await,
        Some(0x10)
    );
    assert_eq!(
        screen(format!("{sleep}{wake}").as_bytes()).await,
        Some(0x20)
    );
    let unknown = wake.replace("Normal", "Other");
    assert_eq!(screen(format!("{unknown}{sleep}").as_bytes()).await, None);
    assert_eq!(screen(noise.as_bytes()).await, None);
    let beyond = "x".repeat(4 * 1024 * 1024);
    assert_eq!(screen(format!("{beyond}\n{sleep}").as_bytes()).await, None);
    assert_eq!(screen(wake.trim_end().as_bytes()).await, None);
}

#[test]
fn a_stuck_paired_survey_can_report_only_real_waiting_files() {
    let checking = Counts {
        scanned: 9,
        pending: 2,
        transferring: 0,
        paired: 1,
        oversized: false,
        reader_update: true,
        checking: true,
    };
    let start = Instant::now();
    let mut progress = Progress::default();
    let mut report =
        |counts, seconds| progress.encode(counts, start + Duration::from_secs(seconds));
    assert_eq!(report(Some(checking), 0)[0], 0x40);
    assert_eq!(report(Some(checking), 119)[0], 0x40);
    assert_eq!(report(Some(checking), 120)[0], 0x46);
    assert_eq!(
        report(
            Some(Counts {
                pending: 1,
                ..checking
            }),
            121
        )[0],
        0x40
    );
    let active = Counts {
        transferring: 1,
        ..checking
    };
    assert_eq!(report(Some(active), 122)[0], 0x40);
    assert_eq!(report(Some(active), 242)[0], 0x40);
    assert_eq!(report(Some(checking), 243)[0], 0x40);
    assert_eq!(report(Some(checking), 363)[0], 0x46);
    assert_eq!(report(None, 364), [0; 9]);
    assert_eq!(report(Some(checking), 365)[0], 0x40);
    assert_eq!(checking.encode(false)[0], 0x40);
    assert_eq!(checking.encode(true), [0x46, 0, 9, 0, 2, 0, 0, 0, 1]);
    assert_eq!(
        Counts {
            transferring: 1,
            ..checking
        }
        .encode(true)[0],
        0x40
    );
    assert_eq!(
        Counts {
            oversized: true,
            ..checking
        }
        .encode(true)[0],
        0x42
    );
    assert_eq!(
        Counts {
            scanned: 70000,
            ..checking
        }
        .encode(true)[0],
        0x44
    );
    for scanned in [0, 9] {
        let empty = Counts {
            scanned,
            pending: 0,
            paired: 0,
            ..checking
        };
        assert_eq!(empty.encode(true)[0], 0);
    }
}
