use super::*;
use tokio::sync::{Notify, Semaphore};
pub(super) use weft_revisions::relay::{Connection, Relay};

// Bound simultaneous downloads on startup without blocking local saves.
pub(super) static TRANSFERS: Semaphore = Semaphore::const_new(weft_revisions::relay::MAX_TRANSFERS);

pub(super) async fn run(
    mut relay: Relay,
    journal: Arc<Mutex<Journal>>,
    wake: Arc<Notify>,
    received: Arc<Notify>,
) {
    loop {
        if journal
            .lock()
            .unwrap()
            .history()
            .head(&relay.writer)
            .is_none()
        {
            wake.notified().await;
            continue;
        }
        let result = {
            let _slot = TRANSFERS.acquire().await.unwrap();
            relay.exchange(&journal).await
        };
        // One writer may be held while another reached the live journal.
        received.notify_one();
        if let Err(e) = result {
            eprintln!("Encrypted sync pending: {e}");
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
        let _ = tokio::time::timeout(Duration::from_secs(30), wake.notified()).await;
    }
}
