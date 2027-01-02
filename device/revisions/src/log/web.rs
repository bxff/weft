//! Synchronous bindings. A browser can allocate a sequence, seal one save,
//! and commit the exact bytes inside a single IndexedDB transaction.
use super::*;
use std::collections::VecDeque;
use wasm_bindgen::prelude::*;

fn json(value: &impl Serialize) -> R<String> {
    serde_json::to_string(value).map_err(|_| INVALID)
}
fn parse<'a, T: Deserialize<'a>>(s: &'a str) -> R<T> {
    serde_json::from_str(s).map_err(|_| INVALID)
}

#[wasm_bindgen]
#[derive(Default)]
pub struct Blobs(Objects);
#[wasm_bindgen]
impl Blobs {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn add(&mut self, id: &str, bytes: Vec<u8>) -> R<()> {
        if bytes.len() > 4 << 20 || Vault::id(&bytes) != id {
            return Err(INVALID);
        }
        self.0.insert(id.to_string(), bytes);
        Ok(())
    }
    pub fn ids(&self) -> Vec<String> {
        self.0.keys().cloned().collect()
    }
    pub fn take(&mut self, id: &str) -> R<Vec<u8>> {
        self.0.remove(id).ok_or(MISSING)
    }
}
impl Blobs {
    fn read(&self, id: &str) -> R<Vec<u8>> {
        self.0.get(id).cloned().ok_or(MISSING)
    }
}

// Share compiled code only. The disposable worker has its own Wasm memory.
#[wasm_bindgen]
pub fn compiled_module() -> JsValue {
    wasm_bindgen::module()
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "Map<string, Uint8Array>")]
    pub type PaperObjects;
    #[wasm_bindgen(method, structural, catch)]
    fn get(this: &PaperObjects, id: &str) -> Result<Option<Vec<u8>>, JsValue>;
}

// Fetch one ciphertext at a time. Chunks::read verifies every object ID,
// authenticated chunk, length and final digest before returning any bytes.
#[wasm_bindgen]
pub fn read_pdf(vault: &Vault, plan: &str, objects: &PaperObjects) -> R<Vec<u8>> {
    let paper: wire::Chunks = parse(plan)?;
    paper.read(vault, delta::ASSET, |id| {
        objects.get(id).map_err(|_| MISSING)?.ok_or(MISSING)
    })
}

// A partial read never touches the live timeline, outbox or cached files.
#[wasm_bindgen]
pub struct OpeningPaper {
    vault: Vault,
    save: Save,
    chunks: wire::Chunks,
    cursor: wire::Cursor,
    bytes: Vec<u8>,
}

#[wasm_bindgen]
impl OpeningPaper {
    pub fn step(&mut self, log: &mut ClientLog, objects: &PaperObjects) -> R<Option<bool>> {
        let piece = self
            .chunks
            .next(&mut self.cursor, &self.vault, delta::ASSET, |id| {
                objects.get(id).map_err(|_| MISSING)?.ok_or(MISSING)
            })?;
        match piece {
            wire::Step::Loaded => return Ok(None),
            wire::Step::Plaintext(raw) => {
                self.bytes.extend_from_slice(&raw);
                return Ok(None);
            }
            wire::Step::Complete => (),
        }
        if self.bytes.len() != self.chunks.len as usize || !self.bytes.starts_with(b"%PDF-") {
            return Err(INVALID);
        }
        // A concurrent edit may have arrived while reading the paper. Apply
        // the same signed save to the current log, never replace its suffix.
        if self.vault.scope != log.0.vault.scope
            || !self
                .vault
                .keys
                .iter()
                .map(|k| k.id)
                .eq(log.0.vault.keys.iter().map(|k| k.id))
        {
            return Err(INVALID);
        }
        let mut verified = Some((self.chunks.clone(), std::mem::take(&mut self.bytes)));
        let fresh = log
            .0
            .receive_opening(&self.save, |_| Err(MISSING), Some(&mut verified))?;
        if fresh {
            log.1 = verified;
        }
        Ok(Some(fresh))
    }
}

