//! Produce disposable checkpoints on idle. Neither a checkpoint nor a failed
//! attempt can acknowledge a save or change the tablet's installed selection.
use super::*;
use log::{Log, Objects};

const INTERVAL: usize = 256;
const EDIT_BYTES: u64 = 1 << 20;

#[derive(Default)]
pub(super) struct Progress {
    count: usize,
    inspected: usize,
    pending_bytes: u64,
    latest: Option<String>,
    attempted: Option<String>,
}

impl Progress {
    fn due(&self, j: &Journal) -> bool {
        let new = j.ids().len().saturating_sub(self.count);
        new >= INTERVAL
            || new > 0 && self.pending_bytes + j.edit_bytes(self.inspected, &[]) >= EDIT_BYTES
    }

    fn record(&mut self, id: String, count: usize, inspected: usize, pending_bytes: u64) {
        self.latest = Some(id);
        self.count = count;
        self.inspected = inspected;
        self.pending_bytes = pending_bytes;
    }
}

impl Feed {
    async fn summary(&self, id: &str, vault: Vault) -> io::Result<(Vec<Have>, String, usize)> {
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
            log.resume(&id, &objects).map_err(io::Error::other)?;
            Ok((log.have(), log.tag(), log.versions().len()))
        })
        .await
        .map_err(io::Error::other)?
    }
}

impl Relay {
    pub fn checkpoint_due(&self, j: &Journal) -> bool {
        self.checkpoint.due(j)
            && !j.disagreement()
            && j.fully_confirmed()
            && !j.interrupted()
            && !j.awaiting_key()
            && self.checkpoint.attempted != j.confirmed_head()
    }

    /// The scheduler yields to a new pen save or a real transfer. Keep
    /// expensive serialization and signature checks outside the disk lock.
    pub async fn checkpoint(&mut self, disk: &Mutex<Journal>) -> io::Result<()> {
        let lock = || {
            disk.try_lock()
                .map_err(|_| io::Error::from(io::ErrorKind::WouldBlock))
        };
        let (tag, count, generation, vault) = {
            let j = lock()?;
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
        self.checkpoint.attempted = Some(tag.clone());
        let current = |j: &Journal| -> io::Result<()> {
            j.require_agreement()?;
            if j.ids().len() != count
                || self.feed.generation.load(Ordering::Acquire) != generation
                || j.interrupted()
                || j.confirmed_head().as_ref() != Some(&tag)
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
        for id in inventory.checkpoints.iter().take(2) {
            if Some(id) == self.checkpoint.latest.as_ref() {
                break;
            }
            let (have, previous, n) = match self.feed.summary(id, vault.clone()).await {
                // Thinning can expire the manifest between inventory and
                // download. Try the newest remaining entry in that inventory.
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                result => result?,
            };
            let j = lock()?;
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
            let j = lock()?;
            current(&j)?;
            j.log().clone()
        };
        let (info, objects) =
            tokio::task::spawn_blocking(move || snapshot.checkpoint(&crate::random()?, generation))
                .await
                .map_err(io::Error::other)?
                .map_err(io::Error::other)?;
        for (id, bytes) in objects {
            current(&*lock()?)?;
            self.feed.stage_object(&id, bytes, generation).await?;
        }
        current(&*lock()?)?;
        let req = self
            .feed
            .client
            .post(format!("{}/checkpoints", self.feed.url))
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&info)?);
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
