use super::*;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::sync::{Notify, Semaphore};
use tokio::time::Instant;
pub(super) use weft_revisions::relay::{Connection, Relay, StorageLimit};

// Bound simultaneous downloads on startup without blocking local saves.
pub(super) static TRANSFERS: Semaphore = Semaphore::const_new(weft_revisions::relay::MAX_TRANSFERS);
// Cold history and maintenance must leave room for a fresh notebook or
// an edit. Queue for that budget first: a waiter must not hold a total
// permit while it waits on the narrower limit.
static BACKFILL: Semaphore = Semaphore::const_new(weft_revisions::relay::MAX_TRANSFERS - 1);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Priority {
    Backfill,
    Live,
}

type Permit = tokio::sync::SemaphorePermit<'static>;
type Slot = (Option<Permit>, Permit);

impl Priority {
    pub(super) async fn acquire(self) -> Slot {
        let _wait = match self {
            Self::Backfill => crate::timing::COLD_QUEUE.start(),
            Self::Live => crate::timing::LIVE_QUEUE.start(),
        };
        let limited = match self {
            Self::Backfill => Some(BACKFILL.acquire().await.unwrap()),
            Self::Live => None,
        };
        (limited, TRANSFERS.acquire().await.unwrap())
    }
}

// A checkpoint is a disposable accelerator. Only one background producer
// can use a spare transfer slot across the library at a time.
static BACKGROUND: Semaphore = Semaphore::const_new(1);

pub(super) fn held(log: &Journal) -> bool {
    log.install_blocked() || !log.pending_keys().is_empty()
}

// Initial downloads and key refreshes start before a book has a writer.
// Count only the time they own a transfer slot, excluding queue and backoff.
type Transfer = (Slot, tokio::sync::OwnedMutexGuard<()>);

pub(super) struct Download<T> {
    pub task: tokio::task::JoinHandle<T>,
    active: Arc<tokio::sync::Mutex<()>>,
}

impl<T: Send + 'static> Download<T> {
    pub(super) fn start<F, W>(work: W) -> Self
    where
        F: std::future::Future<Output = T> + Send + 'static,
        W: FnOnce(Transfer) -> F + Send + 'static,
    {
        let active = Arc::new(tokio::sync::Mutex::new(()));
        let mark = active.clone();
        let task = tokio::spawn(async move {
            let slot = Priority::Backfill.acquire().await;
            work((slot, mark.lock_owned().await)).await
        });
        Self { task, active }
    }

    pub(super) fn transferring(&self) -> bool {
        self.active.try_lock().is_err()
    }
}

// Keep cold PDF scans independent of network backoff.
pub(super) static SCANS: Semaphore = Semaphore::const_new(2);

// Keep the last confirmed tips available during a long capture. A stale
// report can schedule an extra pull, but can never skip a missing revision.
pub(super) struct Signal {
    // Keep a stable turn in the periodic repair sweep. Admission order
    // avoids waking every writer at once, even for sequential document IDs.
    pub(super) registration: usize,
    pub wake: Notify,
    pub directory: Mutex<String>,
    pub received: Notify,
    // Held by the worker only while it has a transfer slot. A status
    // sample never waits and cancellation drops the guard.
    transferring: tokio::sync::Mutex<()>,
    ready: AtomicBool,
    confirmed: AtomicUsize,
    // Only a failed first-publication check can arm this append boundary.
    // The same local writer survives promotion and subsequent Free holds.
    blocked_registration: AtomicUsize,
    sample_missed: AtomicBool,
    paused: AtomicBool,
    hidden: AtomicBool,
    pub(super) recording: AtomicBool,
    pub(super) oversized: AtomicBool,
    pub(super) reader_update: AtomicBool,
    pub(super) held: AtomicBool,
    pub(super) refused: Mutex<Option<StorageLimit>>,
    recheck: Arc<Notify>,
    report: Mutex<Report>,
}

struct Report {
    tips: Vec<String>,
    // The worker already knows about this mismatch. A new receipt or
    // the next repair interval makes the book eligible for another hint.
    retry: Option<Instant>,
}

impl Signal {
    pub fn new(log: &Journal) -> Arc<Self> {
        Self::watch(log, Arc::default())
    }

