use super::*;
use wire::Chunks;

mod pending;
mod retained;
pub(super) use pending::ArchiveCut;
use pending::PenPatch;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) enum File {
    Inline(#[serde(with = "serde_bytes")] Vec<u8>),
    External(Chunks),
}

pub(super) const ASSET: &str = "weft/asset/3";

// Only names of objects sealed for this destination save. An include
// stages a copy of these small descriptors and commits it on success.
#[derive(Default, Clone)]
pub(super) struct AssetRefs {
    pub files: BTreeMap<[u8; 32], Chunks>,
    prefixes: BTreeMap<(usize, [u8; 32]), String>,
}

#[derive(Default, Clone)]
pub(super) struct Assets {
    pub objects: Objects,
    pub known: AssetRefs,
}

impl Assets {
    pub fn store(
        &mut self,
        vault: &Vault,
        bytes: &[u8],
        digest: [u8; 32],
        prefixes: &[[u8; 32]],
    ) -> R<Chunks> {
        if let Some(c) = self.known.files.get(&digest) {
            if c.len == bytes.len() as u64 {
                return Ok(c.clone());
            }
        }
        debug_assert_eq!(prefixes.len(), bytes.len().saturating_sub(1) / wire::PIECE);
        let mut ids = Vec::new();
        for (index, piece) in bytes.chunks(wire::PIECE).enumerate() {
            // Match the whole prefix and its length, never an isolated
            // repeated piece, a final chunk, or an earlier save's location.
            let key = prefixes.get(index).map(|hash| (index, *hash));
            if let Some(id) = key.and_then(|k| self.known.prefixes.get(&k)) {
                ids.push(id.clone());
                continue;
            }
            let id = wire::store_piece(vault, ASSET, piece, &mut self.objects)?;
            if let Some(key) = key {
                self.known.prefixes.insert(key, id.clone());
            }
            ids.push(id);
        }
        let c = Chunks {
            len: bytes.len() as u64,
            digest,
            ids,
        };
        self.known.files.insert(digest, c.clone());
        Ok(c)
    }
}

// Finalize a copy of the running file hash before each piece after the
// first. This adds no second pass, including for multi-piece singletons.
fn asset_hashes(bytes: &[u8]) -> ([u8; 32], Vec<[u8; 32]>) {
    let mut hash = Sha256::new();
    let mut prefixes = Vec::new();
    for (index, piece) in bytes.chunks(wire::PIECE).enumerate() {
        if index > 0 {
            prefixes.push(hash.clone().finalize().into());
        }
        hash.update(piece);
    }
    (hash.finalize().into(), prefixes)
}

impl File {
    fn capture(log: &Log, bytes: Vec<u8>, assets: &mut Assets) -> R<Self> {
        if bytes.len() < 32 << 10 {
            return Ok(Self::Inline(bytes));
        }
        let (digest, prefixes) = asset_hashes(&bytes);
        if let Some(old) = log.assets.get(&digest) {
            if old.len == bytes.len() as u64 {
                return Ok(Self::External(old.clone()));
            }
        }
        Ok(Self::External(
            assets.store(&log.vault, &bytes, digest, &prefixes)?,
        ))
    }
    pub(super) fn retained<'a>(&'a self, log: &'a Log) -> Option<&'a [u8]> {
        match self {
            Self::Inline(raw) => Some(raw),
            Self::External(c) => {
                let raw = log.retained.get(&c.digest)?;
                (raw.len() as u64 == c.len).then_some(raw)
            }
        }
    }
    pub fn digest(&self) -> [u8; 32] {
        match self {
            Self::Inline(b) => Sha256::digest(b).into(),
            Self::External(c) => c.digest,
        }
    }
    fn read(&self, log: &Log, mut fetch: impl FnMut(&str) -> R<Vec<u8>>) -> R<Vec<u8>> {
        match self {
            Self::Inline(b) => Ok(b.clone()),
            Self::External(c) => {
                if c.ids
                    .first()
                    .is_some_and(|id| log.inherited_assets.contains(id))
                {
                    if let Some(vault) = &log.linked {
                        return c.read(vault, ASSET, fetch);
                    }
                }
                c.read(&log.vault, ASSET, &mut fetch)
            }
        }
    }
}

/// Incompatible native bytes retain the exact witnessed input fingerprint.
/// An incoming complete replacement can only supersede that exact input.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) enum Change {
    Remove,
    File(File),
    Opaque(Option<[u8; 32]>, File),
    Native(ink::NativeChange),
    Converted([u8; 32], ink::NativeChange),
    Fields(fields::Updates),
    Shapes(shapes::Update),
    // Append only. Keep the original wire tags and accepted imports intact.
    Pending(PenPatch),
    // A legacy writer exceeded the native record budget by copying a
    // restored layer at every append. The exact old state, prefix length
    // and authenticated complete assignment form one indivisible change.
    ArchiveAppend([u8; 32], u32, ink::NativeChange),
}
impl Change {
    pub fn present(&self) -> bool {
        !matches!(self, Self::Remove)
    }
    pub fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::File(a), Self::File(b)) => a.digest() == b.digest(),
            (Self::Opaque(x, a), Self::Opaque(y, b)) => x == y && a.digest() == b.digest(),
            _ => self == other,
        }
    }
    pub fn capture(
        log: &Log,
        key: &str,
        before: Option<&[u8]>,
        after: Option<Vec<u8>>,
        force: bool,
        held: Option<HeldInk>,
        assets: &mut Assets,
    ) -> R<Option<Self>> {
        let Some(next) = after else {
            return Ok(Some(Self::Remove));
        };
        let change = if key.ends_with("/ink") {
            // The browser may still add ink to the page. Keep a complete
            // replacement pending against its exact predecessor, even if
            // an external writer has rewritten the text into readable runs.
            if matches!(held, Some(HeldInk::Retained)) {
                // Overlay claims need these bytes during replay without an
                // asset fetcher. The signed frame already chunks large pages.
                return Ok(Some(Self::Opaque(
                    Some(Sha256::digest(before.ok_or(INVALID)?).into()),
                    File::Inline(next),
                )));
            }
            if matches!(held, Some(HeldInk::Replacement)) {
                let old = before.ok_or(INVALID)?;
                if ink::pending_successor(old, &next) {
                    return Ok(Some(Self::Pending(PenPatch::capture(old, &next)?)));
                }
                // Rejoin native editing only with a complete materializable
                // page that supersedes this exact pending selection.
                let full = ink::native_changes(None, &next).ok_or(INVALID)?;
                ink::apply_borrowed(None, &[&full]).ok_or(INVALID)?;
                return Ok(Some(Self::Converted(Sha256::digest(old).into(), full)));
            }
            let observe = if held.is_some() {
                ink::snapshot_changes
            } else {
                ink::native_changes
            };
            if let Some(edit) = observe(before, &next) {
                if edit.is_empty() {
                    return Ok(None);
                }
                Self::Native(edit)
            } else if let (Some(old), Some(full)) = (before, observe(None, &next)) {
                if observe(None, old).is_some() {
                    Self::Opaque(
                        Some(Sha256::digest(old).into()),
                        File::capture(log, next, assets)?,
                    )
                } else {
                    Self::Converted(Sha256::digest(old).into(), full)
                }
            } else {
                Self::Opaque(
                    before.map(|data| Sha256::digest(data).into()),
                    File::capture(log, next, assets)?,
                )
            }
        } else if key.ends_with("/overlay") {
            let update = shapes::Update::capture(before, &next, force)?;
            if update.empty() && before.is_some() {
                return Ok(None);
            }
            Self::Shapes(update)
        } else if matches!(key, "directory" | "metadata" | "content") {
            match fields::Updates::capture(&log.scope(), key, before, &next, force) {
                Ok(update) => {
                    if update.empty() && before.is_some() {
                        return Ok(None);
                    }
                    Self::Fields(update)
                }
                Err(_) if key != "directory" => Self::File(File::capture(log, next, assets)?),
                Err(e) => return Err(e),
            }
        } else {
            Self::File(File::capture(log, next, assets)?)
        };
        Ok(Some(change))
    }
    pub fn chunks(&self) -> Option<&Chunks> {
        match self {
            Self::File(File::External(c)) | Self::Opaque(_, File::External(c)) => Some(c),
            _ => None,
        }
    }
    pub fn refs(&self) -> &[String] {
        self.chunks().map_or(&[], |c| &c.ids)
    }
    pub fn verify<'a>(
        &'a self,
        log: &Log,
        name: &str,
        fetch: impl FnMut(&str) -> R<Vec<u8>>,
        pdf: Option<&mut Option<(Chunks, Vec<u8>)>>,
        proofs: &mut backups::Proofs,
        checked: &mut BTreeSet<&'a Chunks>,
    ) -> R<Option<Vec<u8>>> {
        match self {
            Self::File(_)
                if name.ends_with("/ink") || name.ends_with("/overlay") || name == "directory" =>
            {
                return Err(INVALID)
            }
            Self::Opaque(..)
            | Self::Native(_)
            | Self::Converted(..)
            | Self::Pending(_)
            | Self::ArchiveAppend(..)
                if !name.ends_with("/ink") =>
            {
                return Err(INVALID)
            }
            Self::Pending(patch) => patch.validate()?,
            Self::Fields(f) => {
                if !matches!(name, "directory" | "metadata" | "content") {
                    return Err(INVALID);
                }
                f.validate(&log.scope(), name)?;
            }
            Self::Shapes(s) => {
                if !name.ends_with("/overlay") {
                    return Err(INVALID);
                }
                s.validate()?;
            }
            _ => (),
        }
        if let Some(c) = self.chunks() {
            // Key-specific checks above must run even for a repeated asset.
            // A different list of IDs for the same digest still needs verification.
            if log.assets.get(&c.digest) != Some(c) && checked.insert(c) {
                // An editor may have already verified this exact PDF to its
                // final digest, piece by piece, in the same vault.
                if c.checked_as_paper(pdf.as_deref()) {
                    return Ok(None);
                }
                // A later save can reuse the same asset as ink, so inspect
                // the first authenticated chunk regardless of the first key.
                // Only collect native candidates and a requested PDF.
                let mut opening = pdf.filter(|_| c.len <= 128 << 20);
                if let Some(out) = &mut opening {
                    **out = None;
                }
                let mut first = true;
                let mut bytes = None;
                c.visit(&log.vault, ASSET, fetch, |chunk| {
                    if first
                        && (opening.is_some()
                            || c.len <= 32 << 20 && chunk.starts_with(crate::codec::HEADER)
                            || backups::candidate(c.len, chunk))
                    {
                        bytes = Some(Vec::with_capacity(c.len as usize));
                    }
                    first = false;
                    if let Some(raw) = &mut bytes {
                        raw.extend_from_slice(chunk);
                    }
                    Ok(())
                })?;
                if let Some(raw) = bytes {
                    if backups::candidate(c.len, &raw) {
                        proofs.insert(c.digest, backups::inspect(&raw));
                    }
                    if c.len <= 32 << 20
                        && raw.starts_with(crate::codec::HEADER)
                        && ink::retained_page(&raw)
                    {
                        return Ok(Some(raw));
                    }
                    if let Some(out) = opening {
                        *out = Some((c.clone(), raw));
                    }
                }
            }
        }
        Ok(None)
    }
    pub fn rewrap(
        &self,
        source: &Log,
        destination: &Log,
        assets: &mut Assets,
        transferred: &mut BTreeMap<Chunks, File>,
        mut fetch: impl FnMut(&str) -> R<Vec<u8>>,
    ) -> R<Self> {
        let mut file = |f: &File| {
            // Per source and include. Different ciphertext with the same
            // plaintext digest must still be authenticated independently.
            if let File::External(c) = f {
                if let Some(existing) = transferred.get(c) {
                    return Ok(existing.clone());
                }
            }
            let result = File::capture(destination, f.read(source, &mut fetch)?, assets)?;
            if let File::External(c) = f {
                transferred.insert(c.clone(), result.clone());
            }
            Ok::<_, &'static str>(result)
        };
        Ok(match self {
            Self::File(f) => Self::File(file(f)?),
            Self::Opaque(b, f @ File::External(_)) => Self::Opaque(*b, file(f)?),
            other => other.clone(),
        })
    }
}

