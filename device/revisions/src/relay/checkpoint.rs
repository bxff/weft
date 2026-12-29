//! Produce disposable checkpoints on idle. Neither a checkpoint nor a failed
//! attempt can acknowledge a save or change the tablet's installed selection.
use super::*;
use log::{Log, Objects, PublicationSummary};
use std::{sync::MutexGuard, time::Instant};

const INTERVAL: usize = 256;
const EDIT_BYTES: u64 = 1 << 20;

#[derive(Default)]
pub(super) struct Progress {
    count: usize,
    inspected: usize,
    pending_bytes: u64,
    latest: Option<String>,
    // A confirmed journal can restart without an exchange. An unseen
    // inventory is different from a known empty list of checkpoints.
    head_checked: bool,
    failed: Option<(String, Instant)>,
}

impl Progress {
    fn may_attempt(&self, tag: Option<&str>, now: Instant) -> bool {
        tag.is_some_and(|tag| {
            self.failed.as_ref().is_none_or(|(prior, when)| {
                prior != tag || now.saturating_duration_since(*when) >= Duration::from_secs(300)
            })
        })
    }

    pub(super) fn observe(&mut self, head: Option<&String>) {
        self.head_checked = head.is_none() || head == self.latest.as_ref();
    }

    fn due(&self, j: &Journal) -> bool {
        j.log().can_checkpoint()
            && (self.interval_due(j) || !self.head_checked && j.log().revised_projection())
    }

    fn interval_due(&self, j: &Journal) -> bool {
        let new = j.ids().len().saturating_sub(self.count);
        new >= INTERVAL
            || new > 0 && self.pending_bytes + j.edit_bytes(self.inspected, &[]) >= EDIT_BYTES
    }

    fn record(&mut self, id: String, count: usize, inspected: usize, pending_bytes: u64) {
        self.head_checked = true;
        self.latest = Some(id);
        self.count = count;
        self.inspected = inspected;
        self.pending_bytes = pending_bytes;
    }
}

impl Feed {
    async fn summary(&self, id: &str, vault: Vault) -> io::Result<PublicationSummary> {
        let mut log = Log::new(vault);
        let get = |id: &str| self.client.get(format!("{}/objects/{id}", self.url));
        let bytes = self.request(get(id), 4 << 20).await?;
        let pieces = log
            .checkpoint_objects(id, &bytes)
            .map_err(io::Error::other)?;
        let id = id.to_owned();
        let mut objects = Objects::from([(id.clone(), bytes)]);
        for piece in pieces {
            let data = self.request(get(&piece), 4 << 20).await?;
            if Vault::id(&data) != piece {
                return Err(invalid());
            }
            objects.insert(piece, data);
        }
        tokio::task::spawn_blocking(move || {
            log.summary_for_publication(&id, &objects)
                .map_err(io::Error::other)
        })
        .await
        .map_err(io::Error::other)?
    }
}

fn lock(disk: &Mutex<Journal>) -> io::Result<MutexGuard<'_, Journal>> {
    disk.try_lock()
        .map_err(|_| io::ErrorKind::WouldBlock.into())
}

impl Relay {
    pub fn checkpoint_due(&self, j: &Journal) -> bool {
        self.checkpoint.due(j)
            && !j.disagreement()
            && j.fully_confirmed()
            && !j.interrupted()
            && !j.awaiting_key()
            && self
                .checkpoint
                .may_attempt(j.confirmed_head().as_deref(), Instant::now())
    }

