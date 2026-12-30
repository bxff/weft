//! A checkpoint is an acceleration of an exact selection. A historical
//! selection that cuts through it falls back to the original saves.
use super::*;
use delta::Cached;

#[cfg(all(test, unix, feature = "relay"))]
mod legacy;
#[cfg(all(test, unix, feature = "relay"))]
mod replacement;

#[derive(Clone, Serialize, Deserialize, Default)]
pub(super) struct Prefix {
    pub have: Vec<Have>,
    pub values: BTreeMap<String, Cached>,
    pub first: BTreeMap<String, Rank>,
    pub last: BTreeMap<String, Rank>,
}

type Origins = BTreeMap<(String, String, u64), (Clock, String)>;

#[derive(Serialize, Deserialize)]
struct Snapshot {
    rules: u8,
    tag: String,
    hash: String,
    timeline: Vec<(Rank, Receipt)>,
    origins: Origins,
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

#[cfg(all(unix, feature = "relay"))]
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PublicationSummary {
    Current {
        have: Vec<Have>,
        tag: String,
        count: usize,
    },
    Obsolete(RefusedSelection),
}

// A refused summary cannot contribute coverage or cached pages.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct RefusedSelection {
    pub(super) have: Vec<Have>,
    tag: String,
    origins: Origins,
}

#[cfg(any(target_arch = "wasm32", all(unix, feature = "relay")))]
impl RefusedSelection {
    pub(crate) fn check(&self, confirmed: &Log) -> R<()> {
        if confirmed.prefix.is_some() || !confirmed.can_checkpoint() {
            return Err(HISTORY);
        }
        // Main's fingerprint authenticates the publication receipts. The
        // inherited clocks and commitments also have to match our replay
        // of the original merge bodies, even for the very same Main tag.
        if confirmed.fingerprint(&self.have)? != self.tag {
            return Err(INVALID);
        }
        if self.have == confirmed.index.have {
            return (self.origins == confirmed.origins)
                .then_some(())
                .ok_or(INVALID);
        }
        if self
            .origins
            .iter()
            .any(|(at, proof)| confirmed.origins.get(at) != Some(proof))
        {
            return Err(INVALID);
        }
        // A reduced page can omit its assignment history. Check the
        // reverse direction against the local publications in this subset
        // so a missing branch origin cannot evade the comparison above.
        let scope = confirmed.scope();
        for (at, row) in confirmed.paths.values().flatten() {
            if at.stream != scope
                && row.publications.iter().any(|p| p.in_set(&self.have))
                && !self
                    .origins
                    .contains_key(&(at.stream.clone(), at.writer.clone(), at.seq))
            {
                return Err(INVALID);
            }
        }
        Ok(())
    }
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