/// This cached view is disposable. The native state retains move witnesses
/// even where an exported .rm file can express only the final deletion.
#[derive(Clone, Serialize, Deserialize)]
pub(super) enum Cached {
    Absent,
    File(File),
    Opaque(File),
    Page(ink::NativeCheckpoint),
    Original(#[serde(with = "serde_bytes")] Vec<u8>, [u8; 32]),
}
impl Cached {
    pub fn present(&self) -> bool {
        !matches!(self, Self::Absent)
    }
    pub fn bytes(&self, log: &Log, fetch: impl FnMut(&str) -> R<Vec<u8>>) -> R<Option<Vec<u8>>> {
        match self {
            Self::Absent => Ok(None),
            Self::Page(p) => Ok(Some(p.delivery_bytes().into_owned())),
            Self::Original(b, _) => Ok(Some(b.clone())),
            Self::File(f) | Self::Opaque(f) => f.read(log, fetch).map(Some),
        }
    }
    pub fn hash(&self) -> R<[u8; 32]> {
        Ok(match self {
            Self::Absent => return Err(UNREADABLE),
            Self::Page(p) => p.normalized_hash(),
            Self::Original(_, h) => *h,
            Self::File(f) | Self::Opaque(f) => f.digest(),
        })
    }
}

pub(super) fn fold(
    log: &Log,
    name: &str,
    path: &Path,
    have: Option<&[Have]>,
    archive: Option<(&[u8], &mut bool)>,
) -> R<Cached> {
    fold_selected(log, name, path, have, archive, None)
}

// Replay the exact visible imports observed by the binding's owner.
// Run the normal native checks through every format transition, but
// never use a projected browser erasure as evidence of native history.
pub(super) fn binding_page(
    log: &Log,
    name: &str,
    path: &Path,
    have: Option<&[Have]>,
    observed: &dyn Fn(&Rank) -> bool,
) -> Option<ink::NativeCheckpoint> {
    if log.base(name).is_some() {
        return None;
    }
    let Cached::Page(page) = fold_selected(log, name, path, have, None, Some(observed)).ok()?
    else {
        return None;
    };
    (!page.selected_conversion()).then_some(page)
}

// Checkpoint expansion and replay must agree on which archive append
// still applies after a removal or a change in the selected paper.
pub(super) fn page_boundaries<'a>(
    rows: impl DoubleEndedIterator<Item = (&'a Rank, &'a Located)>,
) -> (Option<&'a Rank>, Option<&'a Rank>) {
    let mut restart = None;
    for (at, row) in rows.rev() {
        match row.data {
            Change::Remove => return (Some(at), restart),
            Change::ArchiveAppend(..) if restart.is_none() => restart = Some(at),
            _ => (),
        }
    }
    (None, restart)
}

