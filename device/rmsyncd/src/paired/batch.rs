//! The private writer reports on a bounded signal stream. Observe the
//! entire request, even when its reply is queued behind progress events.
use super::*;
use futures_util::Stream;
use zbus::{message::Sequence, Message};

fn terminal(message: &Message) -> Option<i32> {
    if message.header().member()?.as_str() != "syncStatusChanged" {
        return None;
    }
    let ((status,), _) = message.body().deserialize::<((i32,), &str)>().ok()?;
    // 0 means syncing. Only 1 can establish a baseline. 2 through 9
    // report failure but still mean the worker finished this batch.
    (1..=9).contains(&status).then_some(status)
}

pub(super) async fn execute(
    proxy: &Proxy<'_>,
    mut signals: zbus::proxy::SignalStream<'static>,
) -> Result<(impl Stream<Item = Message> + Unpin + 'static, Sequence), Error> {
    let work = (
        Vec::<String>::new(),
        Vec::<String>::new(),
        Vec::<String>::new(),
        false,
    );
    let body = (work,);
    let reply = proxy.call_method("execute", &body);
    tokio::pin!(reply);
    // Drain while waiting. The reader can see a terminal signal before
    // this task observes the reply. Check the actual bus order below.
    let mut last = None;
    let ack = loop {
        tokio::select! {
            biased;
            result = &mut reply => break result?.recv_position(),
            message = signals.next() => {
                let message = message.ok_or_else(|| io::Error::other("stock bus closed during dispatch"))?;
                if terminal(&message).is_some() {
                    last = Some(message);
                }
            }
        }
    };
    Ok((futures_util::stream::iter(last).chain(signals), ack))
}

// A repeated counter, including alternating reports for two open files,
// must not be able to keep the worker alive forever. These are progress
// hints only. Nothing here can certify a completed batch or a saved page.
#[derive(Default)]
struct Progress {
    total: (i32, i32, f64),
    documents: std::collections::BTreeMap<[u8; 32], f64>,
}

impl Progress {
    fn advance(&mut self, message: &Message) -> bool {
        let body = message.body();
        let (id, fraction) = match message.header().member().map(|m| m.as_str()) {
            Some("syncProgressChanged") => {
                type Stats = (i32, i32, f64, i32, i32, bool, i32);
                let Ok((_, _, fraction, completed, uploaded, _, _)) = body.deserialize::<Stats>()
                else {
                    return false;
                };
                if !(0.0..=1.0).contains(&fraction) || completed < 0 || uploaded < 0 {
                    return false;
                }
                let old = self.total;
                self.total = (
                    old.0.max(completed),
                    old.1.max(uploaded),
                    old.2.max(fraction),
                );
                return self.total != old;
            }
            Some("documentProgress") => {
                let Ok(((id,), fraction, _)) = body.deserialize::<((Vec<u8>,), f64, (i32,))>()
                else {
                    return false;
                };
                (id, fraction)
            }
            Some("documentFinished") => {
                // Firmware versions use two different paths containers.
                // The first field is the same. Deduplicate the document.
                type Entry = (Vec<u8>,);
                type Paths = (Vec<Vec<u8>>,);
                let id = match body.deserialize::<(Entry, Paths, Paths)>() {
                    Ok(((id,), _, _)) => id,
                    Err(_) => match body.deserialize::<(Entry, Vec<Entry>, Vec<Entry>)>() {
                        Ok(((id,), _, _)) => id,
                        Err(_) => return false,
                    },
                };
                (id, 1.0)
            }
            _ => return false,
        };
        if id.is_empty() || !(0.0..=1.0).contains(&fraction) {
            return false;
        }
        let key = Sha256::digest(id).into();
        if self.documents.len() >= 8192 && !self.documents.contains_key(&key) {
            return false;
        }
        let previous = self.documents.entry(key).or_insert(0.0);
        if fraction <= *previous {
            return false;
        }
        *previous = fraction;
        true
    }
}

// Listen to the one private owner only. A busy initial download may take
// several minutes. Give it time while it is making progress. Only a terminal
// status newer than the execute reply can certify a completed batch.
pub(super) async fn batch_status(
    mut signals: impl Stream<Item = Message> + Unpin,
    acknowledged: Sequence,
    network: Option<bool>,
    quiet: Duration,
) -> Option<i32> {
    use tokio::time::Instant;
    let started = Instant::now();
    let mut until = started + quiet;
    let mut progress = Progress::default();
    let mut advances = 0_u64;
    loop {
        let message = tokio::select! {
            biased;
            _ = tokio::time::sleep_until(until) => {
                eprintln!("paired sync: no stock progress for {}s ({advances} advances in {}s)", quiet.as_secs(), started.elapsed().as_secs());
                return None;
            }
            signal = signals.next() => match signal {
                None => {
                    eprintln!("paired sync: stock signal stream closed before completion");
                    return None;
                }
                Some(message) => message,
            }
        };
        if message.recv_position() <= acknowledged {
            continue;
        }
        if let Some(status) = terminal(&message) {
            if status != 1 {
                eprintln!("paired sync: stock batch ended with status {status} (online at dispatch: {network:?})");
            }
            return Some(status);
        } else if progress.advance(&message) {
            advances += 1;
            until = Instant::now() + quiet;
        }
    }
}
