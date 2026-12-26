//! Older devices left original pages beside the editor's active ink.
//! Keep those authenticated files in history. Only a proved sidecar may
//! stay local, and it never supplies bytes for a missing primary.
use super::*;
#[cfg(test)]
mod tests;
use crate::catalogue::{document_pages, uuid};
use delta::{Cached, File};

const MAX_BYTES: u64 = 32 << 20;
const SUFFIXES: [&str; 2] = [".rm.clean", ".rm.bak-crosshatch"];

#[derive(Clone)]
pub(super) struct Proof {
    key: String,
    doc: String,
    page: String,
    len: u64,
}

// Only signed, fully validated objects enter this map. No second copy of
// a page or its strokes is kept. None means a checked but invalid body.
pub(super) type Proofs = BTreeMap<[u8; 32], Option<Proof>>;

fn name(bytes: &[u8]) -> Option<(&str, &str, &[u8])> {
    let (header, rest) = bytes.split_first_chunk::<37>()?;
    let len = u32::from_le_bytes(header[1..5].try_into().ok()?) as usize;
    if header[0] != 1 {
        return None;
    }
    let (path, _) = rest.split_at_checked(len)?;
    let (doc, base) = std::str::from_utf8(path).ok()?.split_once('/')?;
    let page = SUFFIXES
        .iter()
        .find_map(|suffix| base.strip_suffix(suffix))?;
    (uuid(doc) && uuid(page)).then_some((doc, page, path))
}

// The first authenticated piece always contains the entire short path.
// Check every key, since a later save may reuse these chunks by digest.
pub(super) fn candidate(len: u64, bytes: &[u8]) -> bool {
    len <= MAX_BYTES && name(bytes).is_some()
}

pub(super) fn inspect(bytes: &[u8]) -> Option<Proof> {
    let (doc, page, path) = name(bytes)?;
    let payload = bytes.get(37 + path.len()..)?;
    if bytes.len() as u64 > MAX_BYTES
        || bytes[5..37] != Sha256::digest(payload)[..]
        || !ink::framed(payload)
    {
        return None;
    }
    ink::native_hash(payload)?;
    Some(Proof {
        key: format!("native/{}", Vault::id(path)),
        doc: doc.into(),
        page: page.into(),
        len: bytes.len() as u64,
    })
}

impl Log {
    // The encrypted name alone tells us which pages may need this
    // evidence. Preserve their original assignments even if a browser
    // hasn't fetched a referenced backup object yet.
    pub(super) fn backup_pages(&self) -> BTreeMap<String, String> {
        let mut found = BTreeMap::new();
        if !self
            .paths
            .range("native/".to_owned()..)
            .next()
            .is_some_and(|(k, _)| k.starts_with("native/"))
        {
            return found;
        }
        let Ok(Cached::File(File::Inline(raw))) = self.view("document", None) else {
            return found;
        };
        let Ok(doc) = std::str::from_utf8(&raw) else {
            return found;
        };
        if !uuid(doc) {
            return found;
        }
        let Ok(Cached::File(File::Inline(content))) = self.view("content", None) else {
            return found;
        };
        let Ok(pages) = document_pages(&content) else {
            return found;
        };
        for page in pages {
            for ext in SUFFIXES {
                let key = format!(
                    "native/{}",
                    Vault::id(format!("{doc}/{page}{ext}").as_bytes())
                );
                if self.paths.contains_key(&key) {
                    found.insert(key, page.clone());
                }
            }
        }
        found
    }

    #[cfg(unix)]
    pub(crate) fn signed_backup(&self, key: &str, bytes: &[u8]) -> bool {
        if !self.local_backups().contains_key(key) {
            return false;
        }
        let digest: [u8; 32] = Sha256::digest(bytes).into();
        self.paths.get(key).is_some_and(|path| {
            path.values().any(|row| {
                row.visible(None)
                    && matches!(&row.data, Change::File(file) if file.digest()==digest)
            })
        })
    }

    fn backup_owner(&self, at: Option<&[Have]>, owner: &str, page: &str) -> bool {
        let known = |key: &str| {
            self.view(key, at).or_else(|e| {
                // A prior checkpoint may have folded a value entirely
                // before this observation. Never use a newer folded value.
                if e == HISTORY
                    && at.is_some_and(|h| {
                        !self
                            .paths
                            .get(key)
                            .is_some_and(|path| path.values().any(|row| row.visible(Some(h))))
                            && self
                                .prefix
                                .as_ref()
                                .and_then(|p| p.last.get(key))
                                .is_some_and(|last| last.in_set(h))
                    })
                {
                    self.base(key).cloned().ok_or(e)
                } else {
                    Err(e)
                }
            })
        };
        if !matches!(known("document"),Ok(Cached::File(File::Inline(d))) if d==owner.as_bytes()) {
            return false;
        }
        let Ok(Cached::File(File::Inline(content))) = known("content") else {
            return false;
        };
        if !document_pages(&content).is_ok_and(|pages| pages.iter().any(|p| p == page)) {
            return false;
        }
        let ink_key = format!("{page}/ink");
        match known(&ink_key) {
            Ok(Cached::Page(p)) => ink::native_hash(p.page()).is_some(),
            Ok(Cached::Original(data, _)) => ink::native_hash(&data).is_some(),
            _ => false,
        }
    }