fn fold_selected(
    log: &Log,
    name: &str,
    path: &Path,
    have: Option<&[Have]>,
    archive: Option<(&[u8], &mut bool)>,
    binding: Option<&dyn Fn(&Rank) -> bool>,
) -> R<Cached> {
    let source = have;
    // The binding caller has already selected the page's paper domain.
    let paper = (binding.is_none() && paper::page_key(name))
        .then(|| log.paper_scope(have))
        .transpose()?;
    if paper.as_ref().is_some_and(|p| p.expand.contains(name)) {
        return Err(HISTORY);
    }
    let have = paper.as_ref().and_then(|p| p.for_key(name)).or(have);
    let visible = || {
        path.iter()
            .filter(|(at, v)| v.visible(have) && binding.is_none_or(|seen| seen(at)))
    };
    let last = visible().next_back();
    let Some((at, last)) = last else {
        return Ok(log.base(name).cloned().unwrap_or(Cached::Absent));
    };
    let prefix = log.prefix.as_ref();
    let prior = prefix.and_then(|p| p.last.get(name));
    let (last_drop, restart) = page_boundaries(visible());
    let active = || visible().filter(|(r, _)| last_drop.is_none_or(|e| *r > e));
    if name.ends_with("/ink") {
        if let (Some(r), Some(bound)) = (last_drop, prior) {
            if r < bound
                && prefix
                    .and_then(|p| p.first.get(name))
                    .is_some_and(|f| r >= f)
            {
                return Err(HISTORY);
            }
        }
    }
    Ok(match &last.data {
        Change::Remove | Change::File(_) if prior.is_some_and(|p| p > at) => {
            log.base(name).cloned().unwrap_or(Cached::Absent)
        }
        Change::Remove => Cached::Absent,
        Change::File(f) => Cached::File(f.clone()),
        Change::Fields(_) => {
            let boundary = active()
                .rev()
                .find(|(_, v)| matches!(v.data, Change::File(_)))
                .map(|(at, _)| at);
            let mut held = BTreeMap::new();
            if name == "content" {
                for at in log.held_layout(have)?.keys() {
                    if let Some(Located {
                        data: Change::Fields(f),
                        ..
                    }) = path.get(at)
                    {
                        held.insert(at.clone(), f.authors_only());
                    }
                }
            }
            let updates = || {
                active()
                    .filter(|(at, _)| boundary.is_none_or(|p| p < *at))
                    .filter_map(|(at, v)| {
                        if let Change::Fields(f) = &v.data {
                            Some(held.get(at).unwrap_or(f))
                        } else {
                            None
                        }
                    })
            };
            let mut bytes = fields::fold(&log.scope(), name, updates())?;
            if name == "metadata" {
                bytes = fields::metadata(log, have, bytes, updates())?;
            }
            Cached::File(File::Inline(bytes))
        }
        Change::Shapes(_) => {
            let mut projection = shapes::fold(log, name, path, have, source)?;
            if !projection.claims.is_empty() {
                let id = name.strip_suffix("/overlay").ok_or(INVALID)?;
                let ink = format!("{id}/ink");
                let view = log.view(&ink, source)?;
                let original = matches!(view, Cached::Original(..));
                let page = view.bytes(log, |_| Err(UNREADABLE))?.ok_or(UNREADABLE)?;
                if let Err(error) = projection.check(&page, original) {
                    projection.bytes = projection
                        .archived_erases(log, path, &ink, have, &page)
                        .ok_or(error)?;
                }
            }
            Cached::File(File::Inline(projection.bytes))
        }
        Change::Native(_)
        | Change::Opaque(..)
        | Change::Converted(..)
        | Change::Pending(_)
        | Change::ArchiveAppend(..) => {
            let mut initial = None;
            let mut witnesses = None;
            let mut opaque = None;
            if last_drop.is_none_or(|r| prior.is_some_and(|p| r < p)) {
                match log.base(name) {
                    Some(Cached::Page(p)) => initial = Some(std::borrow::Cow::Borrowed(p)),
                    Some(Cached::Opaque(f)) => opaque = Some(f.clone()),
                    _ => (),
                }
            }
            let mut conversion = None;
            let mut pending = None;
            let mut previous_patch = None;
            let mut edits = vec![];
            let mut state = None;
            let mut intact = false;
            let mut retained_budget = MAX_OBJECT_BYTES;
            // Preserve a sole split enrollment as a complete observation.
            // Only complete files can follow it, never sparse text deltas.
            let split_original = || {
                if archive.is_some() || log.base(name).is_some() {
                    return None;
                }
                let mut entries = active();
                let Change::Native(first) = &entries.next()?.1.data else {
                    return None;
                };
                if !entries.all(|(_, v)| matches!(v.data, Change::Opaque(Some(_), _))) {
                    return None;
                }
                first.split_original()
            };
            // A late edit can sort after a reset without having observed it.
            // Check the selected suffix even when reusing an archive cut.
            if let Some(reset) = restart {
                if active()
                    .rev()
                    .take_while(|(at, _)| *at > reset)
                    .any(|(_, v)| {
                        v.publications.iter().any(|at| {
                            at.stream == reset.stream
                                && !log.timeline.get(at).is_some_and(|r| reset.in_set(&r.seen))
                        })
                    })
                {
                    return Err(UNREADABLE);
                }
            }
            // Only the archive importer can reuse a replacement boundary.
            // A conversion starts a fresh native run. Keep its exact signed
            // input, never a projection of the older native contributions.
            let anchor = if archive.is_some() && log.prefix.is_none() && log.fork.is_none() {
                active().rev().find_map(|(rank, v)| {
                    matches!(
                        v.data,
                        Change::Opaque(..)
                            | Change::Pending(..)
                            | Change::Converted(..)
                            | Change::ArchiveAppend(..)
                    )
                    .then_some(rank)
                })
            } else {
                None
            };
            let mut cut = anchor.map(|_| log.archive_cut.borrow_mut());
            let mut skip = 0;
            // A linked draft has no Main receipts. Reuse only the exact
            // selection verified at link time, never a newer Main head.
            if let Some(raw) = log.linked_retained.get(name) {
                skip = active()
                    .take_while(|(_, row)| row.publications.is_empty())
                    .count();
                if active()
                    .skip(skip)
                    .any(|(_, row)| row.publications.is_empty())
                {
                    return Err(UNREADABLE);
                }
                if skip > 0 {
                    intact = true;
                    opaque = Some(File::Inline(raw.to_vec()));
                }
            }
            if let Some(existing) = cut.as_deref().and_then(Option::as_ref) {
                if existing.matches(name, active()) {
                    skip = existing.rows.len();
                    let through = existing.rows.last().ok_or(UNREADABLE)?;
                    match &path.get(through).ok_or(UNREADABLE)?.data {
                        Change::Pending(patch) => {
                            previous_patch = Some(patch);
                            let bytes = existing.pending.as_ref().ok_or(UNREADABLE)?;
                            pending = Some(Sha256::new().chain_update(bytes));
                            opaque = Some(File::Inline(bytes.clone()));
                        }
                        Change::Opaque(_, f) => opaque = Some(f.clone()),
                        Change::ArchiveAppend(_, _, edit) => edits.push(edit),
                        Change::Converted(old, edit) => {
                            conversion = Some((old, edit.original().ok_or(UNREADABLE)?));
                            edits.push(edit);
                        }
                        _ => return Err(UNREADABLE),
                    }
                }
            }
            let mut remember = |rank: &Rank, bytes: Option<&[u8]>| {
                if let Some(slot) = cut.as_deref_mut().filter(|_| Some(rank) == anchor) {
                    ArchiveCut::record(slot, name, active(), skip, rank, bytes);
                }
            };
            for (rank, v) in active().skip(skip) {
                let prior_patch = previous_patch.take();
                let saw_predecessor = || {
                    let seen = retained::observed(log, name, last_drop, rank, v).ok()?;
                    active()
                        .take_while(|(at, _)| *at < rank)
                        .all(|(_, earlier)| earlier.visible(Some(seen)))
                        .then_some(())
                };
                if let Change::ArchiveAppend(expected, prefix, full) = &v.data {
                    let seen = v.imported.as_deref().ok_or(UNREADABLE)?;
                    if opaque.is_some()
                        || initial.is_some()
                        || active().take_while(|(r, _)| *r < rank).any(|(r, prior)| {
                            r.stream != rank.stream || prior.imported.is_none() || !r.in_set(seen)
                        })
                    {
                        return Err(UNREADABLE);
                    }
                    let before = ink::apply_borrowed(None, &edits).ok_or(UNREADABLE)?;
                    if before.normalized_hash() != *expected
                        || ink::archive_append(
                            &before,
                            full.original().ok_or(UNREADABLE)?,
                            *prefix as usize,
                        )
                        .as_ref()
                            != Some(full)
                    {
                        return Err(UNREADABLE);
                    }
                    conversion = None;
                    edits.clear();
                    edits.push(full);
                    remember(rank, None);
                    continue;
                }
                if let Change::Pending(patch) = &v.data {
                    if pending.is_none() {
                        // Match the exact signed conversion, or a fully
                        // materialized page that acquired another missing
                        // pen list after its previous one was repaired.
                        if opaque.is_some() {
                            return Err(UNREADABLE);
                        }
                        let raw = if let Some(page) =
                            ink::apply_borrowed(initial.as_deref(), &edits)
                        {
                            if binding.is_some() && page.selected_conversion() {
                                return Err(UNREADABLE);
                            }
                            let original = if initial.is_none() && edits.len() == 1 {
                                edits[0].original()
                            } else {
                                None
                            };
                            original.unwrap_or(page.page()).to_vec()
                        } else {
                            if initial.is_some() || conversion.is_none() || edits.len() != 1 {
                                return Err(UNREADABLE);
                            }
                            let raw =
                                ink::NativeChange::held_original(&edits, Some(patch.before), true)
                                    .ok_or(UNREADABLE)?;
                            if !ink::held_replacement(&raw) {
                                return Err(UNREADABLE);
                            }
                            raw
                        };
                        initial = None;
                        edits.clear();
                        conversion = None;
                        pending = Some(Sha256::new().chain_update(&raw));
                        opaque = Some(File::Inline(raw));
                    }
                    let Some(File::Inline(raw)) = opaque.as_mut() else {
                        return Err(UNREADABLE);
                    };
                    patch.apply(
                        raw,
                        pending.as_mut().ok_or(UNREADABLE)?,
                        &v.checked_pen,
                        prior_patch,
                    )?;
                    previous_patch = Some(patch);
                    remember(rank, Some(raw));
                    continue;
                }
                if edits.len() == 1 && matches!(v.data, Change::Opaque(Some(_), _)) {
                    if let Some(raw) = split_original() {
                        intact = ink::retained_page(raw);
                        opaque = Some(File::Inline(raw.to_vec()));
                        edits.clear();
                    }
                }
                // Converting or replacing an older held enrollment still
                // requires its exact signed predecessor fingerprint.
                if initial.is_none() && opaque.is_none() {
                    if let Change::Converted(digest, _) | Change::Opaque(Some(digest), _) = &v.data
                    {
                        if let Some(raw) = ink::NativeChange::held_original(
                            &edits,
                            Some(*digest),
                            conversion.is_some(),
                        ) {
                            if ink::apply_borrowed(None, &edits).is_none() {
                                opaque = Some(File::Inline(raw));
                                edits.clear();
                            }
                        }
                    }
                }
                if let Change::Converted(old, full) = &v.data {
                    if conversion == Some((old, full.original().ok_or(UNREADABLE)?)) {
                        continue;
                    }
                }
                if let (
                    Change::Opaque(Some(prior), file),
                    Some(std::borrow::Cow::Owned(current)),
                    Some((_, before)),
                ) = (&v.data, &mut initial, conversion)
                {
                    if edits.is_empty()
                        && Sha256::digest(before)[..] == *prior
                        && saw_predecessor().is_some()
                    {
                        let next = file.retained(log).ok_or(UNREADABLE)?;
                        retained_budget =
                            retained_budget.checked_sub(next.len()).ok_or(UNREADABLE)?;
                        if let Some(proved) = ink::continued_return(Some(current), before, next) {
                            *current = proved;
                            conversion = Some((prior, next));
                        } else {
                            // A complete but unproved old file remains available
                            // at its signed pin. It cannot supply active bindings.
                            conversion = None;
                            initial = None;
                            opaque = Some(file.clone());
                            intact = false;
                            remember(rank, None);
                        }
                        continue;
                    }
                }
                // A complete tablet return and a simultaneous browser pen
                // share an older signed file. Prove the incoming return on
                // that file before joining either side's native marks.
                if archive.is_none()
                    && pending.is_none()
                    && retained::parallel_return(
                        log,
                        &v.data,
                        opaque.as_ref().filter(|_| intact),
                        matches!(initial, Some(std::borrow::Cow::Owned(_))),
                    )
                {
                    let (base, candidate) = retained::verified_return(
                        log,
                        name,
                        last_drop,
                        active().rev().skip_while(|(at, _)| *at > rank),
                        &mut retained_budget,
                    )?;
                    let current = if let Some(raw) = opaque.as_ref().and_then(|f| f.retained(log)) {
                        retained_budget =
                            retained_budget.checked_sub(raw.len()).ok_or(UNREADABLE)?;
                        match witnesses.take() {
                            Some(known) => known,
                            None => ink::retired_edit(base, raw).ok_or(UNREADABLE)?.next,
                        }
                    } else {
                        ink::apply_borrowed(initial.as_deref(), &edits).ok_or(UNREADABLE)?
                    };
                    let merged = ink::native_merge(&current, &candidate).ok_or(UNREADABLE)?;
                    if merged.selected_conversion() {
                        return Err(UNREADABLE);
                    }
                    initial = Some(std::borrow::Cow::Owned(merged));
                    opaque = None;
                    conversion = None;
                    edits.clear();
                    continue;
                }
                match &v.data {
                    Change::Native(edit) if opaque.is_none() => edits.push(edit),
                    Change::Converted(old, edit) => {
                        let original = edit.original().ok_or(UNREADABLE)?;
                        let prior = opaque
                            .as_ref()
                            .filter(|f| f.digest() == *old)
                            .ok_or(UNREADABLE)?;
                        if let Some(raw) = prior.retained(log).filter(|r| ink::retired_erasures(r))
                        {
                            // A matching digest alone does not establish that this
                            // writer saw the earlier pens, or kept them all.
                            if !intact || saw_predecessor().is_none() {
                                return Err(UNREADABLE);
                            }
                            let verified = ink::follow_retired(witnesses.as_ref(), raw, original)
                                .ok_or(UNREADABLE)?;
                            if verified.conversion.as_ref() != Some(edit) {
                                return Err(UNREADABLE);
                            }
                            // A stock file cannot repeat the origins of pens it
                            // already erased. Later edits must see those facts.
                            initial = Some(std::borrow::Cow::Owned(verified.next));
                        }
                        witnesses = None;
                        pending = None;
                        opaque = None;
                        conversion = Some((old, original));
                        // Only an actual accepted conversion ends the old
                        // run. An ignored duplicate may follow other edits.
                        if initial.is_none() && edits.is_empty() {
                            remember(rank, None);
                        }
                        if initial.is_none() {
                            edits.push(edit);
                        }
                    }
                    Change::Opaque(prior, f) => {
                        if opaque
                            .as_ref()
                            .is_some_and(|old| File::digest(old) == f.digest())
                        {
                            continue;
                        }
                        let matches_prior = if !edits.is_empty() || initial.is_some() {
                            let n = ink::apply_borrowed(initial.as_deref(), &edits)
                                .ok_or(UNREADABLE)?;
                            if binding.is_some() && n.selected_conversion() {
                                return Err(UNREADABLE);
                            }
                            let raw = if initial.is_none() && edits.len() == 1 {
                                edits[0].original()
                            } else {
                                None
                            };
                            // Only the exact original is valid for an untouched file.
                            // A merged page can have been installed by either reader.
                            let matches = prior.is_some_and(|digest| match raw {
                                Some(bytes) => Sha256::digest(bytes).as_slice() == digest,
                                None => n.matches_delivery_digest(&digest),
                            });
                            initial = None;
                            edits.clear();
                            matches
                        } else {
                            opaque.as_ref().map(File::digest) == *prior
                        };
                        if !matches_prior {
                            if !intact
                                || archive.is_some()
                                || binding.is_some()
                                || pending.is_some()
                                || conversion.is_some()
                            {
                                return Err(UNREADABLE);
                            }
                            let current = opaque
                                .as_ref()
                                .and_then(|old| old.retained(log))
                                .ok_or(UNREADABLE)?;
                            let joined = retained::concurrent(
                                log,
                                name,
                                last_drop,
                                active().take_while(|(at, _)| *at <= rank),
                                current,
                                &mut retained_budget,
                            )?;
                            witnesses = None;
                            opaque = Some(File::Inline(joined));
                            continue;
                        }
                        // A preceding digest alone cannot prove that an
                        // edit kept the column, earlier strokes and erases.
                        // Require a complete enrollment or signed migration
                        // followed by observations of that exact selection.
                        if archive.is_none() {
                            let previous = witnesses.take();
                            let mut restored = None;
                            let mut follows = || {
                                let old = opaque.as_ref()?.retained(log)?;
                                saw_predecessor()?;
                                let next = f.retained(log)?;
                                if previous.is_none()
                                    && ink::retained_join(old, old, next).is_some()
                                {
                                    return Some(());
                                }
                                let checked = ink::follow_retired(previous.as_ref(), old, next)?;
                                if checked.conversion.is_some() {
                                    restored = Some((prior.as_ref()?, next));
                                }
                                witnesses = Some(checked.next);
                                Some(())
                            };
                            intact = v.imported.is_some()
                                || prior.is_none()
                                    && (last_drop.is_none()
                                        || retained::observed(log, name, last_drop, rank, v)
                                            .is_ok())
                                || intact && follows().is_some();
                            if let Some(source) = restored {
                                // Older writers saved the tablet return as a complete
                                // file. Only its exact proven predecessor can admit it.
                                initial = witnesses.take().map(std::borrow::Cow::Owned);
                                conversion = Some(source);
                                pending = None;
                                opaque = None;
                                continue;
                            }
                        }
                        pending = None;
                        conversion = None;
                        opaque = Some(f.clone());
                        remember(rank, None);
                    }
                    _ => return Err(UNREADABLE),
                }
            }
            if let Some(f) = opaque {
                // A checked chain can end with a retired pen sharing its ID
                // with a declared layer. Keep original bytes and exact splices.
                // Archive conversion and binding proofs still see the old hold.
                if archive.is_none() && binding.is_none() {
                    if let (Change::Pending(patch), File::Inline(bytes)) = (&last.data, &f) {
                        if ink::recovered_pen(bytes).is_some() {
                            // PenPatch::apply already verified these exact bytes.
                            // A pre-existing checkpoint commits to the raw digest.
                            return Ok(Cached::Original(bytes.clone(), patch.after));
                        }
                    }
                }
                if intact && archive.is_none() && binding.is_none() && pending.is_none() {
                    if let Some(raw) = f.retained(log).filter(|raw| ink::retained_page(raw)) {
                        return Ok(Cached::Original(raw.to_vec(), f.digest()));
                    }
                }
                if let (Some(hash), Some((raw, recovered))) = (pending, archive) {
                    if Sha256::digest(raw) != hash.finalize() {
                        return Err(UNREADABLE);
                    }
                    *recovered = true;
                }
                return Ok(Cached::Opaque(f));
            }
            let Some(page) = ink::apply_borrowed(initial.as_deref(), &edits) else {
                if initial.is_none() {
                    if let Some(raw) = split_original() {
                        if binding.is_none() && ink::retained_page(raw) {
                            return Ok(Cached::Original(raw.to_vec(), Sha256::digest(raw).into()));
                        }
                        return Ok(Cached::Opaque(File::Inline(raw.to_vec())));
                    }
                    let expected = archive.as_ref().map(|(raw, _)| Sha256::digest(raw).into());
                    if let Some(raw) =
                        ink::NativeChange::held_original(&edits, expected, conversion.is_some())
                    {
                        if let Some((_, recovered)) = archive {
                            *recovered = true;
                        }
                        return Ok(Cached::Opaque(File::Inline(raw)));
                    }
                }
                return Err(UNREADABLE);
            };
            if binding.is_some() {
                return Ok(Cached::Page(page));
            }
            if let Some(id) = name.strip_suffix("/ink") {
                let overlay = format!("{id}/overlay");
                if let Some(overlays) = log.paths.get(&overlay) {
                    if let Some(projected) = shapes::project(log, &overlay, overlays, have, &page)?
                    {
                        state = Some(projected)
                    }
                }
            }
            if state.is_none() && edits.is_empty() {
                if let Some((_, raw)) = conversion {
                    // A signed complete file kept its raw identity in
                    // earlier summaries. Reopening it must verify the same hash.
                    let hash = if matches!(last.data, Change::Opaque(..)) {
                        Sha256::digest(raw).into()
                    } else {
                        page.normalized_hash()
                    };
                    return Ok(Cached::Original(raw.to_vec(), hash));
                }
            }
            if state.is_none() && initial.is_none() && edits.len() == 1 {
                if let Some(raw) = edits[0].original() {
                    return Ok(Cached::Original(raw.to_vec(), page.normalized_hash()));
                }
            }
            Cached::Page(state.unwrap_or(page))
        }
    })
}