    // pending_keys() already materializes these pages during an ordinary
    // exchange. Only look for existing witnesses, never decode an entire
    // notebook again just to schedule idle work.
    #[cfg(any(target_arch = "wasm32", all(unix, feature = "relay")))]
    pub(crate) fn revised_projection(&self) -> bool {
        self.generation() > 0
            || self
                .paths
                .range("native/".to_owned()..)
                .next()
                .is_some_and(|(name, _)| name.starts_with("native/"))
            || self
                .cache
                .borrow()
                .values()
                .any(|v| matches!(&v.value, Cached::Page(page) if page.extended_evidence()))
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
            // Replaying the observed column is the only way older readers
            // can independently reconstruct the position of a future mark.
            let reduced = reduce.then(|| self.view(name, None)).transpose()?;
            if let Some(value) =
                reduced.filter(|v| !matches!(v, Cached::Page(p) if p.retain_column()))
            {
                let start = path
                    .first_key_value()
                    .map(|(r, _)| r)
                    .into_iter()
                    .chain(self.prefix.as_ref().and_then(|p| p.first.get(name)))
                    .min()
                    .ok_or(INVALID)?;
                prefix.first.insert(name.clone(), start.clone());
                prefix.last.insert(name.clone(), last.clone());
                prefix.values.insert(name.clone(), value);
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

    #[cfg(all(unix, feature = "relay"))]
    pub(crate) fn summary_for_publication(
        &mut self,
        id: &str,
        objects: &Objects,
    ) -> R<PublicationSummary> {
        match self.check_and_resume(id, objects, true)? {
            Some(selection) => Ok(PublicationSummary::Obsolete(selection)),
            None => Ok(PublicationSummary::Current {
                have: self.have(),
                tag: self.tag(),
                count: self.timeline.len(),
            }),
        }
    }

    pub fn resume(&mut self, id: &str, objects: &Objects) -> R<()> {
        match self.check_and_resume(id, objects, false)? {
            None => Ok(()),
            Some(_) => Err(HISTORY),
        }
    }

    // Inherited changes retain their branch rank. Main authenticates the
    // publication that carried them, so the source and the signed receipt
    // need not have the same rank. Mirror the checks in receive().
    fn published_original(&self, scope: &str, key: &str) -> bool {
        let Some(path) = self.paths.get(key) else {
            return false;
        };
        let mut original = false;
        for (at, row) in path {
            let Change::Native(edit) = &row.data else {
                continue;
            };
            if row.archive {
                continue;
            }
            let origin = (at.stream.clone(), at.writer.clone(), at.seq);
            if !at.valid()
                || self
                    .origins
                    .get(&origin)
                    .is_none_or(|(clock, id)| *clock != at.clock || !identifier(id, 64))
                || row.publications.is_empty()
            {
                return false;
            }
            for published in &row.publications {
                let Some(receipt) = self.timeline.get(published) else {
                    return false;
                };
                if !receipt.changed.iter().any(|name| name == key)
                    || at != published
                        && (at.stream == scope
                            || at.clock >= published.clock
                            || !matches!(
                                receipt.kind.as_str(),
                                "update" | "merge" | "guest" | "import"
                            ))
                {
                    return false;
                }
            }
            original |= edit.original().is_some();
        }
        original
    }

    pub(super) fn check_and_resume(
        &mut self,
        id: &str,
        objects: &Objects,
        for_publication: bool,
    ) -> R<Option<RefusedSelection>> {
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
            || snapshot.history.values().any(|path| {
                path.values()
                    .any(|v| matches!(v.data, Change::ArchiveAppend(..)))
            })
        {
            return Err(HISTORY);
        }
        // The signed account generation can advance independently of
        // this notebook's key. Verify its state hash with the key that
        // authenticated the manifest. A superseded key can authorize no
        // live prefix, only a check against a separate replay of originals.
        let key = self.vault.generation(sealed)?;
        let mut obsolete = key + 1 != self.vault.keys.len();
        if obsolete && !for_publication {
            return Err(HISTORY);
        }
        for value in snapshot.prefix.values.values() {
            let Cached::Page(page) = value else { continue };
            if page.needs_original_replay() {
                // Either this predates movement witnesses or the prior
                // projection is internally consistent. A broken modern
                // witness never authorizes an early replacement.
                if !for_publication
                    || page.has_omitted_format()
                    || !page.predates_move_evidence()
                        && ink::native_apply(Some(page), &[]).as_ref() != Some(page)
                {
                    return Err(HISTORY);
                }
                obsolete = true;
            }
        }
        let mut result = Self::new(self.vault.clone());
        result.vault.keys.truncate(key + 1);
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
                if !for_publication {
                    return Err(HISTORY);
                }
                obsolete = true;
            }
            if !key_ok(name) || result.paths.insert(name.clone(), Path::new()).is_some() {
                return Err(INVALID);
            }
        }
        result.prefix = Some(snapshot.prefix);
        let matches = result.state_hash()? == snapshot.hash;
        if !matches && !for_publication {
            return Err(INVALID);
        }
        // Earlier summaries can retain the marker but lose the signed page
        // that owned it. Request the original saves before classifying it.
        if result.folded_photo_evidence() {
            if !for_publication {
                return Err(HISTORY);
            }
            obsolete = true;
        }
        if !matches || obsolete {
            // Never credit a refused summary with even one receipt. Check
            // its origins before permitting publication from another log.
            if !result.can_checkpoint()
                || !identifier(&snapshot.hash, 64)
                || result.timeline.iter().any(|(rank, receipt)| {
                    result
                        .origins
                        .get(&(rank.stream.clone(), rank.writer.clone(), rank.seq))
                        .is_none_or(|(clock, id)| *clock != rank.clock || id != &receipt.id)
                })
            {
                return Err(INVALID);
            }
            if !matches {
                // With retained ink (overlays, PDFs, backups), only the
                // signed hash records the old projection. Require the
                // replay itself to prove an omitted command starting
                // from an original, never a witness in a cached prefix.
                let rewritten = result.cache.borrow().iter().any(|(key, value)| {
                    matches!(&value.value, Cached::Page(page) if page.has_omitted_format())
                        && key.ends_with("/ink")
                        && result.base(key).is_none()
                        && result.published_original(&scope, key)
                });
                if !rewritten {
                    return Err(INVALID);
                }
            }
            return Ok(Some(RefusedSelection {
                have: result.index.have,
                tag: snapshot.tag,
                origins: result.origins,
            }));
        }
        *self = result;
        Ok(None)
    }
}
