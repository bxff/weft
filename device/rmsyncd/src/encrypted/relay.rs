use super::*;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::sync::{Notify, Semaphore};
pub(super) use weft_revisions::relay::{Connection, Relay, StorageLimit};

// Bound simultaneous downloads on startup without blocking local saves.
pub(super) static TRANSFERS: Semaphore = Semaphore::const_new(weft_revisions::relay::MAX_TRANSFERS);
// A checkpoint is a disposable accelerator. Only one background producer
// can use a spare transfer slot across the library at a time.
static BACKGROUND: Semaphore = Semaphore::const_new(1);

pub(super) fn held(log: &Journal) -> bool {
    log.install_blocked() || !log.pending_keys().is_empty()
}

// Initial downloads and key refreshes start before a book has a writer.
// Count only the time they own a transfer slot, excluding queue and backoff.
type Transfer = (
    tokio::sync::SemaphorePermit<'static>,
    tokio::sync::OwnedMutexGuard<()>,
);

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
            let slot = TRANSFERS.acquire().await.unwrap();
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
    tips: Mutex<Vec<String>>,
}

impl Signal {
    pub fn new(log: &Journal) -> Arc<Self> {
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
            tips: Mutex::new(log.frontier()),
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
        let mut tips = self.tips.lock().unwrap();
        if *tips == next {
            return false;
        }
        *tips = next;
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
                let _slot = TRANSFERS.acquire().await.unwrap();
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

pub(super) async fn poll(connection: Arc<Connection>, registry: Registry) {
    loop {
        let clients = registry
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect::<BTreeMap<_, _>>();
        let reports: Vec<_> = clients
            .iter()
            .filter(|(_, signal)| !signal.paused())
            .map(|(id, signal)| (id.clone(), signal.tips.lock().unwrap().clone()))
            .collect();
        match connection.changed(&reports).await {
            Ok(changed) => {
                crate::timing::book_check(|| {
                    let changed: BTreeSet<_> = changed.iter().collect();
                    reports.iter().any(|(id, tips)| {
                        !tips.is_empty()
                            && !changed.contains(id)
                            && clients[id].recording.load(Ordering::Acquire)
                    })
                });
                for id in changed {
                    clients[&id].wake.notify_one();
                }
            }
            Err(e) => {
                use io::ErrorKind::{ConnectionAborted, PermissionDenied, WouldBlock};
                eprintln!("Encrypted change check pending: {}", e.kind());
                // Fall back to individual pulls on a bad batch, without
                // waking every idle writer when the relay is offline.
                if !matches!(e.kind(), ConnectionAborted | PermissionDenied | WouldBlock) {
                    for signal in clients.values() {
                        signal.wake.notify_one();
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_secs(10)).await;
    }
}

pub(super) async fn run(
    mut relay: Relay,
    journal: Arc<Mutex<Journal>>,
    signal: Arc<Signal>,
    root: Option<Arc<Signal>>,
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
        let result = {
            let _slot = TRANSFERS.acquire().await.unwrap();
            if signal.paused() {
                continue;
            }
            let _transfer = signal.mark_transfer().await;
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