#[cfg(test)]
impl Batch {
    // Reproduce the complete-file observation written before stock
    // conversions were explicitly represented in the signed log.
    pub(crate) fn old_ink_return(key: &str, old: &[u8], new: &[u8]) -> Self {
        let mut batch = Self::default();
        batch.captured_ink.insert(
            key.to_owned(),
            Change::Opaque(Some(Sha256::digest(old).into()), File::Inline(new.to_vec())),
        );
        batch
    }
}

#[test]
fn archive_append_requires_the_signed_import_and_its_page_lifetime() -> R<()> {
    use base64::{engine::general_purpose::STANDARD, Engine};

    const INK: &str = "10000000-1111-4111-8111-111111111111/ink";
    let fixture: BTreeMap<String, Vec<String>> =
        serde_json::from_str(include_str!("../../tests/fixtures/restore-v2.json")).unwrap();
    let vault = Vault::new(&[1; 16], &[2; 32])?;
    let packet = STANDARD.decode(&fixture["siblings"][0]).unwrap();
    let pin = Vault::id(&packet);
    let mut importer = crate::legacy::Importer::new(vault.clone());
    importer.ingest(&pin, &packet, false)?;
    let mut saves = vec![];
    importer.finish(0, |p| {
        saves.push(p);
        Ok(())
    })?;
    let prior = saves.pop().ok_or(INVALID)?;
    let branch = prior.save.legacy_origin(&vault, &prior.objects)?;
    let seed = crate::legacy::writer_seed(&vault, &prior.save, &prior.objects)?;
    let mut main = Log::new(vault);
    main.receive(&prior.save, &prior.objects)?;
    let old = main.read(&pin, INK, |_| Err(MISSING))?.ok_or(INVALID)?;
    let mut draft = Log::new(Vault::new(&[3; 16], &[4; 32])?);
    let fork = draft.prepare(
        WriteContext::new(&[5; 32], 1, (0, 0), 1, 0),
        "branch",
        main.fork(&pin)?,
    )?;
    draft.receive(&fork.save, &fork.objects)?;
    draft.link(&main)?;
    let earlier = draft.clone();
    let mut remove = Batch::default();
    remove.put(INK.into(), Some(old.clone()), None)?;
    let late = draft.prepare(
        WriteContext::new(&[5; 32], 2, fork.clock, 3, 0),
        "edit",
        remove,
    )?;
    draft.receive(&late.save, &late.objects)?;

    // A browser may already have combined two imported ink assignments
    // before the next migration reaches the archive append.
    let mut again = Batch::default();
    again.import(&"b".repeat(64), branch, [7; 32])?;
    again.import_ink(INK.into(), ink::native_changes(None, &old).ok_or(INVALID)?)?;
    let second = main.prepare(
        WriteContext::new(&seed, 2, prior.clock, 2, 0),
        "import",
        again,
    )?;
    main.receive(&second.save, &second.objects)?;
    let prior_pin = &second.save.commitment;
    assert!(main.can_checkpoint());
    let (summary, objects) = main.checkpoint(&[7; 32], 0)?;
    let mut reduced = Log::new(main.vault().clone());
    reduced.resume(&summary.id, &objects)?;
    assert!(reduced.base(INK).is_some());
    assert!(reduced.paper_scope(None)?.expand.is_empty());
    assert_eq!(reduced.read("", INK, |_| Err(MISSING))?, Some(old.clone()));

    // Construct the typed save to test receipt validation independently
    // of the record limit. This tiny page must still fail materialization.
    let mut batch = Batch::default();
    batch.import(&"a".repeat(64), branch, [6; 32])?;
    let before = main.archived_binding_ink(prior_pin, INK)?.normalized_hash();
    batch.captured_ink.insert(
        INK.into(),
        Change::ArchiveAppend(before, 1, ink::native_changes(None, &old).ok_or(INVALID)?),
    );
    let prepare = |key, b| main.prepare(WriteContext::new(key, 3, second.clock, 3, 0), "import", b);
    let wrong = prepare(&[9; 32], batch.clone())?;
    assert_eq!(
        main.clone().receive(&wrong.save, &wrong.objects),
        Err(INVALID)
    );
    let signed = prepare(&seed, batch.clone())?;
    let Some(Change::ArchiveAppend(_, prefix, _)) = batch.captured_ink.get_mut(INK) else {
        unreachable!()
    };
    *prefix += 1;
    assert_ne!(
        signed.save.commitment,
        prepare(&seed, batch)?.save.commitment
    );

    let prior_log = main.clone();
    let previous = main.have();
    reduced.receive(&signed.save, &signed.objects)?;
    assert!(!reduced.can_checkpoint());
    assert_eq!(reduced.read("", INK, |_| Err(MISSING)), Err(HISTORY));
    assert!(reduced.paper_scope(None)?.expand.contains(INK));
    assert_eq!(reduced.keys(""), Err(HISTORY));
    assert!(reduced.keys_with_prefix("", "metadata").is_ok());
    assert_eq!(
        reduced.read(prior_pin, INK, |_| Err(MISSING))?,
        Some(old.clone())
    );
    main.receive(&signed.save, &signed.objects)?;
    // Stream.expand() checks this same fingerprint before replacing the
    // checkpoint with the original saves. Their validation still applies.
    assert_eq!(main.fingerprint(&reduced.have())?, reduced.tag());
    assert!(!main.same_lifetime(INK, &previous));
    assert!(main.same_lifetime(INK, &main.have()));
    assert_eq!(main.read(&pin, INK, |_| Err(MISSING))?, Some(old.clone()));
    assert_eq!(main.read("", INK, |_| Err(MISSING)), Err(UNREADABLE));
    assert!(!main.can_checkpoint());
    assert_eq!(main.checkpoint(&[2; 32], 0).err(), Some(HISTORY));
    let page = INK.strip_suffix("/ink").unwrap();
    let other = "20000000-1111-4111-8111-111111111111";
    assert!(!main.can_merge_page(prior_pin, page)?);
    assert!(!main.can_merge_order(prior_pin)?);
    assert!(main.can_merge_page(prior_pin, other)?);
    assert!(main.can_merge_page(&signed.save.commitment, page)?);
    assert!(main.removed(&signed.save.commitment)?.is_empty());
    assert_ne!(main.retirements(page)?, earlier.retirements(page)?);

    // An old fork can change a shape, image or page name without
    // changing the ink. Every annotation must check the ink receipt.
    let annotation = |key: String, bytes: &[u8]| -> R<Batch> {
        let mut source = earlier.clone();
        let mut edit = Batch::default();
        edit.put(key, None, Some(bytes.to_vec()))?;
        let late = source.prepare(
            WriteContext::new(&[5; 32], 2, fork.clock, 3, 0),
            "edit",
            edit,
        )?;
        source.receive(&late.save, &late.objects)?;
        let mut update = Batch::default();
        main.include(&mut update, &source, "", false, |_| Err(MISSING))?;
        Ok(update)
    };
    let overlay = br#"{"shapes":[],"tombstones":{"stale":{"ts":1,"actor":"a"}}}"#;
    for (key, value) in [
        (format!("{page}/overlay"), overlay.as_slice()),
        (format!("{page}/photo.png"), b"image".as_slice()),
        (format!("page-{page}/name"), b"renamed".as_slice()),
    ] {
        assert_eq!(annotation(key, value).err(), Some(RESTORED_PAGE));
    }
    assert!(!annotation(format!("page-{other}/name"), b"another")?.is_empty());
    // An old offline browser can send the annotation directly to Main,
    // with no branch inclusion and no ink edit. Keep its original pin and
    // independent page visible, even when the old files were already cached.
    let files = [
        (format!("{page}/overlay"), overlay.as_slice()),
        (format!("{page}/photo.png"), b"image".as_slice()),
        (format!("page-{page}/name"), b"renamed".as_slice()),
    ];
    let untouched = format!("page-{other}/name");
    let mut sidecars = Batch::default();
    for (file, bytes) in &files {
        sidecars.put(file.clone(), None, Some(bytes.to_vec()))?;
    }
    sidecars.put(untouched.clone(), None, Some(b"other".to_vec()))?;
    let offline = prior_log.prepare(
        WriteContext::new(&[21; 32], 1, second.clock, 6, 0),
        "edit",
        sidecars,
    )?;
    for first in [false, true] {
        let mut log = if first {
            prior_log.clone()
        } else {
            main.clone()
        };
        log.receive(&offline.save, &offline.objects)?;
        if first {
            for (file, _) in &files {
                assert!(log.read("", file, |_| Err(MISSING))?.is_some());
            }
            log.receive(&signed.save, &signed.objects)?;
        }
        let pin = &offline.save.commitment;
        assert!(log.separate_page(pin, page)?);
        assert!(!log.separate_page(pin, other)?);
        assert_eq!(
            log.read("", &untouched, |_| Err(MISSING))?,
            Some(b"other".to_vec())
        );
        for (file, _) in &files {
            assert!(log.read("", file, |_| Err(MISSING))?.is_none());
            assert!(log.read(pin, file, |_| Err(MISSING))?.is_some());
        }
        let name = format!("page-{page}/name");
        let mut change = Batch::default();
        change.put(name.clone(), None, Some(b"current".to_vec()))?;
        let next = log.prepare(
            WriteContext::new(&[22; 32], 1, signed.clock, 7, 0),
            "edit",
            change,
        )?;
        log.receive(&next.save, &next.objects)?;
        assert_eq!(
            log.read("", &name, |_| Err(MISSING))?,
            Some(b"current".to_vec())
        );

        // A later retirement acknowledges the offline save without
        // bringing back marks that were never on this new page.
        let mut remove = Batch::default();
        remove.put(INK.into(), Some(old.clone()), None)?;
        let end = log.prepare(
            WriteContext::new(&[24; 32], 1, next.clock, 8, 0),
            "edit",
            remove,
        )?;
        log.receive(&end.save, &end.objects)?;
        assert!(!log.can_checkpoint());
        assert!(log.separate_page(pin, page)?);
        for (file, _) in &files[..2] {
            assert!(log.read("", file, |_| Err(MISSING))?.is_none());
            assert!(log.read(pin, file, |_| Err(MISSING))?.is_some());
        }
    }
    let mut clear = Batch::default();
    clear.put(INK.into(), Some(old), None)?;
    let removal = main.prepare(
        WriteContext::new(&[8; 32], 1, signed.clock, 4, 0),
        "edit",
        clear,
    )?;
    reduced.receive(&removal.save, &removal.objects)?;
    assert!(reduced.paper_scope(None)?.expand.is_empty());
    assert_eq!(reduced.read("", INK, |_| Err(MISSING))?, None);
    assert_eq!(
        reduced.read(&signed.save.commitment, INK, |_| Err(MISSING)),
        Err(HISTORY)
    );
    // A publication can quote the exact source rank and assignment, but
    // its own signature cannot supply the original migration receipt.
    let (at, entry) = main.paths[INK].last_key_value().ok_or(INVALID)?;
    let mut forwarded = Batch::default();
    forwarded.inherited.push(Contribution {
        at: at.clone(),
        commitment: signed.save.commitment.clone(),
        edits: Edits::from([(INK.into(), entry.data.clone())]),
    });
    let copied = draft.prepare(
        WriteContext::new(&[5; 32], 3, late.clock, 4, 0),
        "update",
        forwarded,
    )?;
    assert_eq!(draft.receive(&copied.save, &copied.objects), Err(INVALID));
    for (target, source) in [(&main, &draft), (&draft, &main)] {
        let mut update = Batch::default();
        assert_eq!(
            target.include(&mut update, source, "", false, |_| Err(MISSING)),
            Err(RESTORED_PAGE)
        );
        assert!(update.is_empty());
    }
    Ok(())
}

