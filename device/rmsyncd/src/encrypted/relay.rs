use super::*;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::sync::{Notify, Semaphore};
pub(super) use weft_revisions::relay::{Connection, Relay, StorageLimit};

// Bound simultaneous downloads on startup without blocking local saves.
pub(super) static TRANSFERS: Semaphore = Semaphore::const_new(weft_revisions::relay::MAX_TRANSFERS);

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
    pub wake: Notify,
    pub directory: Mutex<String>,
    pub received: Notify,
    // Held by the worker only while it has a transfer slot. A status
    // sample never waits and cancellation drops the guard.
    transferring: tokio::sync::Mutex<()>,
    ready: AtomicBool,
    confirmed: AtomicUsize,
    paused: AtomicBool,
    hidden: AtomicBool,
    pub(super) recording: AtomicBool,
    pub(super) oversized: AtomicBool,
    pub(super) held: AtomicBool,
    pub(super) refused: Mutex<Option<StorageLimit>>,
    tips: Mutex<Vec<String>>,
}

impl Signal {
    pub fn new(log: &Journal) -> Arc<Self> {
        Arc::new(Self {
            wake: Notify::new(),
            directory: Mutex::default(),
            received: Notify::new(),
            transferring: tokio::sync::Mutex::new(()),
            ready: AtomicBool::new(false),
            confirmed: AtomicUsize::new(0),
            paused: AtomicBool::new(false),
            hidden: AtomicBool::new(false),
            recording: AtomicBool::new(false),
            oversized: AtomicBool::new(false),
            held: AtomicBool::new(false),
            refused: Mutex::default(),
            tips: Mutex::new(log.history().frontier()),
        })
    }

    // Pause only network exchange. The local writer keeps recording changes.
    pub fn pause(&self, value: bool) {
        if self.paused.swap(value, Ordering::AcqRel) && !value {
            self.wake.notify_one();
        }
    }

    // A change to Free availability must never release a private notebook.
    pub fn hide(&self, hidden: bool) {
        if self.hidden.swap(hidden, Ordering::AcqRel) && !hidden {
            self.wake.notify_one();
            self.received.notify_one();
        }
    }

    pub fn hidden(&self) -> bool {
        self.hidden.load(Ordering::Acquire)
    }

    pub(super) fn paused(&self) -> bool {
        self.paused.load(Ordering::Acquire) || self.hidden()
    }

    pub(super) fn transferring(&self) -> bool {
        self.transferring.try_lock().is_err()
    }

    pub fn ready(&self) -> bool {
        self.ready.load(Ordering::Acquire)
    }

    // Record the exact append-only journal boundary that cleared the
    // normal exchange checks. Any later capture invalidates this count.
    fn pending(&self, relay: &Relay, log: &Journal, held: &[String]) -> bool {
        let pending = relay.pending(log, held);
        let confirmed = if !pending && held.is_empty() && relay.ready(log) {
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
            && !self.paused()
            && self.recording.load(Ordering::Acquire)
            && !self.held.load(Ordering::Acquire)
    }

    pub fn report(&self, log: &Journal) -> bool {
        let next = log.history().frontier();
        let mut tips = self.tips.lock().unwrap();
        if *tips == next {
            return false;
        }
        *tips = next;
        true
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
        if clients.len() == 1 {
            clients.values().next().unwrap().wake.notify_one();
        } else {
            let reports: Vec<_> = clients
                .iter()
                .filter(|(_, signal)| !signal.paused())
                .map(|(id, signal)| (id.clone(), signal.tips.lock().unwrap().clone()))
                .collect();
            match connection.changed(&reports).await {
                Ok(changed) => {
                    for id in changed {
                        clients[&id].wake.notify_one();
                    }
                }
                Err(e) => {
                    use io::ErrorKind::{ConnectionAborted, PermissionDenied, WouldBlock};
                    eprintln!("Encrypted change check pending: {e}");
                    // Fall back to individual pulls on a bad batch, without
                    // waking every idle writer when the relay is offline.
                    if !matches!(e.kind(), ConnectionAborted | PermissionDenied | WouldBlock) {
                        for signal in clients.values() {
                            signal.wake.notify_one();
                        }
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
    let mut active = {
        let log = journal.lock().unwrap();
        let ready = relay.ready(&log);
        signal.ready.store(ready, Ordering::Release);
        signal.pending(&relay, &log, &[]) || (!ready && relay.from.is_some())
    };
    loop {
        if !active || signal.paused() {
            signal.wake.notified().await;
        }
        let revised = root.as_ref().map(|s| s.received.notified());
        let result = {
            let _slot = TRANSFERS.acquire().await.unwrap();
            if signal.paused() {
                continue;
            }
            let _transfer = signal.transferring.lock().await;
            let ready = relay.ready(&journal.lock().unwrap());
            if ready {
                relay.exchange(&journal).await
            } else if let Some(pin) = relay.from.clone() {
                let pulled = relay.bootstrap(&journal, &pin).await;
                // A local fork can land during a second pull. Bootstrap
                // requires a clean journal. Exchange can send that fork now.
                if relay.ready(&journal.lock().unwrap()) {
                    active = true;
                    continue;
                }
                pulled.map(|()| Vec::new())
            } else {
                active = false;
                continue;
            }
        };
        *signal.refused.lock().unwrap() = result.as_ref().err().and_then(StorageLimit::from_error);
        if result.is_ok() {
            signal.ready.store(true, Ordering::Release);
        } else {
            signal.confirmed.store(0, Ordering::Release);
        }
        if signal.report(&journal.lock().unwrap()) {
            // Publish a new title or hand a revision to the stock worker.
            if let Some(root) = &root {
                root.received.notify_one();
            }
        }
        // One writer may be held while another reached the live journal.
        signal.received.notify_one();
        active = match result {
            Ok(held) => {
                signal.held.store(!held.is_empty(), Ordering::Release);
                if !held.is_empty() {
                    eprintln!("Encrypted merge waiting for another edit");
                }
                signal.pending(&relay, &journal.lock().unwrap(), &held)
            }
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
                eprintln!("Encrypted {operation} pending: {e}");
                tokio::time::sleep(Duration::from_secs(5)).await;
                true
            }
        };
    }
}