    pub(super) fn watch(log: &Journal, recheck: Arc<Notify>) -> Arc<Self> {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        Arc::new(Self {
            registration: NEXT.fetch_add(1, Ordering::Relaxed),
            wake: Notify::new(),
            directory: Mutex::default(),
            received: Notify::new(),
            transferring: tokio::sync::Mutex::new(()),
            ready: AtomicBool::new(false),
            confirmed: AtomicUsize::new(0),
            blocked_registration: AtomicUsize::new(0),
            sample_missed: AtomicBool::new(false),
            paused: AtomicBool::new(false),
            hidden: AtomicBool::new(false),
            recording: AtomicBool::new(false),
            oversized: AtomicBool::new(false),
            reader_update: AtomicBool::new(false),
            held: AtomicBool::new(false),
            refused: Mutex::default(),
            recheck,
            report: Mutex::new(Report {
                tips: log.frontier(),
                retry: None,
            }),
        })
    }

    // Pause only network exchange. The local writer keeps recording changes.
    pub fn pause(&self, value: bool) {
        if self.paused.swap(value, Ordering::AcqRel) != value {
            self.schedule_change(value);
        }
    }

    fn schedule_change(&self, stopped: bool) {
        if stopped {
            // Cancel an idle comparison or checkpoint, without leaving
            // a new exchange queued on an already paused stream.
            self.wake.notify_waiters();
        } else {
            self.wake.notify_one();
            self.recheck.notify_waiters();
        }
    }

    // A change to Free availability must never release a private notebook.
    pub fn hide(&self, hidden: bool) {
        if self.hidden.swap(hidden, Ordering::AcqRel) != hidden {
            self.schedule_change(hidden);
            if !hidden {
                self.received.notify_one();
            }
        }
    }

    pub fn hidden(&self) -> bool {
        self.hidden.load(Ordering::Acquire)
    }

    pub(super) fn paused(&self) -> bool {
        self.paused.load(Ordering::Acquire) || self.hidden()
    }

    pub(super) fn wait_for_capture(&self, blocked: Option<&Journal>) {
        self.blocked_registration
            .store(blocked.map_or(0, |log| log.ids().len()), Ordering::Release);
    }

