//! A comparison is meaningful only for the same, fully acknowledged saves.
//! A peer report can hold an install. It can never supply replacement data.
use super::*;
use log::{Agreement, Comparison, Log};
use std::time::Instant;

#[derive(Default)]
pub(super) struct Scan(Option<(String, Instant)>);

fn ready(j: &Journal) -> bool {
    j.fully_confirmed()
        && !j.awaiting_key()
        && (j.disagreement() || !j.interrupted())
        && j.confirmed_head().is_some()
}

fn compare(log: &Log, local: &Agreement, peers: &[Agreement]) -> Option<bool> {
    let mut matched = false;
    for peer in peers {
        if peer.generation != local.generation
            || peer.writer == local.writer
            || peer.tag != local.tag
        {
            continue;
        }
        match log.compare(peer) {
            Ok(Comparison::Conflict) => return Some(true),
            Ok(Comparison::Equal | Comparison::NormalizedOnly) => matched = true,
            _ => {}
        }
    }
    matched.then_some(false)
}

impl Feed {
    pub(super) async fn agreement(&self, mut disk: Storage<'_>) -> io::Result<()> {
        let Some((log, seed, generation)) = disk.with(|j| {
            if !ready(j) {
                return Ok(None);
            }
            if j.log().scope() != self.live {
                return Err(invalid());
            }
            j.peer_input().map(Some)
        })?
        else {
            return Ok(());
        };
        let (local, log) =
            tokio::task::spawn_blocking(move || (log.agreement(&seed, generation), log))
                .await
                .map_err(io::Error::other)?;
        let local = local.map_err(io::Error::other)?;
        let current = |j: &Journal| {
            ready(j)
                && j.confirmed_head().as_ref() == Some(&local.tag)
                && self.generation.load(Ordering::Acquire) == generation
        };
        if !disk.with(|j| Ok(current(j)))? {
            return Ok(());
        }
        let request = self
            .client
            .post(format!("{}/agreement", self.url))
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&local)?);
        #[derive(Deserialize)]
        struct Reply {
            peers: Vec<Agreement>,
        }
        let bytes = match self.request(request, 128 << 10).await {
            Ok(bytes) => bytes,
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::ConnectionAborted
                        | io::ErrorKind::AlreadyExists
                        | io::ErrorKind::WouldBlock
                ) =>
            {
                return Ok(())
            }
            Err(e) => return Err(e),
        };
        let Reply { peers } = serde_json::from_slice(&bytes)?;
        if peers.len() > 64 {
            return Err(invalid());
        }
        if peers.is_empty() {
            return Ok(());
        }
        let own = local.clone();
        let (result, peers) =
            tokio::task::spawn_blocking(move || (compare(&log, &own, &peers), peers))
                .await
                .map_err(io::Error::other)?;
        let Some(conflict) = result else {
            return Ok(());
        };
        let checked = if conflict {
            let Some(replay) = disk.with(|j| Ok(current(j).then(|| j.recheck())))? else {
                return Ok(());
            };
            let own = local.clone();
            tokio::task::spawn_blocking(move || {
                let rebuilt = replay?()?;
                let agrees = compare(&rebuilt, &own, &peers) == Some(false);
                Ok::<_, io::Error>(agrees.then_some(rebuilt))
            })
            .await
            .map_err(io::Error::other)
            .and_then(std::convert::identity)
        } else {
            Ok(None)
        };
        disk.with(|j| {
            if !current(j) {
                return Ok(());
            }
            resolve(j, conflict, checked)
        })
    }
}

fn resolve(j: &mut Journal, conflict: bool, checked: io::Result<Option<Log>>) -> io::Result<()> {
    match checked {
        Ok(rebuilt) => j.verdict(conflict && rebuilt.is_none(), rebuilt),
        Err(error) => {
            // An authenticated conflict remains unresolved if its
            // original bytes cannot be read. Keep recording locally.
            j.verdict(true, None)?;
            Err(error)
        }
    }
}

impl Relay {
    pub fn agreement_due(&self, j: &Journal) -> bool {
        ready(j)
            && self.agreement.0.as_ref().is_none_or(|(tag, when)| {
                j.confirmed_head().as_ref() != Some(tag)
                    || when.elapsed() >= Duration::from_secs(300)
            })
    }

    pub async fn agreement(&mut self, disk: &Mutex<Journal>) -> io::Result<()> {
        {
            let j = disk.lock().map_err(|_| invalid())?;
            if !self.agreement_due(&j) {
                return Ok(());
            }
            self.agreement.0 = j.confirmed_head().map(|tag| (tag, Instant::now()));
        }
        self.feed.agreement(Storage::Tablet(disk)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{log::Batch, Provenance};

    #[test]
    fn a_persistent_hold_protects_the_install_but_not_local_recording() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let open = || Journal::open(root.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
        let mut j = open()?;
        let writer = "02".repeat(16);
        let mut first = Batch::default();
        first
            .put("api/key".to_owned(), None, Some(vec![1]))
            .unwrap();
        let basis = j.publish("edit", first)?;
        j.attach(&writer, Provenance::Editor, Some(&basis))?;
        let mut update = Batch::default();
        update.put("api/peer".into(), None, Some(vec![2])).unwrap();
        j.publish("edit", update)?;
        j.confirm(&j.inventory())?;
        let delivery = j.delivery(&writer, false)?.unwrap();
        let (log, seed, generation) = j.peer_input()?;
        let own = log.agreement(&seed, generation).unwrap();
        let remote = log.agreement(&[8; 32], generation).unwrap();
        assert_eq!(
            compare(&log, &own, std::slice::from_ref(&remote)),
            Some(false)
        );
        let mut forged = remote.clone();
        forged.sealed = "00".repeat(100);
        assert_eq!(compare(&log, &own, &[forged]), None);
        let rebuilt = j.recheck()?()?;
        assert_eq!(compare(&rebuilt, &own, &[remote]), Some(false));
        let failure = io::Error::from(io::ErrorKind::UnexpectedEof);
        assert_eq!(
            resolve(&mut j, true, Err(failure)).unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );
        assert!(j.disagreement());
        let held = j.progress();
        j.verdict(true, None)?;
        assert_eq!(held, j.progress());
        assert!(j.stage_delivery(&delivery).is_err());
        assert!(j.begin_cover("cover").is_err());
        let check: window::Check = serde_json::from_value(json!([log.scope(), "00".repeat(16)]))?;
        assert!(check.prove(&j).is_err());
        drop(j);
        let mut j = open()?;
        assert!(j.disagreement());
        assert!(j.delivery(&writer, false).is_err());
        j.capture(&writer, [Ok(("api/local".into(), vec![3]))], || Ok(()))?;
        assert_eq!(j.read("", "api/local")?, Some(vec![3]));
        assert!(j.disagreement());
        j.confirm(&j.inventory())?;
        j.verdict(false, Some(j.recheck()?()?))?;
        let delivery = j.delivery(&writer, false)?.unwrap();
        j.stage_delivery(&delivery)?;
        j.verdict(true, None)?;
        assert!(j.finish_delivery(&delivery, || panic!()).is_err());
        j.verdict(false, None)?;
        j.finish_delivery(&delivery, || Ok(()))?;
        drop(j);
        assert!(!open()?.disagreement());
        Ok(())
    }
}