    /// The scheduler yields to a new pen save or a real transfer. Keep
    /// expensive serialization and signature checks outside the disk lock.
    pub async fn checkpoint(&mut self, disk: &Mutex<Journal>) -> io::Result<()> {
        let (tag, count, generation, vault) = {
            let j = lock(disk)?;
            if !self.checkpoint_due(&j) {
                return Ok(());
            }
            j.require_agreement()?;
            if j.log().scope() != self.feed.live {
                return Err(invalid());
            }
            let count = j.ids().len();
            (
                j.confirmed_head().ok_or_else(invalid)?,
                count,
                j.inventory().generation,
                j.log().vault().clone(),
            )
        };
        // A pause or foreground transfer can drop this future at any await.
        // Only completed failures should throttle the same selection. A later
        // ordinary exchange can retry without waking an idle tablet.
        let result = self
            .publish_checkpoint(disk, &tag, count, generation, vault)
            .await;
        self.checkpoint.failed = result.is_err().then(|| (tag, Instant::now()));
        // A peer won the publish race. Leave its receipt alone and
        // reconsider on the next ordinary exchange, with the same backoff.
        match result {
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
            result => result,
        }
    }

    async fn publish_checkpoint(
        &mut self,
        disk: &Mutex<Journal>,
        tag: &str,
        count: usize,
        generation: u32,
        vault: Vault,
    ) -> io::Result<()> {
        let current = |j: &Journal| -> io::Result<()> {
            j.require_agreement()?;
            if j.ids().len() != count
                || self.feed.generation.load(Ordering::Acquire) != generation
                || !j.fully_confirmed()
                || j.awaiting_key()
                || j.interrupted()
                || j.confirmed_head().as_deref() != Some(tag)
            {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            Ok(())
        };
        let (inventory, _) = self.feed.inventory().await?;
        if inventory.tag != tag || inventory.generation != generation {
            return Ok(());
        }
        // After a restart, or after a browser publishes, verify the most
        // recent checkpoint before deciding how many saves still need one.
        self.checkpoint.observe(inventory.checkpoints.first());
        let mut refused = None;
        for id in inventory.checkpoints.iter().take(2) {
            if Some(id) == self.checkpoint.latest.as_ref() {
                break;
            }
            let (have, previous, n) = match self.feed.summary(id, vault.clone()).await {
                // Thinning can expire the manifest between inventory and
                // download. Try the newest remaining entry in that inventory.
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Ok(PublicationSummary::Obsolete(selection)) => {
                    // A missing latest manifest may already have been
                    // replaced. The fallback is only useful for accounting.
                    if Some(id) != inventory.checkpoints.first()
                        || !self.agreement.verified(tag, generation)
                    {
                        return Ok(());
                    }
                    refused = Some((selection, format!("{tag}:{id}")));
                    break;
                }
                Ok(PublicationSummary::Current { have, tag, count }) => (have, tag, count),
                Err(error) => return Err(error),
            };
            let j = lock(disk)?;
            current(&j)?;
            if previous == tag || j.log().fingerprint(&have).is_ok_and(|v| v == previous) {
                // A peer checkpoint need not be a prefix of our arrival
                // order. Account for gaps once, then inspect only new rows.
                let pending = if n == count {
                    0
                } else {
                    j.edit_bytes(0, &have)
                };
                self.checkpoint.record(id.clone(), n, count, pending);
                if !self.checkpoint.due(&j) {
                    return Ok(());
                }
                break;
            }
        }
        let snapshot = {
            let j = lock(disk)?;
            current(&j)?;
            // A disappeared object or a new inventory is not proof that a
            // small book needs a new checkpoint. Only a verified refusal
            // may advance the normal count/size schedule.
            if refused.is_none() && !self.checkpoint.interval_due(&j) {
                self.checkpoint.head_checked = true;
                return Ok(());
            }
            j.log().clone()
        };
        let (proof, guard) = refused.unzip();
        let (info, objects) = tokio::task::spawn_blocking(move || {
            // Compare the refused selection on the one snapshot we already
            // need to seal, outside the journal lock, before any upload.
            if let Some(selection) = proof {
                selection.check(&snapshot)?;
            }
            snapshot.checkpoint(&crate::random()?, generation)
        })
        .await
        .map_err(io::Error::other)?
        .map_err(io::Error::other)?;
        for (id, bytes) in objects {
            current(&*lock(disk)?)?;
            self.feed.stage_object(&id, bytes, generation).await?;
        }
        current(&*lock(disk)?)?;
        let mut req = self
            .feed
            .client
            .post(format!("{}/checkpoints", self.feed.url))
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&info)?);
        if let Some(guard) = guard {
            // The save tag alone cannot detect a concurrent replacement.
            req = req.header("if-match", guard);
        }
        let reply = self.feed.write(req, 1024, None).await?;
        if serde_json::from_slice::<serde_json::Value>(&reply)?["ok"] != true {
            return Err(invalid());
        }
        self.checkpoint.record(info.id, count, count, 0);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::log::Batch;

