//! A comparison is meaningful only for the same, fully acknowledged saves.
//! A peer report can hold an install. It can never supply replacement data.
use super::*;
use log::{Agreement, Comparison, Log};
use std::time::Instant;

#[derive(Default)]
pub(super) struct Scan {
    attempted: Option<(String, u32, Instant)>,
    checked: bool,
}

impl Scan {
    fn recent(&self, tag: &str, generation: u32) -> bool {
        self.attempted.as_ref().is_some_and(|(last, epoch, when)| {
            last == tag && *epoch == generation && when.elapsed() < Duration::from_secs(300)
        })
    }

    pub(super) fn verified(&self, tag: &str, generation: u32) -> bool {
        self.checked && self.recent(tag, generation)
    }
}

fn ready(j: &Journal) -> bool {
    j.fully_confirmed()
        && !j.awaiting_key()
        && (j.disagreement() || !j.interrupted())
        && j.confirmed_head().is_some()
}

#[derive(Debug, PartialEq, Eq)]
enum Verdict {
    Waiting,
    Matched,
    Invalid,
    Conflict,
}

// A valid empty response is enough to refresh an undisputed checkpoint
// on a single device. Only a peer match can clear an existing hold.
fn compare(log: &Log, local: &Agreement, peers: &[Agreement]) -> Verdict {
    let mut verdict = Verdict::Waiting;
    for peer in peers {
        if peer.generation != local.generation
            || peer.writer == local.writer
            || peer.tag != local.tag
        {
            continue;
        }
        match log.compare(peer) {
            Ok(Comparison::Conflict) => return Verdict::Conflict,
            Ok(Comparison::Equal | Comparison::NormalizedOnly) => {
                if verdict == Verdict::Waiting {
                    verdict = Verdict::Matched;
                }
            }
            Ok(Comparison::DifferentVersion) => {}
            Err(_) => verdict = Verdict::Invalid,
        }
    }
    verdict
}

impl Feed {
    pub(super) async fn agreement(
        &self,
        mut disk: Storage<'_>,
    ) -> io::Result<Option<(String, u32)>> {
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
            return Ok(None);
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
            return Ok(None);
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
                return Ok(None)
            }
            Err(e) => return Err(e),
        };
        let Reply { peers } = serde_json::from_slice(&bytes)?;
        if peers.len() > 4 {
            return Err(invalid());
        }
        let (verdict, peers) = if peers.is_empty() {
            (Verdict::Waiting, peers)
        } else {
            let own = local.clone();
            tokio::task::spawn_blocking(move || (compare(&log, &own, &peers), peers))
                .await
                .map_err(io::Error::other)?
        };
        let checked = if verdict == Verdict::Conflict {
            let Some(replay) = disk.with(|j| Ok(current(j).then(|| j.recheck())))? else {
                return Ok(None);
            };
            let own = local.clone();
            tokio::task::spawn_blocking(move || {
                let rebuilt = replay?()?;
                let agrees = compare(&rebuilt, &own, &peers) == Verdict::Matched;
                Ok::<_, io::Error>(agrees.then_some(rebuilt))
            })
            .await
            .map_err(io::Error::other)
            .and_then(std::convert::identity)
        } else {
            Ok(None)
        };
        let verified = disk.with(|j| {
            if !current(j) {
                return Ok(false);
            }
            resolve(j, verdict, checked)
        })?;
        Ok(verified.then_some((local.tag, generation)))
    }
}

fn resolve(
    j: &mut Journal,
    verdict: Verdict,
    checked: io::Result<Option<Log>>,
) -> io::Result<bool> {
    match verdict {
        Verdict::Invalid => return Ok(false),
        Verdict::Waiting => return Ok(!j.disagreement()),
        Verdict::Matched | Verdict::Conflict => {}
    }
    match checked {
        Ok(rebuilt) => j.verdict(verdict == Verdict::Conflict && rebuilt.is_none(), rebuilt)?,
        Err(error) => {
            // An authenticated conflict remains unresolved if its
            // original bytes cannot be read. Keep recording locally.
            j.verdict(true, None)?;
            return Err(error);
        }
    }
    Ok(!j.disagreement())
}

impl Relay {
    pub fn agreement_due(&self, j: &Journal) -> bool {
        ready(j)
            && j.confirmed_head().is_some_and(|tag| {
                !self
                    .agreement
                    .recent(&tag, self.feed.generation.load(Ordering::Acquire))
            })
    }

