use super::*;
use wire::Chunks;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) enum File {
    Inline(#[serde(with = "serde_bytes")] Vec<u8>),
    External(Chunks),
}
pub(super) const ASSET: &str = "weft/asset/3";
impl File {
    fn capture(log: &Log, bytes: Vec<u8>, objects: &mut Objects) -> R<Self> {
        if bytes.len() < 32 << 10 {
            return Ok(Self::Inline(bytes));
        }
        let digest = Sha256::digest(&bytes);
        if let Some(old) = log.assets.get(digest.as_slice()) {
            if old.len == bytes.len() as u64 {
                return Ok(Self::External(old.clone()));
            }
        }
        Ok(Self::External(Chunks::store(
            &log.vault, ASSET, &bytes, objects,
        )?))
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
        objects: &mut Objects,
    ) -> R<Option<Self>> {
        let Some(next) = after else {
            return Ok(Some(Self::Remove));
        };
        let change = if key.ends_with("/ink") {
            // The browser may still add ink to the page. Keep a complete
            // replacement pending against its exact predecessor, even if
            // an external writer has rewritten the text into readable runs.
            if matches!(held, Some(HeldInk::SplitText)) {
                // Overlay claims need these bytes during replay without an
                // asset fetcher. The signed frame already chunks large pages.
                return Ok(Some(Self::Opaque(
                    Some(Sha256::digest(before.ok_or(INVALID)?).into()),
                    File::Inline(next),
                )));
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
                        File::capture(log, next, objects)?,
                    )
                } else {
                    Self::Converted(Sha256::digest(old).into(), full)
                }
            } else {
                Self::Opaque(
                    before.map(|data| Sha256::digest(data).into()),
                    File::capture(log, next, objects)?,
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
                Err(_) if key != "directory" => Self::File(File::capture(log, next, objects)?),
                Err(e) => return Err(e),
            }
        } else {
            Self::File(File::capture(log, next, objects)?)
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
    pub fn verify(&self, log: &Log, name: &str, fetch: impl FnMut(&str) -> R<Vec<u8>>) -> R<()> {
        match self {
            Self::File(_)
                if name.ends_with("/ink") || name.ends_with("/overlay") || name == "directory" =>
            {
                return Err(INVALID)
            }
            Self::Opaque(..) | Self::Native(_) | Self::Converted(..) if !name.ends_with("/ink") => {
                return Err(INVALID)
            }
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
            if !log.assets.get(&c.digest).is_some_and(|p| p == c) {
                c.verify(&log.vault, ASSET, fetch)?;
            }
        }
        Ok(())
    }
    pub fn rewrap(
        &self,
        source: &Log,
        destination: &Log,
        objects: &mut Objects,
        mut fetch: impl FnMut(&str) -> R<Vec<u8>>,
    ) -> R<Self> {
        let mut file = |f: &File, objects: &mut Objects| {
            File::capture(destination, f.read(source, &mut fetch)?, objects)
        };
        Ok(match self {
            Self::File(f) => Self::File(file(f, objects)?),
            Self::Opaque(b, f @ File::External(_)) => Self::Opaque(*b, file(f, objects)?),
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
            Self::Page(p) => Ok(Some(p.page().to_vec())),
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
    let source = have;
    let paper = paper::page_key(name)
        .then(|| log.paper_scope(have))
        .transpose()?;
    if paper.as_ref().is_some_and(|p| p.expand.contains(name)) {
        return Err(HISTORY);
    }
    let have = paper.as_ref().and_then(|p| p.for_key(name)).or(have);
    let last = path.iter().rev().find(|(_, v)| v.visible(have));
    let Some((at, last)) = last else {
        return Ok(log.base(name).cloned().unwrap_or(Cached::Absent));
    };
    let prefix = log.prefix.as_ref();
    let prior = prefix.and_then(|p| p.last.get(name));
    let visible = || path.iter().filter(|(_, v)| v.visible(have));
    let last_drop = visible()
        .rev()
        .find(|(_, v)| matches!(v.data, Change::Remove))
        .map(|(at, _)| at);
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
            let projection = shapes::fold(log, name, path, have, source)?;
            if !projection.claims.is_empty() {
                let id = name.strip_suffix("/overlay").ok_or(INVALID)?;
                let page = log
                    .view(&format!("{id}/ink"), source)?
                    .bytes(log, |_| Err(UNREADABLE))?
                    .ok_or(UNREADABLE)?;
                projection.check(&page)?;
            }
            Cached::File(File::Inline(projection.bytes))
        }
        Change::Native(_) | Change::Opaque(..) | Change::Converted(..) => {
            let mut initial = None;
            let mut opaque = None;
            if last_drop.is_none_or(|r| prior.is_some_and(|p| r < p)) {
                match log.base(name) {
                    Some(Cached::Page(p)) => initial = Some(p),
                    Some(Cached::Opaque(f)) => opaque = Some(f.clone()),
                    _ => (),
                }
            }
            let mut conversion = None;
            let mut edits = vec![];
            let mut state = None;
            // A sole, authenticated split enrollment stays opaque. Only
            // complete replacements with the exact prior digest may follow.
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
            for (_, v) in active() {
                if edits.len() == 1 && matches!(v.data, Change::Opaque(Some(_), _)) {
                    if let Some(raw) = split_original() {
                        opaque = Some(File::Inline(raw.to_vec()));
                        edits.clear();
                    }
                }
                // Converting or replacing an older held enrollment still
                // requires its exact signed predecessor fingerprint.
                if initial.is_none() && opaque.is_none() {
                    if let Change::Converted(digest, _) | Change::Opaque(Some(digest), _) = &v.data
                    {
                        if let Some(raw) = ink::NativeChange::held_original(&edits, Some(*digest)) {
                            if ink::apply_borrowed(None, &edits).is_none() {
                                opaque = Some(File::Inline(raw));
                                edits.clear();
                            }
                        }
                    }
                }
                match &v.data {
                    Change::Native(edit) if opaque.is_none() => edits.push(edit),
                    Change::Converted(old, edit) => {
                        let original = edit.original().ok_or(UNREADABLE)?;
                        if conversion == Some((old, original)) {
                            continue;
                        }
                        if !opaque.as_ref().is_some_and(|f| f.digest() == *old) {
                            return Err(UNREADABLE);
                        }
                        opaque = None;
                        conversion = Some((old, original));
                        edits.push(edit);
                    }
                    Change::Opaque(prior, f) => {
                        if opaque
                            .as_ref()
                            .is_some_and(|old| File::digest(old) == f.digest())
                        {
                            continue;
                        }
                        let installed = if !edits.is_empty() || initial.is_some() {
                            let n = ink::apply_borrowed(initial, &edits).ok_or(UNREADABLE)?;
                            let raw = if initial.is_none() && edits.len() == 1 {
                                edits[0].original()
                            } else {
                                None
                            };
                            let fingerprint = Sha256::digest(raw.unwrap_or(n.page())).into();
                            initial = None;
                            edits.clear();
                            Some(fingerprint)
                        } else {
                            opaque.as_ref().map(File::digest)
                        };
                        if installed != *prior {
                            return Err(UNREADABLE);
                        }
                        conversion = None;
                        opaque = Some(f.clone());
                    }
                    _ => return Err(UNREADABLE),
                }
            }
            if let Some(f) = opaque {
                return Ok(Cached::Opaque(f));
            }
            let Some(page) = ink::apply_borrowed(initial, &edits) else {
                if initial.is_none() {
                    if let Some(raw) = split_original() {
                        return Ok(Cached::Opaque(File::Inline(raw.to_vec())));
                    }
                    let expected = archive.as_ref().map(|(raw, _)| Sha256::digest(raw).into());
                    if let Some(raw) = ink::NativeChange::held_original(&edits, expected) {
                        if let Some((_, recovered)) = archive {
                            *recovered = true;
                        }
                        return Ok(Cached::Opaque(File::Inline(raw)));
                    }
                }
                return Err(UNREADABLE);
            };
            if let Some(id) = name.strip_suffix("/ink") {
                let overlay = format!("{id}/overlay");
                if let Some(overlays) = log.paths.get(&overlay) {
                    if let Some(projected) = shapes::project(log, &overlay, overlays, have, &page)?
                    {
                        state = Some(projected)
                    }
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