#[test]
fn new_publications_must_fit_an_older_writers_independent_rotated_seals() -> R<()> {
    let log = Log::new(Vault::new(&[3; 16], &[4; 32])?);
    let ctx = WriteContext::new(&[2; 32], 1, (0, 0), 10, 0);
    // Model a forwarded selection using descriptors only. The first 63
    // files and the final opaque assignment share at least their first ID.
    let prepare = |len: u64, extra: u64, aliases: bool| {
        let mut batch = Batch::default();
        let mut edits = Edits::new();
        for i in 1..=64u8 {
            let suffix = if aliases { 1 } else { i };
            let file = File::External(Chunks {
                len: len + if i == 64 { extra } else { 0 },
                digest: [suffix; 32],
                ids: vec!["00".repeat(32), hex::encode([suffix; 32])],
            });
            if i == 64 {
                batch
                    .captured_ink
                    .insert("p/ink".into(), Change::Opaque(None, file));
            } else {
                edits.insert(format!("api/{i}"), Change::File(file));
            }
        }
        batch.inherited.push(Contribution {
            at: Rank {
                clock: (1, 0),
                stream: "05".repeat(16),
                writer: writer(&[6; 32]),
                seq: 1,
            },
            commitment: "07".repeat(32),
            edits,
        });
        log.prepare(ctx, "merge", batch)
    };
    // With two 57-byte seals each, these 64 files fit exactly in 256 MiB.
    let exact = (4 << 20) - 114;
    assert!(prepare(exact, 0, false).is_ok());
    assert!(prepare(exact, 1, false).is_err());
    for aliases in [false, true] {
        assert!(prepare(4_200_000, 0, aliases).is_err());
    }
    Ok(())
}