    #[test]
    fn restart_without_an_exchange_checks_the_peers_format_checkpoint() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let open = || Journal::open(dir.path(), Vault::new(&[61; 16], &[62; 32]).unwrap());
        #[derive(Deserialize)]
        struct Fixture {
            saves: Vec<Save>,
        }
        let fixture: Fixture =
            serde_json::from_str(include_str!("../../previous-format.fixture.json"))?;
        let mut j = open()?;
        for save in fixture.saves {
            j.receive(&save, &Objects::new())?;
        }
        j.confirm(&j.inventory())?;
        drop(j);

        // The relay is allowed to replace its manifest without adding a save.
        // Reopening a confirmed journal doesn't require another save exchange.
        let j = open()?;
        assert!(j.fully_confirmed());
        assert!(j.pending_keys().is_empty());
        assert!(j.log().revised_projection());
        let mut progress = Progress::default();
        assert!(!progress.interval_due(&j));
        assert!(progress.due(&j));
        // Nothing to check on an explicitly empty inventory or after
        // verifying this manifest. A new manifest must rearm the check.
        progress.observe(None);
        assert!(!progress.due(&j));
        let winner = String::from("winner");
        progress.observe(Some(&winner));
        assert!(progress.due(&j));
        progress.record(winner.clone(), 2, 2, 0);
        assert!(!progress.due(&j));
        progress.observe(Some(&winner));
        assert!(!progress.due(&j));
        progress.observe(Some(&String::from("different")));
        assert!(progress.due(&j));
        Ok(())
    }

    #[test]
    fn a_checkpoint_failure_backs_off_only_the_same_confirmed_selection() {
        let now = Instant::now();
        let mut progress = Progress::default();
        assert!(!progress.may_attempt(None, now));
        assert!(progress.may_attempt(Some("current"), now));
        progress.failed = Some(("current".into(), now));
        assert!(!progress.may_attempt(Some("current"), now + Duration::from_secs(299)));
        assert!(progress.may_attempt(Some("current"), now + Duration::from_secs(300)));
        assert!(progress.may_attempt(Some("new"), now));
    }

    #[test]
    fn checkpoint_counts_distinct_saves_and_skips_external_data() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let mut j = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
        let mut progress = Progress::default();
        let mut source = Batch::default();
        source
            .put("api/file".into(), None, Some(vec![42; 2 << 20]))
            .unwrap();
        let first = j.publish("edit", source)?;
        let (packet, objects) = j.package(&first)?;
        assert!(!objects.is_empty());
        j.receive(&packet, &objects)?;
        assert!(!progress.due(&j));
        let mut value = None;
        for n in 2..=256_u32 {
            let mut batch = Batch::default();
            let next = Some(n.to_be_bytes().to_vec());
            batch.put("api/tick".into(), value, next.clone()).unwrap();
            value = next;
            j.publish("edit", batch)?;
            assert_eq!(progress.due(&j), n == 256);
        }
        let mut have = j.log().have();
        have[0].ranges[0].0 += 1;
        let bytes = j.edit_bytes(0, &have);
        assert!(bytes > 0 && bytes < EDIT_BYTES);
        progress.record("prior".into(), 255, 256, bytes);
        assert!(!progress.due(&j));
        assert_eq!(j.edit_bytes(256, &[]), 0);
        Ok(())
    }
}