    pub async fn agreement(&mut self, disk: &Mutex<Journal>) -> io::Result<()> {
        {
            let j = disk.lock().map_err(|_| invalid())?;
            if !self.agreement_due(&j) {
                return Ok(());
            }
            let generation = self.feed.generation.load(Ordering::Acquire);
            self.agreement.attempted = j
                .confirmed_head()
                .map(|tag| (tag, generation, Instant::now()));
            self.agreement.checked = false;
        }
        if let Some((tag, generation)) = self.feed.agreement(Storage::Tablet(disk)).await? {
            self.agreement.checked = self.agreement.recent(&tag, generation);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{log::Batch, Provenance};

    #[test]
    fn prior_format_peer_cannot_create_or_clear_a_hold_across_restart() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let open = || Journal::open(root.path(), Vault::new(&[61; 16], &[62; 32]).unwrap());
        let mut j = open()?;
        #[derive(Deserialize)]
        struct Fixture {
            saves: Vec<Save>,
        }
        let fixture: Fixture =
            serde_json::from_str(include_str!("../../previous-format.fixture.json"))?;
        for save in fixture.saves {
            j.receive(&save, &log::Objects::new())?;
        }
        j.confirm(&j.inventory())?;
        // Recorded with the previous WASM reader on the same signed saves
        // (test seed 0x48). It emitted a 637-byte page, now 604 bytes.
        let old: Agreement = serde_json::from_str(include_str!(
            "../../../../fixtures/format-origin-v1.agreement.json"
        ))?;
        let (log, seed, generation) = j.peer_input()?;
        let ours = log.agreement(&seed, generation).unwrap();
        assert_eq!(old.tag, ours.tag);
        assert_eq!(old.generation, generation);
        assert_eq!(old.writer, log::writer(&[0x48; 32]));
        assert_eq!(log.compare(&old), Ok(Comparison::DifferentVersion));
        let mut tampered = old.clone();
        tampered.writer = log::writer(&[0x50; 32]);
        assert!(log.compare(&tampered).is_err());
        let prior = std::slice::from_ref(&old);
        let waiting = compare(&log, &ours, prior);
        assert_eq!(waiting, Verdict::Waiting);
        assert!(resolve(&mut j, waiting, Ok(None))?);
        assert!(!j.install_blocked());
        assert!(!resolve(&mut j, Verdict::Conflict, Ok(None))?);
        drop(j);
        let mut j = open()?;
        let replay = j.recheck()?()?;
        let held = j.progress();
        assert!(!resolve(&mut j, compare(&replay, &ours, prior), Ok(None))?);
        assert_eq!(j.progress(), held);
        assert!(j.install_blocked());
        let current = replay.agreement(&[0x49; 32], generation).unwrap();
        let matched = compare(&replay, &ours, &[old, current]);
        assert_eq!(matched, Verdict::Matched);
        assert!(resolve(&mut j, matched, Ok(None))?);
        assert_ne!(j.progress(), held);
        drop(j);
        assert!(!open()?.install_blocked());
        Ok(())
    }

    #[test]
    fn a_throttled_attempt_is_not_proof_of_a_current_comparison() {
        let mut scan = Scan {
            attempted: Some(("selection".into(), 3, Instant::now())),
            checked: false,
        };
        assert!(scan.recent("selection", 3));
        assert!(!scan.verified("selection", 3));
        scan.checked = true;
        assert!(scan.verified("selection", 3));
        assert!(!scan.verified("selection", 4));
        assert!(!scan.verified("another", 3));
    }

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
            Verdict::Matched
        );
        let mut forged = remote.clone();
        forged.sealed = "00".repeat(100);
        assert_eq!(
            compare(&log, &own, std::slice::from_ref(&forged)),
            Verdict::Invalid
        );
        assert_eq!(
            compare(&log, &own, &[remote.clone(), forged]),
            Verdict::Invalid
        );
        assert_eq!(compare(&log, &own, &[]), Verdict::Waiting);
        let rebuilt = j.recheck()?()?;
        assert_eq!(compare(&rebuilt, &own, &[remote]), Verdict::Matched);
        let failure = io::Error::from(io::ErrorKind::UnexpectedEof);
        assert_eq!(
            resolve(&mut j, Verdict::Conflict, Err(failure))
                .unwrap_err()
                .kind(),
            io::ErrorKind::UnexpectedEof
        );
        assert!(j.disagreement());
        let held = j.progress();
        j.verdict(true, None)?;
        assert_eq!(held, j.progress());
        assert!(j.stage_delivery(&delivery).is_err());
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