#[test]
fn existing_saves_with_more_aliases_than_reseal_slots_still_replay() -> R<()> {
    let mut log = Log::new(Vault::new(&[3; 16], &[4; 32])?);
    let ctx = WriteContext::new(&[2; 32], 1, (0, 0), 10, 0);
    let mut batch = Batch::default();
    batch.put("first".into(), None, Some(vec![9; 32 << 10]))?;
    let packet = log.prepare(ctx, "edit", batch)?;
    // Sign a formerly valid placement with 4097 assignments to one object.
    let (mut head, mut body, _) = packet.save.open(&log.vault, &packet.objects)?;
    let file = body.edits["first"].clone();
    for i in 0..4096 {
        body.edits.insert(format!("api/{i}"), file.clone());
    }
    let data = wire::encode(&body)?;
    head.digest = body.digest(&data)?;
    let old = Save::wrap(
        &log.vault,
        ctx,
        &head,
        &data,
        packet.objects,
        body.references(),
    )?;
    assert_eq!(old.objects.len(), 1);
    assert!(log.receive(&old.save, &old.objects)?);
    assert!(!log.receive(&old.save, &old.objects)?);
    let repacked = log.reseal(ctx.seed, 1, &old.save, &old.objects)?;
    assert_eq!(repacked.objects.len(), 1);
    assert_eq!(repacked.save.commitment, old.save.commitment);
    Ok(())
}

