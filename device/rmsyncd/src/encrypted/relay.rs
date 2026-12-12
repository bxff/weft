use super::*;
use tokio::sync::Notify;
pub(super) use weft_revisions::relay::{Connection, Relay};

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
        if let Err(e) = relay.exchange(&journal).await {
            eprintln!("Encrypted sync pending: {e}");
            tokio::time::sleep(Duration::from_secs(5)).await;
        } else {
            received.notify_one();
        }
        let _ = tokio::time::timeout(Duration::from_secs(30), wake.notified()).await;
    }
}