#[wasm_bindgen]
#[derive(Default)]
pub struct EditSet(Batch);
#[wasm_bindgen]
impl EditSet {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn copy(&self) -> Self {
        Self(self.0.clone())
    }
    pub fn put(&mut self, key: String, old: Option<Vec<u8>>, next: Option<Vec<u8>>) -> R<()> {
        self.0.put(key, old, next)
    }
    /// Bound every change by complete frames in the freshly decoded proposal.
    /// Return half-open block and byte ranges, then the total block count.
    pub fn changed_frames(before: &[u8], after: &[u8]) -> Option<Vec<u32>> {
        use crate::codec::{prelude_frame, read_frame, Reader, HEADER};
        let len = u32::try_from(after.len()).ok()?;
        let mut old = before.strip_prefix(HEADER)?;
        let mut next = after.strip_prefix(HEADER)?;
        let mut leading = true;
        let mut index = 0;
        while !next.is_empty() {
            let mut rest = next;
            let frame = read_frame(&mut rest)?;
            if !Reader::PaperPro329.accepts_header(frame.header, leading) {
                return None;
            }
            let Some(prior) = old.strip_prefix(&next[..next.len() - rest.len()]) else {
                break;
            };
            leading &= prelude_frame(frame.header[3], frame.header[1]);
            old = prior;
            next = rest;
            index += 1;
        }
        // Migration decoding depends on the prelude. A later registration
        // can change the interpretation of even an earlier text record.
        if leading {
            return None;
        }
        let body = |data: &mut &[u8]| {
            let header = read_frame(data)?.header;
            (!matches!(header[3], 0 | 9) && Reader::PaperPro329.accepts_header(header, false))
                .then_some(())
        };
        let (first, start) = (index, len - next.len() as u32);
        let (mut last, mut end) = (first, start);
        // A common suffix can begin only at equal distances from the end.
        // Advance the longer side until aligned, then compare entire frames.
        while !old.is_empty() || !next.is_empty() {
            let (a, b) = (old, next);
            if a.len() >= b.len() {
                body(&mut old)?;
            }
            if b.len() >= a.len() {
                body(&mut next)?;
                index += 1;
            }
            if a[..a.len() - old.len()] != b[..b.len() - next.len()] {
                last = index;
                end = len - next.len() as u32;
            }
        }
        Some(vec![first, last, start, end, index])
    }
    pub fn resolve(&mut self, key: String, old: Option<Vec<u8>>, next: Option<Vec<u8>>) -> R<()> {
        self.0.resolve(key, old, next)
    }
    pub fn request(&mut self, id: &str) -> R<()> {
        if self.0.intent.is_some() {
            return Err(INVALID);
        }
        self.0.intent = Some(Intent::Request(
            hex::decode(id)
                .map_err(|_| INVALID)?
                .try_into()
                .map_err(|_| INVALID)?,
        ));
        Ok(())
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

#[wasm_bindgen]
pub struct Outgoing(Package);
#[wasm_bindgen]
impl Outgoing {
    pub fn save(&self) -> R<String> {
        json(&self.0.save)
    }
    pub fn clock(&self) -> R<String> {
        json(&self.0.clock)
    }
    pub fn blobs(self) -> Blobs {
        Blobs(self.0.objects)
    }
}

#[wasm_bindgen]
pub struct EncryptedCheckpoint(Checkpoint, Objects);
#[wasm_bindgen]
impl EncryptedCheckpoint {
    pub fn info(&self) -> R<String> {
        json(&self.0)
    }
    pub fn blobs(self) -> Blobs {
        Blobs(self.1)
    }
}

#[wasm_bindgen]
pub struct ClientLog(Log, Option<(wire::Chunks, Vec<u8>)>);

// Keep the authenticated selection opaque. It cannot contribute a receipt,
// a drawing, or a save to the live log. Only originals can verify it.
#[wasm_bindgen]
pub struct ObsoleteCheckpoint(String, checkpoint::RefusedSelection);

#[wasm_bindgen]
impl ObsoleteCheckpoint {
    pub fn verified_by(&self, log: &ClientLog) -> bool {
        self.0 == log.0.scope() && self.1.check(&log.0).is_ok()
    }

    pub fn covered_by(&self, available: &str) -> R<bool> {
        Ok(missing(&self.1.have, &parse::<Vec<Have>>(available)?)?.is_empty())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reservation {
    seed: String,
    seq: u64,
    previous: Clock,
    now: u64,
    generation: u32,
    kind: String,
}

#[derive(Deserialize)]
struct ReadHeader {
    writer: String,
    seq: u64,
    commitment: String,
    signature: String,
    generation: u32,
    sealer: String,
    seal: String,
    header: String,
    objects: Vec<String>,
    #[serde(rename = "bodyHash")]
    body_hash: String,
}

#[wasm_bindgen]
impl ClientLog {
    #[wasm_bindgen(constructor)]
    pub fn new(vault: &Vault) -> Self {
        Self(Log::new(vault.clone()), None)
    }
    pub fn scope(&self) -> String {
        self.0.scope()
    }
    pub fn copy(&self) -> Self {
        Self(self.0.clone(), None)
    }
    pub fn rotate(&self, next: &Vault, catalogue_parent: Option<String>) -> R<Self> {
        let prev = &self.0.vault;
        if next.scope != prev.scope
            || next.keys.len() != prev.keys.len() + 1
            || !prev.keys.iter().zip(&next.keys).all(|(a, b)| a.id == b.id)
            || hex::encode(next.keys.last().ok_or(INVALID)?.cut)
                != catalogue_parent.unwrap_or_else(|| self.0.tag())
        {
            return Err(INVALID);
        }
        let mut updated = self.0.clone();
        updated.vault = next.clone();
        Ok(Self(updated, None))
    }
    pub fn count(&self) -> usize {
        self.0.timeline.len()
    }
    pub fn last(&self) -> Option<String> {
        self.0
            .timeline
            .iter()
            .rev()
            .find(|(_, r)| r.named_draft.is_none())
            .map(|(_, r)| r.id.clone())
    }
    pub fn canonical(&self, id: &str) -> R<String> {
        Ok(self.0.receipt(id)?.id.clone())
    }
    pub fn frontier(&self) -> Vec<String> {
        // Keep commitments not already witnessed by a later issued save.
        // Gaps must stay distinct even for a single installation.
        let mut covered: Vec<Have> = Vec::new();
        let mut pins = Vec::new();
        for (rank, receipt) in self.0.timeline.iter().rev() {
            if !rank.in_set(&covered) {
                pins.push(receipt.id.clone());
                if covered.is_empty() {
                    covered = receipt.seen.clone()
                } else if !receipt.seen.is_empty() {
                    covered = inventory::union(&covered, &receipt.seen);
                }
            }
        }
        pins.sort();
        pins
    }
    pub fn held(&self) -> bool {
        !self.0.waiting.is_empty()
    }
    pub fn has_object(&self, id: &str) -> bool {
        self.0
            .assets
            .values()
            .any(|c| c.ids.iter().any(|i| i == id))
    }
    pub fn restore_pins(&mut self, source: &Self) -> R<()> {
        if self.scope() != source.scope() || self.0.fingerprint(&source.0.have())? != source.0.tag()
        {
            return Err(INVALID);
        }
        self.0.remembered.extend(source.0.remembered.clone());
        Ok(())
    }
    pub fn includes(&self, id: &str, v: &str) -> R<bool> {
        let have = self.0.selection(v)?;
        if let Some(r) = self.0.ids.get(id) {
            return Ok(r.in_set(&have));
        }
        if let Some(pin) = self.0.remembered.get(id) {
            return Ok(missing(pin, &have)?.is_empty());
        }
        Ok(false)
    }
    pub fn clock(&self) -> R<String> {
        json(&self.0.clock())
    }
    pub fn have(&self) -> R<String> {
        json(&self.0.index.have)
    }
    pub fn tag(&self) -> String {
        self.0.tag()
    }
    pub fn fingerprint(&self, ranges: &str) -> R<String> {
        self.0.fingerprint(&parse::<Vec<Have>>(ranges)?)
    }
    pub fn agreement(&self, seed: &str, generation: u32) -> R<String> {
        json(&self.0.agreement(&wire::raw(seed)?, generation)?)
    }
    pub fn compare(&self, peer: &str) -> R<String> {
        Ok(match self.0.compare(&parse(peer)?)? {
            Comparison::DifferentVersion => "different",
            Comparison::Equal => "equal",
            Comparison::NormalizedOnly => "normalized",
            Comparison::Conflict => "conflict",
        }
        .into())
    }
    pub fn state_hash(&self) -> R<String> {
        self.0.state_hash()
    }
    pub fn page_identity(&self, page: &[u8]) -> Option<String> {
        ink::native_hash(page).map(hex::encode)
    }
    pub fn requested(&self, id: &str) -> R<Option<String>> {
        let hash: [u8; 32] = hex::decode(id)
            .map_err(|_| INVALID)?
            .try_into()
            .map_err(|_| INVALID)?;
        Ok(self.0.timeline.values().rev().find_map(|r| match r.intent {
            Some(Intent::Request(key)) if key == hash && r.named_draft.is_none() => {
                Some(r.id.clone())
            }
            _ => None,
        }))
    }
    pub fn restored(&mut self, id: &str) -> R<Option<String>> {
        let Some(Intent::Restore(at)) = self.0.receipt(id)?.intent.clone() else {
            return Ok(None);
        };
        self.0.remember(&at.tag, &at.have)?;
        Ok(Some(at.tag))
    }
    pub fn pin(&mut self) -> String {
        self.0.pin()
    }
    pub fn contains(&self, id: &str) -> bool {
        self.0.contains(id)
    }
    pub fn covers(&self, id: &str, have: &str) -> R<bool> {
        let ranges: Vec<Have> = parse(have)?;
        inventory::check(&ranges)?;
        if let Some(rank) = self.0.ids.get(id) {
            return Ok(rank.in_set(&ranges));
        }
        if let Some(known) = self.0.remembered.get(id) {
            return Ok(missing(known, &ranges)?.is_empty());
        }
        Ok(false)
    }

    pub fn freeze(&mut self, version: &str) -> R<String> {
        json(&self.0.freeze(version)?)
    }
    pub fn remember(&mut self, pin: &str) -> R<String> {
        let f: Fork = parse(pin)?;
        if f.stream != self.scope() {
            return Err(INVALID);
        }
        self.0.remember(&f.tag, &f.have)?;
        Ok(f.tag)
    }
    pub fn until(&mut self, id: &str) -> R<String> {
        self.0.until(id)
    }
    pub fn history_needs_originals(&self, page: &str, version: &str) -> R<bool> {
        self.0.history_needs_originals(page, version)
    }
    pub fn prior_page_version(&mut self, page: &str, version: &str, source: &str) -> R<bool> {
        self.0.prior_page_version(page, version, source)
    }
    pub fn page_history(
        &mut self,
        page: &str,
        version: &str,
        before: &str,
        grouped: Option<bool>,
    ) -> R<String> {
        json(
            &self
                .0
                .page_entries(page, version, before, grouped.unwrap_or(true))?,
        )
    }
    pub fn versions(&self) -> Vec<String> {
        self.0.versions()
    }
    pub fn first(&self) -> Option<String> {
        self.0.timeline.first_key_value().map(|(_, e)| e.id.clone())
    }
    pub fn changed(&self, id: &str) -> R<Vec<String>> {
        self.0.changed(id)
    }
    /// Only assignments to the fields being edited can invalidate the
    /// browser's listing. Keep intervening writes even if they cancel.
    pub fn listing_versions(
        &self,
        from: &str,
        to: &str,
        name: bool,
        parent: bool,
        pinned: bool,
    ) -> R<Vec<String>> {
        let prior = self.0.selection(from)?;
        let tip = self.0.selection(to)?;
        let mut revisions = BTreeSet::new();
        for row in self
            .0
            .paths
            .get("metadata")
            .into_iter()
            .flat_map(|p| p.values())
        {
            if row.visible(None)
                && !row.visible(Some(&prior))
                && row.writes_listing(name, parent, pinned)
            {
                revisions.extend(row.publications.iter().filter(|r| r.in_set(&tip)));
            }
        }
        revisions
            .into_iter()
            .map(|r| {
                self.0
                    .timeline
                    .get(r)
                    .map(|row| row.id.clone())
                    .ok_or(MISSING)
            })
            .collect()
    }
    pub fn separate(&self) -> R<Vec<String>> {
        self.0.separate()
    }
    pub fn same_page_lifetime(&self, peer: &ClientLog, page: &str) -> R<bool> {
        Ok(self.0.retirements(page)? == peer.0.retirements(page)?)
    }
    pub fn can_merge_page(&self, version: &str, page: &str) -> R<bool> {
        self.0.can_merge_page(version, page)
    }
    pub fn can_merge_order(&self, version: &str) -> R<bool> {
        self.0.can_merge_order(version)
    }
    pub fn separate_page(&self, id: &str, page: &str) -> R<bool> {
        self.0.separate_page(id, page)
    }
    pub fn retained_original(&self, id: &str, key: &str) -> bool {
        self.0.retained_original(id, key)
    }
    pub fn backup_objects(&self) -> R<String> {
        json(
            &self
                .0
                .backup_chunks()
                .iter()
                .map(|c| &c.ids)
                .collect::<Vec<_>>(),
        )
    }
    pub fn check_backup(&mut self, objects: &Blobs) -> R<()> {
        self.0.check_backup(&objects.0)
    }
    pub fn pending(&self) -> Vec<String> {
        self.0.pending()
    }
    pub fn keys(&self, v: &str) -> R<Vec<String>> {
        self.0.keys(v)
    }
    pub fn keys_with_prefix(&self, v: &str, prefix: &str) -> R<Vec<String>> {
        self.0.keys_with_prefix(v, prefix)
    }
    pub fn info(&self, id: &str) -> R<String> {
        let r = self.0.ids.get(id).ok_or(MISSING)?;
        let e = &self.0.timeline[r];
        json(&(r.writer.as_str(), r.seq, e.kind.as_str(), e.time, r.clock))
    }
    // Only the owner stream may use its own key for this detached read.
    // Resolve the selection here, in the same verified log as read().
    pub fn pdf_plan(&self, version: &str) -> R<Option<String>> {
        use delta::{Cached, File};
        if !self.reduced() || self.0.linked.is_some() {
            return Ok(None);
        }
        let have = self.0.selected(version)?;
        match self.0.view("pdf", have.as_deref())? {
            Cached::File(File::External(c)) | Cached::Opaque(File::External(c))
                if !c.ids.iter().any(|id| self.0.inherited_assets.contains(id)) =>
            {
                json(&c).map(Some)
            }
            _ => Ok(None),
        }
    }
    pub fn read_objects(&self, v: &str, key: &str) -> R<Vec<String>> {
        self.0.read_objects(v, key)
    }
    pub fn preview_ink(&self, v: &str, key: &str) -> R<Vec<u8>> {
        self.0.preview_ink(v, key)
    }
    pub fn file_hash(&self, v: &str, key: &str) -> R<Option<String>> {
        self.0.file_hash(v, key)
    }
    pub fn read(&self, v: &str, key: &str, objects: &Blobs) -> R<Option<Vec<u8>>> {
        self.0.read(v, key, |id| objects.read(id))
    }

    pub fn eligible(&self, save: &str) -> R<bool> {
        let s: Save = parse(save)?;
        if let Some(prior) = self.0.index.get(&s.writer, s.seq) {
            if prior.commitment != s.commitment || prior.signature != s.signature {
                return Err(REUSE);
            }
            return Ok(false);
        }
        s.verify_route(&self.scope())?;
        Ok(true)
    }
    pub fn receipt(&self, writer: &str, seq: u64, commitment: &str, signature: &str) -> bool {
        self.0
            .index
            .get(writer, seq)
            .is_some_and(|p| p.commitment == commitment && p.signature == signature)
    }
    pub fn receive(&mut self, save: &str, objects: &Blobs) -> R<bool> {
        self.0.receive(&parse(save)?, &objects.0)
    }
    pub fn initial_paper(&self, encoded: &str) -> Option<OpeningPaper> {
        if self.reduced() || self.0.linked.is_some() {
            return None;
        }
        let save: Save = parse(encoded).ok()?;
        let (header, body, refs) = save.open(&self.0.vault, &Objects::new()).ok()?;
        let chunks = body.edits.get("pdf")?.chunks()?;
        if !matches!(header.kind.as_str(), "import" | "edit")
            || !body.observed.is_empty()
            || !body.inherited.is_empty()
            || !refs.is_empty()
            || chunks.ids.len() < 2
            || chunks.len > 128 << 20
            || chunks.ids.len() > MAX_OBJECT_BYTES / (4 << 20)
            || body
                .edits
                .iter()
                .any(|(key, c)| key != "pdf" && c.chunks().is_some())
        {
            return None;
        }
        let mut ids = chunks.ids.clone();
        ids.sort_unstable();
        if ids != save.objects {
            return None;
        }
        Some(OpeningPaper {
            vault: self.0.vault.clone(),
            save,
            chunks: chunks.clone(),
            cursor: wire::Cursor::default(),
            bytes: Vec::with_capacity(chunks.len as usize),
        })
    }
    pub fn receive_for_pdf(&mut self, save: &str, objects: &Blobs) -> R<bool> {
        let save: Save = parse(save)?;
        check_size(&objects.0, save.objects.iter())?;
        let mut pdf = None;
        let fresh = self
            .0
            .receive_opening(&save, |id| objects.read(id), Some(&mut pdf))?;
        if fresh && pdf.is_some() {
            self.1 = pdf;
        }
        Ok(fresh)
    }
    pub fn take_pdf(&mut self, v: &str) -> R<Option<Vec<u8>>> {
        let Some((chunks, bytes)) = self.1.take() else {
            return Ok(None);
        };
        // Replay order need not match the version the editor selected.
        let have = self.0.selected(v)?;
        Ok(match self.0.view("pdf", have.as_deref())? {
            delta::Cached::File(delta::File::External(current)) if current == chunks => Some(bytes),
            _ => None,
        })
    }
    pub fn header(&self, encoded: &str) -> R<String> {
        let h: ReadHeader = parse(encoded)?;
        let save = Save {
            writer: h.writer,
            seq: h.seq,
            commitment: h.commitment,
            signature: h.signature,
            generation: h.generation,
            sealer: h.sealer,
            seal: h.seal,
            header: h.header,
            objects: h.objects,
            body: String::new(),
        };
        let header = save.open_header(&self.0.vault, &h.body_hash)?;
        json(&(header.clock, header.device_ms, header.kind))
    }
    pub fn prepare(&self, reservation: &str, batch: EditSet, basis: &str) -> R<Outgoing> {
        let a: Reservation = parse(reservation)?;
        let seen = self.0.selection(basis)?;
        self.0
            .prepare_at(
                crate::log::WriteContext::new(
                    &wire::raw(&a.seed)?,
                    a.seq,
                    a.previous,
                    a.now,
                    a.generation,
                ),
                &a.kind,
                batch.0,
                &seen,
            )
            .map(Outgoing)
    }
    pub fn reseal(&self, seed: &str, generation: u32, save: &str, objects: &Blobs) -> R<Outgoing> {
        let s: Save = parse(save)?;
        let key = if seed.is_empty() {
            crate::legacy::writer_seed(&self.0.vault, &s, &objects.0)?
        } else {
            wire::raw(seed)?
        };
        self.0
            .reseal(&key, generation, &s, &objects.0)
            .map(Outgoing)
    }
    pub fn revised_projection(&self) -> bool {
        self.0.revised_projection()
    }
    pub fn can_checkpoint(&self) -> bool {
        self.0.can_checkpoint()
    }
    pub fn checkpoint(&self, seed: &str, generation: u32) -> R<EncryptedCheckpoint> {
        let (info, blobs) = self.0.checkpoint(&wire::raw(seed)?, generation)?;
        Ok(EncryptedCheckpoint(info, blobs))
    }
    pub fn checkpoint_objects(&self, id: &str, bytes: &[u8]) -> R<Vec<String>> {
        self.0.checkpoint_objects(id, bytes)
    }
    pub fn resume(&mut self, id: &str, objects: &Blobs, available: Option<String>) -> R<()> {
        self.resume_checked(id, objects, available, false)
            .map(|_| ())
    }
    pub fn resume_or_obsolete(
        &mut self,
        id: &str,
        objects: &Blobs,
        available: Option<String>,
    ) -> R<Option<ObsoleteCheckpoint>> {
        self.resume_checked(id, objects, available, true)
    }
    fn resume_checked(
        &mut self,
        id: &str,
        objects: &Blobs,
        available: Option<String>,
        for_publication: bool,
    ) -> R<Option<ObsoleteCheckpoint>> {
        if !self.0.timeline.is_empty() {
            return Err(HISTORY);
        }
        // A relay inventory can list an index newer than the available
        // saves. Apply the same coverage check to either kind of summary.
        let mut candidate = Self::new(&self.0.vault);
        let obsolete = candidate
            .0
            .check_and_resume(id, &objects.0, for_publication)?;
        if let Some(ranges) = available {
            let have = obsolete
                .as_ref()
                .map_or(&candidate.0.index.have, |old| &old.have);
            if !missing(have, &parse::<Vec<Have>>(&ranges)?)?.is_empty() {
                return Err(HISTORY);
            }
        }
        if let Some(selection) = obsolete {
            return Ok(Some(ObsoleteCheckpoint(self.0.scope(), selection)));
        }
        *self = candidate;
        Ok(None)
    }
    // Only the verified prefix is confirmed by the checkpoint. Later
    // entries in the live inventory can include local, unsent changes.
    pub fn checkpoint_covered(&self, available: &str) -> R<bool> {
        let Some(prefix) = &self.0.prefix else {
            return Ok(true);
        };
        let ranges: Vec<Have> = parse(available)?;
        Ok(missing(&prefix.have, &ranges)?.is_empty())
    }
    // A browser can cache PDF chunks directly from a checkpoint without
    // the corresponding save bodies. Locate just the signed publications
    // to recheck before evicting those chunks, not the entire history.
    pub fn checkpoint_sources(&self, ids: Vec<String>) -> R<String> {
        let mut wanted = BTreeSet::from_iter(ids);
        let mut sources = BTreeSet::new();
        let mut include = |rank: &Rank, refs: &[String]| {
            if refs.iter().any(|id| wanted.contains(id)) {
                if let Some(receipt) = self.0.timeline.get(rank) {
                    sources.insert((rank.writer.clone(), rank.seq, receipt.id.clone()));
                    for id in refs {
                        wanted.remove(id);
                    }
                }
            }
        };
        for row in self.0.paths.values().flat_map(|path| path.values()) {
            if let Some(rank) = row.publications.first() {
                include(rank, row.data.refs());
            }
        }
        if let Some(prefix) = &self.0.prefix {
            for (name, value) in &prefix.values {
                if let delta::Cached::File(delta::File::External(chunks)) = value {
                    if let Some(rank) = prefix.last.get(name) {
                        include(rank, &chunks.ids);
                    }
                }
            }
        }
        json(&sources)
    }
    pub fn reduced(&self) -> bool {
        self.0.prefix.is_some()
    }
    pub fn needs_originals(&self) -> R<bool> {
        self.0.needs_originals()
    }
    pub fn fork(&self, from: &str) -> R<EditSet> {
        self.0.fork(from).map(EditSet)
    }
    pub fn basis(&self) -> R<String> {
        json(&self.0.basis())
    }
    pub fn link(&mut self, main: &ClientLog) -> R<()> {
        self.0.link(&main.0)
    }
    pub fn imported(&self, from: &ClientLog, version: &str, guest: bool) -> R<Vec<String>> {
        self.0.forwarded(&from.0, version, guest)
    }
    pub fn include(
        &self,
        batch: &mut EditSet,
        from: &ClientLog,
        version: &str,
        guest: bool,
        objects: &Blobs,
    ) -> R<()> {
        self.0
            .include(&mut batch.0, &from.0, version, guest, |id| objects.read(id))
    }
    pub fn before(&mut self, id: &str) -> R<String> {
        let have = self.0.receipt(id)?.seen.clone();
        let tag = self.0.fingerprint(&have)?;
        self.0.remember(&tag, &have)?;
        Ok(tag)
    }
    pub fn guest_edits(&self, shared: &ClientLog, v: &str) -> R<Vec<String>> {
        let have = shared.0.selection(v)?;
        if !shared.0.complete(&have) {
            return Err(MISSING);
        }
        Ok(shared
            .0
            .timeline
            .iter()
            .filter(|(r, _)| {
                r.in_set(&have)
                    && !self.0.projected_by(&shared.0, r)
                    && !self
                        .0
                        .origins
                        .contains_key(&(r.stream.clone(), r.writer.clone(), r.seq))
            })
            .map(|(_, e)| e.id.clone())
            .collect())
    }
    pub fn last_projection(&self, shared: &ClientLog) -> Option<String> {
        shared
            .0
            .timeline
            .iter()
            .rev()
            .find(|(r, _)| self.0.projected_by(&shared.0, r))
            .map(|(_, e)| e.id.clone())
    }
    pub fn projection(&self, batch: &mut EditSet) -> R<()> {
        self.0.mark_projection(&mut batch.0)
    }
    pub fn current_projection(&self, shared: &ClientLog) -> bool {
        self.0.current_projection(&shared.0, &shared.0.index.have)
    }
    pub fn matching_ink(&self, current: &str, v: &str, page: &str) -> R<bool> {
        self.0.matching_ink(current, v, page)
    }
    pub fn already_restored(&self, current: &str, v: &str, page: &str) -> R<bool> {
        self.0.already_restored(current, v, page)
    }
    pub fn restore(&self, v: &str, page: &str, objects: &Blobs) -> R<EditSet> {
        self.0.restore(v, page, |id| objects.read(id)).map(EditSet)
    }

    pub fn seal_local(&self, hint: &str, bytes: &[u8]) -> R<Vec<u8>> {
        self.0
            .vault
            .encrypt(Kind::Data, bytes, &format!("weft/local/3/{hint}"))
    }
    pub fn open_local(&self, hint: &str, bytes: &[u8]) -> R<Vec<u8>> {
        self.0
            .vault
            .decrypt(Kind::Data, bytes, &format!("weft/local/3/{hint}"))
    }

    pub fn revision_key(&self, label: &str, generation: Option<usize>) -> R<String> {
        use hmac::{Hmac, Mac};
        if !(1..=128).contains(&label.len()) {
            return Err(INVALID);
        }
        let mut h = Hmac::<Sha256>::new_from_slice(
            &self
                .0
                .vault
                .keys
                .get(generation.unwrap_or(0))
                .ok_or(INVALID)?
                .check,
        )
        .map_err(|_| INVALID)?;
        h.update(b"weft/child/3");
        h.update(label.as_bytes());
        Ok(hex::encode(h.finalize().into_bytes()))
    }
}

#[wasm_bindgen]
pub fn missing_ranges(available: &str, held: &str) -> R<String> {
    let (a, b): (Vec<Have>, Vec<Have>) = (parse(available)?, parse(held)?);
    json(&missing(&a, &b)?)
}

// After cutover, build the editor with the relay's retirement setting.
// Guard each WASM entry point so the linker can drop the v2 decoder.
fn require_import() -> R<()> {
    match option_env!("WEFT_LEGACY_IMPORT") {
        Some("0") => Err("This build cannot convert previous journals"),
        _ => Ok(()),
    }
}

#[wasm_bindgen]
pub struct PreviousLog(Option<crate::legacy::Importer>, VecDeque<Outgoing>);
#[wasm_bindgen]
impl PreviousLog {
    #[wasm_bindgen(constructor)]
    pub fn new(vault: &Vault) -> R<Self> {
        require_import()?;
        Ok(Self(
            Some(crate::legacy::Importer::new(vault.clone())),
            VecDeque::new(),
        ))
    }
    pub fn resume(log: &ClientLog, generation: u32, receipts: &str) -> R<Self> {
        require_import()?;
        Ok(Self(
            Some(crate::legacy::Importer::resumed(
                &log.0,
                generation,
                parse(receipts)?,
            )?),
            VecDeque::new(),
        ))
    }
    pub fn route(&self, id: &str, sealed: &[u8]) -> R<Vec<String>> {
        require_import()?;
        self.0.as_ref().ok_or(INVALID)?.route(id, sealed)
    }
    pub fn ingest(
        &mut self,
        id: &str,
        bytes: &[u8],
        branch: &str,
        parent: &str,
        confirmed: bool,
    ) -> R<()> {
        require_import()?;
        let input = self.0.as_mut().ok_or(INVALID)?;
        if confirmed {
            input.ingest_routed(id, bytes, branch, parent, true)
        } else {
            input.queued(id, bytes, branch, parent)
        }
    }
    pub fn convert(&mut self, generation: u32) -> R<()> {
        require_import()?;
        let mut out = VecDeque::new();
        self.0.take().ok_or(INVALID)?.finish(generation, |p| {
            out.push_back(Outgoing(p));
            Ok(())
        })?;
        self.1 = out;
        Ok(())
    }
    pub fn take(&mut self) -> Option<Outgoing> {
        self.1.pop_front()
    }
}