#[test]
fn complete_prefix_hashes_stop_before_the_final_piece() {
    let bytes = vec![42; 2 * wire::PIECE + 1];
    for len in [
        32 << 10,
        wire::PIECE,
        4_200_000,
        2 * wire::PIECE,
        bytes.len(),
    ] {
        let (full, prefixes) = asset_hashes(&bytes[..len]);
        assert_eq!(full, <[u8; 32]>::from(Sha256::digest(&bytes[..len])));
        assert_eq!(prefixes.len(), (len - 1) / wire::PIECE);
        for (index, prefix) in prefixes.iter().enumerate() {
            let end = (index + 1) * wire::PIECE;
            assert_eq!(*prefix, <[u8; 32]>::from(Sha256::digest(&bytes[..end])));
        }
    }
}

#[test]
fn older_separate_seals_of_one_file_must_both_authenticate() -> R<()> {
    let vault = Vault::new(&[3; 16], &[4; 32])?;
    let mut log = Log::new(vault);
    let photo = vec![9; 4_200_000];
    let mut crop = photo.clone();
    *crop.last_mut().unwrap() = 8;
    let mut batch = Batch::default();
    let files = [("first", &photo), ("second", &photo), ("third", &crop)];
    for (name, data) in files {
        batch.put(name.into(), None, Some(data.clone()))?;
    }
    let seed = [2; 32];
    let packet = log.prepare(WriteContext::new(&seed, 1, (0, 0), 1, 0), "edit", batch)?;
    // Recreate an older writer's independent, randomly encrypted copies.
    // Object locations are covered by the envelope, not the origin.
    let (header, mut body, _) = packet.save.open(&log.vault, &packet.objects)?;
    let mut objects = Objects::new();
    for (name, data) in files {
        let separate = Chunks::store(
            &log.vault,
            ASSET,
            data,
            Sha256::digest(data).into(),
            &mut objects,
        )?;
        body.edits
            .insert(name.into(), Change::File(File::External(separate)));
    }
    let second = &body.edits["second"].refs()[0];
    let mut old = packet.save.clone();
    old.objects = body.references();
    let old = old.package(
        &log.vault,
        &seed,
        0,
        &header,
        &wire::encode(&body)?,
        objects,
    )?;
    assert_eq!(old.objects.len(), 6);
    assert_eq!(
        old.objects.values().map(Vec::len).sum::<usize>(),
        12_600_246
    );
    let mut broken = old.objects.clone();
    broken.get_mut(second).unwrap()[17] ^= 1;
    assert!(log.receive(&old.save, &broken).is_err());
    assert!(log.have().is_empty());
    assert!(log.reseal(&seed, 1, &old.save, &broken).is_err());
    // All ciphertexts and their lengths are valid, but the order of
    // the tails must still agree with each complete signed digest.
    let (head, mut swapped, _) = packet.save.open(&log.vault, &packet.objects)?;
    {
        let mut files_mut = swapped.external_mut();
        let first = files_mut.next().unwrap();
        let third = files_mut.nth(1).unwrap();
        std::mem::swap(&mut first.ids[1], &mut third.ids[1]);
    }
    let mixed = packet.save.package(
        &log.vault,
        &seed,
        0,
        &head,
        &wire::encode(&swapped)?,
        packet.objects,
    )?;
    assert!(log.receive(&mixed.save, &mixed.objects).is_err());
    assert!(log.reseal(&seed, 1, &mixed.save, &mixed.objects).is_err());
    assert!(log.have().is_empty());
    assert!(log.receive(&old.save, &old.objects)?);
    assert!(log.receive(&old.save, &broken).is_err());
    assert!(log.receive(&mixed.save, &mixed.objects).is_err());
    let updated = Vault::from_hex(
        &log.scope(),
        &format!("{}.{}{}", "04".repeat(32), log.tag(), "05".repeat(32)),
    )?;
    let mut fresh = Log::new(updated);
    let next = fresh.reseal(&seed, 1, &old.save, &old.objects)?;
    assert_eq!(next.objects.len(), 3);
    assert_eq!(
        next.objects.values().map(Vec::len).sum::<usize>(),
        4_205_995
    );
    assert_eq!(next.save.commitment, old.save.commitment);
    assert!(log.receive(&next.save, &next.objects).is_err());
    assert!(fresh.receive(&next.save, &next.objects)?);
    for (key, data) in files {
        assert_eq!(
            fresh
                .read("", key, |id| Ok(next.objects[id].clone()))?
                .as_ref(),
            Some(data)
        );
    }
    Ok(())
}
