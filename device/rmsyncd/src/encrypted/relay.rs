use super::*;
use tokio::sync::{Notify, Semaphore};
pub(super) use weft_revisions::relay::{Connection, Relay};

// Bound simultaneous downloads on startup without blocking local saves.
pub(super) static TRANSFERS: Semaphore = Semaphore::const_new(weft_revisions::relay::MAX_TRANSFERS);

// Keep the last confirmed tips available during a long capture. A stale
// report can schedule an extra pull, but can never skip a missing revision.
pub(super) struct Signal {
    pub wake: Notify,
    pub received: Notify,
    tips: Mutex<Vec<String>>,
}

impl Signal {
    pub fn new(log: &Journal) -> Arc<Self> {
        Arc::new(Self {
            wake: Notify::new(),
            received: Notify::new(),
            tips: Mutex::new(log.history().frontier()),
        })
    }

    pub fn report(&self, log: &Journal) {
        *self.tips.lock().unwrap() = log.history().frontier();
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
                .map(|(id, signal)| (id.clone(), signal.tips.lock().unwrap().clone()))
                .collect();
            match connection.changed(&reports).await {
                Ok(changed) => {
                    for id in changed {
                        clients[&id].wake.notify_one();
                    }
                }
                Err(e) => eprintln!("Encrypted change check pending: {e}"),
            }
        }
        tokio::time::sleep(Duration::from_secs(10)).await;
    }
}

pub(super) async fn run(mut relay: Relay, journal: Arc<Mutex<Journal>>, signal: Arc<Signal>) {
    let mut active = relay.pending(&journal.lock().unwrap(), &[]);
    loop {
        if !active {
            signal.wake.notified().await;
        }
        if journal
            .lock()
            .unwrap()
            .history()
            .head(&relay.writer)
            .is_none()
        {
            active = false;
            continue;
        }
        let result = {
            let _slot = TRANSFERS.acquire().await.unwrap();
            relay.exchange(&journal).await
        };
        signal.report(&journal.lock().unwrap());
        // One writer may be held while another reached the live journal.
        signal.received.notify_one();
        active = match result {
            Ok(held) => {
                if !held.is_empty() {
                    eprintln!("Encrypted merge waiting for another edit");
                }
                relay.pending(&journal.lock().unwrap(), &held)
            }
            Err(e) => {
                eprintln!("Encrypted sync pending: {e}");
                tokio::time::sleep(Duration::from_secs(5)).await;
                true
            }
        };
    }
}