    // A receipt changes progress too. Require a durable append and consume
    // the wake once, unless a new check or promotion already superseded it.
    pub(super) fn registration_changed(&self, log: &Journal, scope: &str) -> bool {
        let end = self.blocked_registration.load(Ordering::Acquire);
        end != 0
            && !self.hidden()
            && log.ids().len() > end
            && log.live_head(scope).is_some()
            && self
                .blocked_registration
                .compare_exchange(end, 0, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
    }

    pub(super) fn transferring(&self) -> bool {
        self.transferring.try_lock().is_err()
    }

    // As with an ordinary exchange, count time only after acquiring the
    // shared transfer slot. Dropping the transfer clears the sample.
    pub(super) async fn mark_transfer(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.transferring.lock().await
    }

    // A hint can arrive after our read was taken, even when the resulting
    // receipt did not move. Let the next hint compare the finished receipt.
    // Failed workers retain their own backoff.
    pub(super) fn finish_transfer(&self, guard: tokio::sync::MutexGuard<'_, ()>, ok: bool) {
        let mut report = self.report.lock().unwrap();
        drop(guard);
        if ok && report.retry.take().is_some() {
            self.recheck.notify_waiters();
        }
    }

    // A directory scan can finish without reading or publishing a head.
    // A hint during that scan still needs a pull, even if the next local
    // scan would start before the next poll. Keep it suppressed until then.
    pub(super) fn finish_local_scan(&self, guard: tokio::sync::MutexGuard<'_, ()>) {
        let report = self.report.lock().unwrap();
        drop(guard);
        if report.retry.is_some() {
            self.wake.notify_one();
        }
    }

    pub(super) fn resume(&self, relay: &Relay, log: &Journal) -> bool {
        let ready = relay.ready(log);
        self.ready.store(ready, Ordering::Release);
        self.pending(relay, log) || (!ready && relay.from.is_some())
    }

    pub fn ready(&self) -> bool {
        self.ready.load(Ordering::Acquire)
    }

    pub(super) fn report_state(&self) -> (bool, bool, bool, bool, bool) {
        (
            self.confirmed.load(Ordering::Acquire) != 0,
            self.recording.load(Ordering::Acquire),
            self.held.load(Ordering::Acquire),
            self.oversized.load(Ordering::Acquire),
            self.reader_update.load(Ordering::Acquire),
        )
    }

    // Never hold up the whole directory behind a busy writer. Arm the
    // notification before trying the lock so an unlock cannot race past it.
    pub(super) fn sample(&self, journal: &Mutex<Journal>) -> bool {
        self.sample_missed.store(true, Ordering::Release);
        let Ok(log) = journal.try_lock() else {
            return false;
        };
        self.sample_missed.store(false, Ordering::Release);
        self.caught_up(&log)
    }

    pub(super) fn report_due(&self, before: (bool, bool, bool, bool, bool)) -> bool {
        self.sample_missed.swap(false, Ordering::AcqRel) || before != self.report_state()
    }

    // Record the exact append-only journal boundary that cleared the
    // normal exchange checks. Any later capture invalidates this count.
    fn pending(&self, relay: &Relay, log: &Journal) -> bool {
        // Sample held pages and confirmations under the same journal lock.
        // A completed exchange can predate a concurrent pen save.
        let held = log.pending_keys().into_iter().collect::<Vec<_>>();
        let blocked = log.install_blocked() || !held.is_empty();
        self.held.store(blocked, Ordering::Release);
        let pending = relay.pending(log, &held);
        let confirmed = if !pending && !blocked && relay.ready(log) {
            log.ids().len()
        } else {
            0
        };
        self.confirmed.store(confirmed, Ordering::Release);
        pending
    }

    pub fn caught_up(&self, log: &Journal) -> bool {
        let end = self.confirmed.load(Ordering::Acquire);
        end != 0
            && end == log.ids().len()
            && log.fully_confirmed()
            && !log.install_blocked()
            && !self.paused()
            && self.recording.load(Ordering::Acquire)
            && !self.held.load(Ordering::Acquire)
    }

    pub fn report(&self, log: &Journal) -> bool {
        let next = log.frontier();
        let mut report = self.report.lock().unwrap();
        if report.tips == next {
            return false;
        }
        report.tips = next;
        if report.retry.take().is_some() {
            self.recheck.notify_waiters();
        }
        true
    }

    async fn idle(&self, relay: &mut Relay, journal: &Mutex<Journal>, root: Option<&Signal>) {
        let wake = self.wake.notified();
        tokio::pin!(wake);
        let due = || {
            let log = journal.lock().unwrap();
            relay.agreement_due(&log) || relay.checkpoint_due(&log)
        };
        if !self.paused() && due() {
            // A new save preempts the quiet period, producer queue or
            // upload. Failure is independent of the ordinary save receipt.
            let background = async {
                tokio::time::sleep(Duration::from_secs(10)).await;
                let _turn = BACKGROUND.acquire().await.unwrap();
                // Only one producer can queue behind normal transfers. A
                // momentarily full pool must not skip the only idle check.
                let _slot = Priority::Backfill.acquire().await;
                if !self.paused() {
                    let before = journal.lock().unwrap().disagreement();
                    let _ = relay.agreement(journal).await;
                    {
                        let log = journal.lock().unwrap();
                        if before != log.disagreement() {
                            self.pending(relay, &log);
                            self.received.notify_one();
                            if let Some(root) = root {
                                root.received.notify_one();
                            }
                        }
                    }
                    if !self.paused() {
                        let _ = relay.checkpoint(journal).await;
                    }
                }
            };
            tokio::select! {
                biased;
                _ = &mut wake => return,
                _ = background => (),
            }
        }
        // Even if the save set stays unchanged, a later peer verdict can
        // clear a hold. Only affected streams need a repair timer.
        if !self.paused() && journal.lock().unwrap().disagreement() {
            let _ = tokio::time::timeout(Duration::from_secs(300), wake).await;
        } else {
            wake.await;
        }
    }
}

const POLL_INTERVAL: Duration = Duration::from_secs(10);
// A successful watch already waited for a change. Limit the *start*
// rate of immediate replies, without leaving a blind interval after
// a normal long poll. Old relays still get the ordinary poll interval.
const WATCH_INTERVAL: Duration = Duration::from_millis(50);

// Resolve a reply against the same active writer and the same submitted
// receipt. In particular, the tablet's own append can wake a wait before
// its ordinary post-append inventory has finished.
fn observe(
    registry: &Registry,
    sent: &[(String, usize)],
    reports: &[(String, Vec<String>)],
    changed: Option<&BTreeSet<String>>,
    watching: bool,
) -> bool {
    let mut confirmed = false;
    let current = registry.lock().unwrap();
    for ((doc, registration), (id, tips)) in sent.iter().zip(reports) {
        let Some((scope, signal)) = current.get(doc) else {
            continue;
        };
        if scope != id || signal.registration != *registration || signal.paused() {
            continue;
        }
        let mut report = signal.report.lock().unwrap();
        if &report.tips != tips {
            continue;
        }
        if changed.is_some_and(|ids| !ids.contains(id)) {
            confirmed |= !report.tips.is_empty() && signal.recording.load(Ordering::Acquire);
        } else {
            // Ordinary polls have no rearm after the transfer. Preserve
            // their queued wake for a change arriving after its read.
            if !watching || !signal.transferring() {
                signal.wake.notify_one();
            }
            if watching {
                report.retry = Some(Instant::now() + POLL_INTERVAL);
            }
        }
    }
    confirmed
}

// A broken long poll tells us nothing about edits that arrived during the
// wait. Ask for the current heads without another server-side wait. Back
// off repeated transport failures, keeping the normal ceiling when offline.
fn retry_change_check(failures: &mut u32) -> Duration {
    let delay = Duration::from_millis(250 << (*failures).min(6));
    *failures = failures.saturating_add(1);
    delay.min(POLL_INTERVAL)
}

pub(super) async fn poll(connection: Arc<Connection>, registry: Registry) {
    let mut refresh = false;
    let mut failures = 0;
    loop {
        let revised = registry.recheck.notified();
        let now = Instant::now();
        let mut sent = Vec::new();
        let mut reports = Vec::new();
        for (doc, (id, signal)) in registry.lock().unwrap().iter() {
            if signal.paused() {
                continue;
            }
            let report = signal.report.lock().unwrap();
            if report.retry.is_some_and(|t| t > now) {
                continue;
            }
            sent.push((doc.clone(), signal.registration));
            reports.push((id.clone(), report.tips.clone()));
        }
        if reports.is_empty() {
            let _ = tokio::time::timeout(POLL_INTERVAL, revised).await;
            continue;
        }
        // A new writer or the return of a temporarily excluded book can
        // replace an advisory wait. Never cancel a transfer, or cancel two
        // queries in succession while a large library is opening.
        let result = if refresh {
            connection.changed(&reports).await.map(|ids| (ids, false))
        } else {
            tokio::select! {
                biased;
                result = connection.watch_changes(&reports) => result,
                _ = revised => {
                    refresh = true;
                    tokio::time::sleep(WATCH_INTERVAL.saturating_sub(now.elapsed())).await;
                    continue;
                }
            }
        };
        let mut delay = POLL_INTERVAL;
        let mut catch_up = false;
        match result {
            Ok((changed, watching)) => {
                failures = 0;
                let changed = changed.into_iter().collect();
                let checked = observe(
                    &registry,
                    &sent,
                    &reports,
                    Some(&changed),
                    watching || refresh,
                );
                crate::timing::book_check(|| checked);
                if watching || refresh {
                    delay = WATCH_INTERVAL.saturating_sub(now.elapsed());
                }
            }
            Err(e) => {
                use io::ErrorKind::{ConnectionAborted, PermissionDenied, WouldBlock};
                eprintln!("Encrypted change check pending: {}", e.kind());
                if e.kind() == ConnectionAborted {
                    delay = retry_change_check(&mut failures);
                    catch_up = true;
                } else if !matches!(e.kind(), PermissionDenied | WouldBlock) {
                    observe(&registry, &sent, &reports, None, false);
                }
            }
        }
        refresh = catch_up;
        tokio::time::sleep(delay).await;
    }
}

pub(super) async fn run(
    mut relay: Relay,
    journal: Arc<Mutex<Journal>>,
    signal: Arc<Signal>,
    root: Option<Arc<Signal>>,
    initial: Priority,
) {
    let mut active = signal.resume(&relay, &journal.lock().unwrap());
    let mut retry = Duration::from_secs(5);
    loop {
        if !active || signal.paused() {
            signal.idle(&mut relay, &journal, root.as_deref()).await;
            if signal.paused() {
                continue;
            }
        }
        let revised = root.as_ref().map(|s| s.received.notified());
        let before = signal.report_state();
        let progress;
        let transfer;
        let result = {
            let priority = if signal.ready() {
                Priority::Live
            } else {
                initial
            };
            let _slot = priority.acquire().await;
            if signal.paused() {
                continue;
            }
            transfer = signal.mark_transfer().await;
            let _timing = crate::timing::RELAY.start();
            let ready = {
                let log = journal.lock().unwrap();
                progress = log.progress();
                relay.ready(&log)
            };
            if ready {
                relay.exchange(&journal).await.map(drop)
            } else if let Some(pin) = relay.from.clone() {
                relay.bootstrap(&journal, &pin).await
            } else {
                active = false;
                continue;
            }
        };
        crate::timing::book_check(|| result.is_ok());
        *signal.refused.lock().unwrap() = result.as_ref().err().and_then(StorageLimit::from_error);
        let newly_ready = result.is_ok() && !signal.ready.swap(true, Ordering::AcqRel);
        if result.is_err() {
            signal.confirmed.store(0, Ordering::Release);
        }
        let (changed, advanced) = {
            let log = journal.lock().unwrap();
            (signal.report(&log), progress != log.progress())
        };
        // Keep an echo of this exchange from observing the previous
        // receipt and an idle worker at the same time.
        signal.finish_transfer(transfer, result.is_ok());
        // A failed transfer can still have installed verified receipts. An
        // unchanged poll or offline retry must not replay a blocked install.
        if changed || newly_ready || advanced {
            signal.received.notify_one();
        }
        active = match result {
            Ok(()) => signal.pending(&relay, &journal.lock().unwrap()),
            Err(_) if signal.hidden() => false,
            Err(e) => {
                if e.kind() == io::ErrorKind::AlreadyExists {
                    if let (Some(root), Some(revised)) = (&root, revised) {
                        root.wake.notify_one();
                        let _ = tokio::time::timeout(Duration::from_secs(5), revised).await;
                        active = true;
                        continue;
                    }
                }
                let operation = if signal.ready() { "sync" } else { "enrollment" };
                eprintln!("Encrypted {operation} pending: {}", e.kind());
                true
            }
        };
        if signal.report_due(before) || changed {
            // Publish a new title, hand a revision to the stock worker or
            // report a recovered receipt after recording the new boundary.
            if let Some(root) = &root {
                root.received.notify_one();
            }
        }
        // Even a successful exchange can leave the same work pending.
        // Keep the queue intact and let a fresh local save bypass backoff.
        if active && !advanced && !newly_ready {
            let _ = tokio::time::timeout(retry, signal.wake.notified()).await;
            retry = (retry * 2).min(Duration::from_secs(60));
        } else {
            retry = Duration::from_secs(5);
        }
    }
}

#[tokio::test]
async fn change_hints_follow_the_submitted_writer_receipt_and_transfer() -> io::Result<()> {
    use futures_util::FutureExt;

    let dir = tempfile::tempdir()?;
    let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let scope = "01".repeat(16);
    log.capture(&scope, [Ok(("metadata".into(), b"first".to_vec()))], || {
        Ok(())
    })?;
    log.confirm(&log.inventory())?;
    let registry = Registry::default();
    let signal = Signal::watch(&log, registry.recheck.clone());
    let sent = [("doc".to_owned(), signal.registration)];
    let reports = [(scope.clone(), log.frontier())];
    let changed = BTreeSet::from([scope.clone()]);
    let unchanged = BTreeSet::new();
    let insert = |s| {
        registry
            .lock()
            .unwrap()
            .insert("doc".into(), (scope.clone(), s));
    };
    insert(signal.clone());
    let hint = |ids, watching| observe(&registry, &sent, &reports, Some(ids), watching);

    // The active transfer might already include the change. Even if its
    // receipt stays the same, compare again after it finishes.
    let transfer = signal.mark_transfer().await;
    let revised = registry.recheck.notified();
    hint(&changed, true);
    assert!(signal.wake.notified().now_or_never().is_none());
    assert!(signal.report.lock().unwrap().retry.is_some());
    assert!(!signal.report(&log));
    signal.finish_transfer(transfer, true);
    assert!(revised.now_or_never().is_some());
    assert!(signal.report.lock().unwrap().retry.is_none());

    // Without a negotiated wait there is no immediate recheck.
    let transfer = signal.mark_transfer().await;
    hint(&changed, false);
    signal.finish_transfer(transfer, true);
    assert!(signal.wake.notified().now_or_never().is_some());

    let scan = signal.mark_transfer().await;
    hint(&changed, true);
    signal.finish_local_scan(scan);
    assert!(signal.wake.notified().now_or_never().is_some());

    // Ignore both sorts of stale response, including an unchanged tag
    // belonging to a writer that was replaced during key rotation.
    let replacement = Signal::watch(&log, registry.recheck.clone());
    replacement.recording.store(true, Ordering::Release);
    insert(replacement.clone());
    assert!(!hint(&unchanged, true));
    hint(&changed, true);
    assert!(replacement.wake.notified().now_or_never().is_none());
    assert!(replacement.report.lock().unwrap().retry.is_none());

    insert(signal.clone());
    log.capture(
        &scope,
        [Ok(("metadata".into(), b"second".to_vec()))],
        || Ok(()),
    )?;
    log.confirm(&log.inventory())?;
    assert!(signal.report(&log));
    hint(&changed, true);
    assert!(signal.wake.notified().now_or_never().is_none());
    Ok(())
}

#[test]
fn dropped_watch_recovers_fast_and_limits_offline_retries() {
    let mut failures = 0;
    for ms in [250, 500, 1000, 2000, 4000, 8000, 10000, 10000] {
        assert_eq!(retry_change_check(&mut failures), Duration::from_millis(ms));
    }
    failures = u32::MAX;
    assert_eq!(retry_change_check(&mut failures), POLL_INTERVAL);
}

#[tokio::test]
async fn failed_watch_fetches_heads_before_the_next_long_poll() -> io::Result<()> {
    use axum::{
        http::{HeaderMap, StatusCode},
        routing::post,
        Json, Router,
    };
    let dir = tempfile::tempdir()?;
    let log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let scope = "01".repeat(16);
    let registry = Registry::default();
    let signal = Signal::watch(&log, registry.recheck.clone());
    registry
        .lock()
        .unwrap()
        .insert("doc".into(), (scope.clone(), signal.clone()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let connection: Connection = serde_json::from_value(serde_json::json!({
        "relay":format!("http://{}", listener.local_addr()?),
        "token":format!("che_{}", "1".repeat(64)), "replica":"02".repeat(16),
    }))?;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route(
        "/api/encrypted/v3/changes",
        post(move |headers: HeaderMap| {
            let tx = tx.clone();
            let scope = scope.clone();
            async move {
                let wait = headers.contains_key("prefer");
                tx.send(wait).unwrap();
                if wait {
                    (StatusCode::BAD_GATEWAY, Json(Vec::new()))
                } else {
                    (StatusCode::OK, Json(vec![scope]))
                }
            }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await });
    let client = tokio::spawn(poll(Arc::new(connection), registry));
    let outcome = tokio::time::timeout(Duration::from_secs(3), async {
        assert_eq!(rx.recv().await, Some(true));
        assert_eq!(rx.recv().await, Some(false));
        signal.wake.notified().await;
        // Complete the woken notebook's transfer to rearm its watch.
        signal.finish_transfer(signal.mark_transfer().await, true);
        assert_eq!(rx.recv().await, Some(true));
    })
    .await;
    client.abort();
    server.abort();
    outcome?;
    Ok(())
}
