//! A checkpoint is an acceleration of an exact selection. A historical
//! selection that cuts through it falls back to the original saves.
use super::*;
use delta::Cached;

#[derive(Clone, Serialize, Deserialize, Default)]
pub(super) struct Prefix {
    pub have: Vec<Have>,
    pub values: BTreeMap<String, Cached>,
    pub first: BTreeMap<String, Rank>,
    pub last: BTreeMap<String, Rank>,
}

#[derive(Serialize, Deserialize)]
struct Snapshot {
    rules: u8,
    tag: String,
    hash: String,
    timeline: Vec<(Rank, Receipt)>,
    origins: BTreeMap<(String, String, u64), (Clock, String)>,
    prefix: Prefix,
    // Moves need an ordered prefix. Keep field assignments and unresolved
    // inputs when reducing them to their current value would lose evidence.
    history: BTreeMap<String, Path>,
}

#[derive(Serialize, Deserialize)]
struct Signed {
    writer: String,
    signature: String,
    generation: u32,
    #[serde(with = "serde_bytes")]
    data: Vec<u8>,
}

fn signature(scope: &str, who: &str, generation: u32, data: &[u8]) -> String {
    format!(
        "weft/summary/3\n{scope}\n{who}\n{generation}\n{}",
        Vault::id(data)
    )
}

impl Log {
    // A page restarted by an archive append needs its original receipt
    // even after removal. Use the index to skip idle work before copying
    // the log. The encoder still checks every assignment below.
    pub(crate) fn can_checkpoint(&self) -> bool {
        self.restarts.is_empty()
            && self.waiting.is_empty()
            && self.fork.is_none()
            && !self.timeline.is_empty()
    }

    pub fn checkpoint(&self, seed: &[u8; 32], generation: u32) -> R<(Checkpoint, Objects)> {
        if !self.can_checkpoint() {
            return Err(HISTORY);
        }
        let scope = self.scope();
        let mut prefix = Prefix {
            have: self.have(),
            ..Default::default()
        };
        let mut history = BTreeMap::new();
        let evidence = &self.photo_markers().evidence;
        let page_backups = self
            .backup_pages()
            .into_values()
            .map(|p| format!("{p}/ink"))
            .collect::<BTreeSet<_>>();
        let paper = self.paper_scope(None)?;
        for (name, path) in &self.paths {
            let mut rank = path.last_key_value().map(|(r, _)| r);
            rank = rank.max(self.prefix.as_ref().and_then(|p| p.last.get(name)));
            let Some(last) = rank else {
                return Err(INVALID);
            };
            // A summary attests the edit with the checkpoint writer. Keep
            // the original signed migration body for archive appends.
            if path
                .values()
                .any(|v| matches!(v.data, Change::ArchiveAppend(..)))
            {
                return Err(HISTORY);
            }
            // A later recognized sidecar cannot vouch for earlier
            // unknown values. Preserve each assignment as evidence.
            let reduce = !name.starts_with("native/")
                && !evidence.contains(name)
                && (page_backups.is_empty() || self.base(name).is_some() && path.is_empty()
                    || name != "document" && !page_backups.contains(name))
                && paper.for_key(name).is_none()
                && !matches!(name.as_str(), "content" | "metadata" | "pdf" | "epub")
                // Imported points identify individual writes and reverts.
                // Only renew a reduced prefix if it has no new assignments.
                && (name != timeline::POINT || self.base(name).is_some() && path.is_empty())
                && !(paper::page_key(name)
                    && (self.paths.contains_key("pdf") || self.paths.contains_key("epub")))
                && (path.len() != 1 || !name.ends_with("/ink"))
                && !path.values().any(|v| v.archive)
                && path
                    .values()
                    .all(|v| matches!(v.data, Change::Native(_) | Change::File(_)))
                && !name
                    .strip_suffix("/ink")
                    .is_some_and(|x| self.paths.contains_key(&format!("{x}/overlay")));
            if reduce {
                let start = path
                    .first_key_value()
                    .map(|(r, _)| r)
                    .into_iter()
                    .chain(self.prefix.as_ref().and_then(|p| p.first.get(name)))
                    .min()
                    .ok_or(INVALID)?;
                prefix.first.insert(name.clone(), start.clone());
                prefix.last.insert(name.clone(), last.clone());
                prefix.values.insert(name.clone(), self.view(name, None)?);
            } else {
                if self.base(name).is_some() {
                    return Err(HISTORY);
                }
                let mut retained = path.clone();
                // A summary can be opened without a fetcher for the older
                // external object. Carry its verified original in the
                // existing inline form. The signed Save is never changed.
                for row in retained.values_mut() {
                    if let Change::Opaque(_, file @ delta::File::External(_)) = &mut row.data {
                        if let Some(raw) = file.retained(self) {
                            *file = delta::File::Inline(raw.to_vec());
                        }
                    }
                }
                history.insert(name.clone(), retained);
            }
        }
        let snapshot = Snapshot {
            rules: RULES,
            tag: self.tag(),
            hash: self.state_hash()?,
            timeline: self
                .timeline
                .iter()
                .map(|(r, e)| (r.clone(), e.clone()))
                .collect(),
            origins: self.origins.clone(),
            prefix,
            history,
        };
        let data = wire::encode(&snapshot)?;
        let who = writer(seed);
        let signed = Signed {
            signature: wire::sign(seed, &signature(&scope, &who, generation, &data)),
            writer: who.clone(),
            generation,
            data,
        };
        let mut objects = Objects::new();
        let manifest = wire::frame(
            &self.vault,
            "weft/snapshot/3",
            &wire::encode(&signed)?,
            &mut objects,
        )?;
        let ids = objects.keys().cloned().collect::<Vec<_>>();
        let id = Vault::id(&manifest);
        objects.insert(id.clone(), manifest);
        let text = format!(
            "weft/checkpoint/3\n{scope}\n{who}\n{generation}\n{id}\n{}",
            ids.join(",")
        );
        let checkpoint = Checkpoint {
            id,
            writer: who,
            generation,
            signature: wire::sign(seed, &text),
            objects: ids,
        };
        Ok((checkpoint, objects))
    }