    fn local_backup(&self, key: &str, path: &Path) -> Option<String> {
        if self.base(key).is_some() {
            return None;
        }
        let mut active = None;
        for (at, row) in path.iter().filter(|(_, row)| row.visible(None)) {
            let inline;
            let proof = match &row.data {
                Change::File(File::Inline(bytes)) => {
                    inline = inspect(bytes)?;
                    &inline
                }
                Change::File(File::External(c)) => self
                    .backup_proofs
                    .get(&c.digest)?
                    .as_ref()
                    .filter(|p| p.len == c.len)?,
                _ => return None,
            };
            if proof.key != key || !row.publications.contains(at) || self.waiting.contains(at) {
                return None;
            }
            let receipt = self.timeline.get(at)?;
            if let Some(have) = self.selected(&receipt.id).ok()? {
                if !self.same_lifetime(&format!("{}/ink", proof.page), &have)
                    || !self.backup_owner(Some(&have), &proof.doc, &proof.page)
                {
                    return None;
                }
            }
            if active.is_none() {
                if !self.backup_owner(None, &proof.doc, &proof.page) {
                    return None;
                }
                active = Some(proof.page.clone());
            }
        }
        active
    }

    #[cfg(unix)]
    pub(crate) fn owns_backup(&self, id: &str, key: &str, page: &str) -> bool {
        let Ok(selected) = self.selected(id) else {
            return false;
        };
        let Some(first) = self.paths.get(key).and_then(|path| {
            path.iter()
                .find(|(_, row)| row.visible(selected.as_deref()) && row.visible(None))
        }) else {
            return false;
        };
        let Ok(Cached::File(File::Inline(raw))) = self.view("document", None) else {
            return false;
        };
        let Ok(doc) = std::str::from_utf8(&raw) else {
            return false;
        };
        first.1.publications.contains(first.0) && self.backup_owner(selected.as_deref(), doc, page)
    }

    pub(crate) fn local_backups(&self) -> &BTreeMap<String, String> {
        self.backups.get_or_init(|| {
            self.paths
                .range("native/".to_string()..)
                .take_while(|(key, _)| key.starts_with("native/"))
                .filter_map(|(key, path)| {
                    self.local_backup(key, path).map(|page| (key.clone(), page))
                })
                .collect()
        })
    }
}

// A checkpoint retains the signed assignments, including references to
// external chunks. Fetch just those named after an active sheet. A preview
// never needs a recovery file, and a missing object stays pending.
#[cfg(any(test, target_arch = "wasm32"))]
impl Log {
    pub(super) fn backup_chunks(&self) -> Vec<&wire::Chunks> {
        if self.prefix.is_none() || self.fork.is_some() {
            return vec![];
        }
        let mut pending = self
            .paths
            .range("native/".to_string()..)
            .take_while(|(key, _)| key.starts_with("native/"))
            .flat_map(|(key, path)| {
                path.iter().filter_map(move |(at, row)| {
                    let Change::File(File::External(c)) = &row.data else {
                        return None;
                    };
                    (row.visible(None)
                        && row.publications.contains(at)
                        && c.len <= MAX_BYTES
                        && !c.ids.is_empty()
                        && c.ids.len() == (c.len as usize).div_ceil(wire::PIECE)
                        && !self.backup_proofs.contains_key(&c.digest))
                    .then_some((key, c))
                })
            })
            .peekable();
        if pending.peek().is_none() {
            return vec![];
        }
        let keys = self.backup_pages();
        let mut seen = BTreeSet::new();
        pending
            .filter_map(|(key, c)| (keys.contains_key(key) && seen.insert(c.digest)).then_some(c))
            .collect()
    }

    pub(super) fn check_backup(&mut self, objects: &Objects) -> R<()> {
        let c = self
            .backup_chunks()
            .into_iter()
            .find(|c| c.ids.iter().all(|id| objects.contains_key(id)))
            .ok_or(MISSING)?;
        let bytes = c.read(&self.vault, delta::ASSET, |id| {
            objects.get(id).cloned().ok_or(MISSING)
        })?;
        self.backup_proofs.insert(c.digest, inspect(&bytes));
        self.backups.take();
        Ok(())
    }
}