    pub fn checkpoint_objects(&self, id: &str, manifest: &[u8]) -> R<Vec<String>> {
        if manifest.len() > 4 << 20 || Vault::id(manifest) != id {
            return Err(INVALID);
        }
        wire::frame_refs(&self.vault, "weft/snapshot/3", manifest)
    }

    pub fn resume(&mut self, id: &str, objects: &Objects) -> R<()> {
        if !self.timeline.is_empty() {
            return Err(HISTORY);
        }
        let sealed = objects.get(id).ok_or(MISSING)?;
        self.checkpoint_objects(id, sealed)?;
        let (bytes, _) = wire::unframe(&self.vault, "weft/snapshot/3", sealed, objects)?;
        let signed: Signed = wire::decode(&bytes)?;
        let scope = self.scope();
        wire::verify(
            &signed.writer,
            &signature(&scope, &signed.writer, signed.generation, &signed.data),
            &signed.signature,
        )?;
        let snapshot: Snapshot = wire::decode(&signed.data)?;
        if snapshot.rules != RULES
            || snapshot
                .prefix
                .values
                .values()
                .any(|v| matches!(v, Cached::Page(page) if page.needs_original_replay()))
            || snapshot.history.values().any(|path| {
                path.values()
                    .any(|v| matches!(v.data, Change::ArchiveAppend(..)))
            })
        {
            return Err(HISTORY);
        }
        let mut result = Self::new(self.vault.clone());
        result.paths = snapshot.history;
        for (rank, receipt) in snapshot.timeline {
            if rank.stream != scope
                || !rank.valid()
                || !identifier(&receipt.id, 64)
                || result.index.get(&rank.writer, rank.seq).is_some()
                || result.direct(&receipt.id)
                || receipt
                    .legacy
                    .iter()
                    .any(|id| !identifier(id, 64) || id == &receipt.id)
                || !receipt.legacy.is_empty() && receipt.kind != "import"
            {
                return Err(INVALID);
            }
            result.index.check_clock(&rank)?;
            inventory::check(&receipt.seen)?;
            let msg = format!(
                "weft/save/3\n{scope}\n{}\n{}\n{}",
                rank.writer, rank.seq, receipt.id
            );
            wire::verify(&rank.writer, &msg, &receipt.signature)?;
            result.register(rank, receipt);
        }
        if result.index.have != snapshot.prefix.have || result.tag() != snapshot.tag {
            return Err(INVALID);
        }
        result.origins = snapshot.origins;
        for name in snapshot.prefix.values.keys() {
            // Older checkpoints could have reduced an unfamiliar
            // resource to its last value. Replay its signed saves before
            // deciding whether it is safe to omit from installation.
            if name.starts_with("native/") {
                return Err(HISTORY);
            }
            if !key_ok(name) || result.paths.insert(name.clone(), Path::new()).is_some() {
                return Err(INVALID);
            }
        }
        result.prefix = Some(snapshot.prefix);
        if result.state_hash()? != snapshot.hash {
            return Err(INVALID);
        }
        // Earlier summaries can retain the marker but lose the signed page
        // that owned it. Request the original saves before classifying it.
        if result.folded_photo_evidence() {
            return Err(HISTORY);
        }
        *self = result;
        Ok(())
    }
}
