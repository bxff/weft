use std::{
    collections::{BTreeMap, HashMap, HashSet},
    ffi::OsStr,
    fs::File,
    io::{self, Read, Write},
    path::Path,
};

use crate::native_capture::{exchange_entries, regular_file, uuid};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{sha256_hex, sync_directory, PageEntry, Store};

const MAX_CATALOGUE: u64 = 32 << 20;
const MAX_PAGES: usize = 4096;
const STAGED_PREFIX: &str = ".weft-catalogue-";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NotebookView {
    pub before: Vec<String>,
    pub retired: Vec<String>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct PageProjection {
    pub before: Vec<String>,
    pub after: Vec<String>,
    staged: String,
    before_sha256: String,
    after_sha256: String,
}

impl PageProjection {
    fn staged_leaf(&self) -> Option<&str> {
        self.staged.strip_prefix(STAGED_PREFIX).filter(|name| {
            !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_alphanumeric())
        })?;
        Some(&self.staged)
    }
}

fn deferred() -> io::Error {
    io::Error::new(
        io::ErrorKind::WouldBlock,
        "native notebook catalogue changed or is unsupported",
    )
}

fn position(page: &Value) -> Option<&str> {
    page.pointer("/idx/value")?.as_str().filter(|key| {
        (2..=64).contains(&key.len()) && key.bytes().all(|byte| byte.is_ascii_lowercase())
    })
}

fn deleted(page: &Value) -> Option<bool> {
    match page.pointer("/deleted/value").and_then(Value::as_u64) {
        None if page.get("deleted").is_none() => Some(false),
        Some(0) => Some(false),
        Some(1) => Some(true),
        _ => None,
    }
}

fn live_order(content: &Value) -> Option<Vec<String>> {
    if content["fileType"] != "notebook" || content["formatVersion"].as_u64() != Some(2) {
        return None;
    }
    let pages = content.pointer("/cPages/pages")?.as_array()?;
    if pages.len() > MAX_PAGES {
        return None;
    }
    let mut seen = HashSet::new();
    let mut order = Vec::new();
    for page in pages {
        let id = page["id"]
            .as_str()
            .filter(|id| uuid(id) && seen.insert(*id))?;
        if !deleted(page)? {
            order.push((position(page)?, id));
        }
    }
    order.sort_unstable();
    if order.is_empty() || order.windows(2).any(|pair| pair[0].0 == pair[1].0) {
        return None;
    }
    Some(order.into_iter().map(|(_, id)| id.to_owned()).collect())
}

fn next_position(position: &str) -> Option<String> {
    let mut bytes = position.as_bytes().to_vec();
    if let Some(index) = bytes.iter().rposition(|byte| *byte != b'z') {
        bytes[index] += 1;
        bytes[index + 1..].fill(b'a');
    } else if bytes.len() < 64 {
        bytes.push(b'm');
    } else {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn revision(register: &Value) -> Option<(u64, u64)> {
    let (author, counter) = register["timestamp"].as_str()?.split_once(':')?;
    Some((author.parse().ok()?, counter.parse().ok()?))
}

fn revise(
    mut content: Value,
    view: &NotebookView,
    pages: &[PageEntry],
    actor: &str,
) -> Option<Value> {
    if live_order(&content)? != view.before
        || pages.is_empty()
        || pages.len() > MAX_PAGES
        || !uuid(actor)
    {
        return None;
    }
    let order: HashSet<_> = pages.iter().map(|page| page.id.as_str()).collect();
    if order.len() != pages.len()
        || order.iter().any(|id| !uuid(id))
        || view
            .before
            .iter()
            .any(|id| !order.contains(id.as_str()) && !view.retired.contains(id))
    {
        return None;
    }
    let cover = content["coverPageNumber"]
        .as_u64()
        .and_then(|index| view.before.get(index as usize))
        .and_then(|id| pages.iter().position(|page| page.id == *id));

    let cp = content.get_mut("cPages")?;
    let registry = cp.get_mut("uuids")?.as_array_mut()?;
    let mut authors = HashMap::new();
    let mut slots = HashSet::new();
    for entry in registry.iter() {
        let id = entry["first"].as_str().filter(|id| uuid(id))?;
        let slot = entry["second"]
            .as_u64()
            .filter(|slot| (1..=u16::MAX.into()).contains(slot))?;
        if !slots.insert(slot) || authors.insert(id.to_owned(), slot).is_some() {
            return None;
        }
    }
    let slot = if let Some(slot) = authors.get(actor) {
        *slot
    } else {
        let slot = slots.iter().copied().max().unwrap_or(0) + 1;
        if slot > u16::MAX.into() {
            return None;
        }
        registry.push(json!({ "first": actor, "second": slot }));
        slot
    };
    let original = std::mem::take(cp.get_mut("pages")?);
    let mut tombstones = Vec::new();
    let mut existing = BTreeMap::new();
    let mut keys = Vec::new();
    let mut counter = 0u64;
    for page in original.as_array()? {
        let id = page["id"].as_str()?.to_owned();
        for field in ["idx", "deleted", "template"] {
            if let Some(stamp) = page.get(field) {
                let (owner, version) = revision(stamp)?;
                if owner != 0 && !slots.contains(&owner) {
                    return None;
                }
                counter = counter.max(version);
            }
        }
        if deleted(page)? {
            if order.contains(id.as_str()) {
                return None;
            }
            tombstones.push(page.clone());
        } else {
            keys.push(position(page)?.to_owned());
            existing.insert(id, page.clone());
        }
    }
    keys.sort_unstable();
    while keys.len() < pages.len() {
        keys.push(next_position(keys.last()?)?);
    }
    let mut tick = || {
        counter = counter.checked_add(1)?;
        (counter < 1 << 48).then(|| format!("{slot}:{counter}"))
    };
    let mut next = Vec::new();
    for (page, key) in pages.iter().zip(keys) {
        let mut entry = match existing.remove(&page.id) {
            Some(entry) => entry,
            None => {
                json!({ "id": page.id, "template": { "value": page.template.as_deref().unwrap_or("Blank"), "timestamp": tick()? } })
            }
        };
        if position(&entry) != Some(&key) {
            entry["idx"]["value"] = key.into();
            entry["idx"]["timestamp"] = tick()?.into();
        }
        next.push(entry);
    }
    for mut entry in existing.into_values() {
        entry["deleted"]["value"] = 1.into();
        entry["deleted"]["timestamp"] = tick()?.into();
        tombstones.push(entry);
    }
    next.extend(tombstones);
    cp["pages"] = next.into();
    content["pageCount"] = pages.len().into();
    content["coverPageNumber"] = cover.unwrap_or(0).into();
    Some(content)
}

fn read_leaf(root: &Path, leaf: &str) -> io::Result<(File, Vec<u8>)> {
    let dir = File::open(root)?;
    let file = regular_file(&dir, OsStr::new(leaf), MAX_CATALOGUE)?;
    let mut bytes = Vec::new();
    (&file).take(MAX_CATALOGUE + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_CATALOGUE {
        return Err(deferred());
    }
    Ok((file, bytes))
}

impl Store {
    pub(crate) fn notebook_order(&self, doc: &str) -> Option<Vec<String>> {
        if !uuid(doc) {
            return None;
        }
        let (_, bytes) = read_leaf(&self.xochitl_dir, &format!("{doc}.content")).ok()?;
        live_order(&serde_json::from_slice(&bytes).ok()?)
    }

    /// The staging name holds the proposed bytes before the swap and the
    /// original catalogue afterward, even if the editor saves again.
    pub(crate) fn notebook_projection_installed(
        &self,
        projection: &PageProjection,
    ) -> Option<bool> {
        let (file, bytes) = read_leaf(&self.xochitl_dir, projection.staged_leaf()?).ok()?;
        let hash = sha256_hex(&bytes);
        if hash == projection.after_sha256 {
            return Some(false);
        }
        (hash == projection.before_sha256
            && file.sync_all().is_ok()
            && sync_directory(&self.xochitl_dir).is_ok())
        .then_some(true)
    }

    pub(crate) fn remove_notebook_projection(&self, projection: &PageProjection) {
        if let Some(leaf) = projection.staged_leaf() {
            if let Err(error) = std::fs::remove_file(self.xochitl_dir.join(leaf)) {
                eprintln!("cloud: could not clean up notebook projection ({error})");
            }
        }
    }

    pub(crate) fn project_notebook_catalogue(
        &self,
        doc: &str,
        view: &NotebookView,
        pages: &[PageEntry],
        actor: &str,
        prepare: impl FnOnce(PageProjection) -> io::Result<()>,
    ) -> io::Result<bool> {
        if !uuid(doc) {
            return Err(deferred());
        }
        #[cfg(target_os = "linux")]
        let locks = (!self.stock_owns_index)
            .then(|| super::qt_lock::NotebookLocks::acquire(doc))
            .transpose()?;
        let content = format!("{doc}.content");
        let meta = format!("{doc}.metadata");
        let (file, original) = read_leaf(&self.xochitl_dir, &content)?;
        let (_, metadata) = read_leaf(&self.xochitl_dir, &meta)?;
        let meta_value: Value = serde_json::from_slice(&metadata)?;
        if meta_value["type"] != "DocumentType"
            || meta_value["deleted"].as_bool() == Some(true)
            || meta_value["parent"] == "trash"
        {
            return Err(deferred());
        }
        let next =
            revise(serde_json::from_slice(&original)?, view, pages, actor).ok_or_else(deferred)?;
        let bytes = serde_json::to_vec(&next)?;
        self.record_document_reload(doc, true)?;
        file.sync_all()?;
        let mut staged = tempfile::Builder::new()
            .prefix(STAGED_PREFIX)
            .tempfile_in(&self.xochitl_dir)?;
        staged.write_all(&bytes)?;
        staged
            .as_file()
            .set_permissions(file.metadata()?.permissions())?;
        staged.as_file().sync_all()?;
        sync_directory(&self.xochitl_dir)?;
        let name = staged
            .path()
            .file_name()
            .and_then(OsStr::to_str)
            .ok_or_else(deferred)?
            .to_owned();
        staged.disable_cleanup(true);
        prepare(PageProjection {
            before: view.before.clone(),
            after: pages.iter().map(|page| page.id.clone()).collect(),
            staged: name.clone(),
            before_sha256: sha256_hex(&original),
            after_sha256: sha256_hex(&bytes),
        })?;
        #[cfg(target_os = "linux")]
        if let Some(locks) = &locks {
            locks.verify()?;
        }
        if read_leaf(&self.xochitl_dir, &content)?.1 != original
            || read_leaf(&self.xochitl_dir, &meta)?.1 != metadata
        {
            return Err(deferred());
        }
        let directory = File::open(&self.xochitl_dir)?;
        exchange_entries(&directory, OsStr::new(&name), OsStr::new(&content))?;
        // Keep the old catalogue until the relay acknowledges the swap.
        Ok(sync_directory(&self.xochitl_dir).is_ok())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projection_requires_the_observed_catalogue_and_keeps_the_native_page() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_owned());
        let doc = "11111111-1111-4111-a111-111111111111";
        let actor = "22222222-2222-4222-a222-222222222222";
        let a = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
        let b = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
        let pages = [a, b].map(|id| PageEntry {
            id: id.into(),
            template: None,
            file_index: None,
            native_index: None,
            last_modified: None,
        });
        assert!(store.create_notebook(doc, "Notes", "", 123, &pages));
        let native = store.page_path(doc, a);
        std::fs::write(&native, b"native page").unwrap();
        let content = format!("{doc}.content");
        let original = read_leaf(dir.path(), &content).unwrap().1;
        let view = NotebookView {
            before: vec![a.into(), b.into()],
            retired: vec![],
        };
        let reordered = [pages[1].clone(), pages[0].clone()];
        assert!(store
            .project_notebook_catalogue(doc, &view, &reordered, actor, |_| {
                Err(io::Error::other("could not record projection"))
            })
            .is_err());
        assert_eq!(read_leaf(dir.path(), &content).unwrap().1, original);
        let mut receipt = None;
        assert!(!store
            .project_notebook_catalogue(doc, &view, &reordered, actor, |projection| {
                assert_eq!(
                    store.notebook_projection_installed(&projection),
                    Some(false)
                );
                receipt = Some(projection);
                super::super::fail_directory_sync_once(dir.path());
                Ok(())
            })
            .unwrap());
        let receipt = receipt.unwrap();
        super::super::fail_directory_sync_once(dir.path());
        assert_eq!(store.notebook_projection_installed(&receipt), None);
        assert_eq!(store.notebook_projection_installed(&receipt), Some(true));
        assert_eq!(store.notebook_order(doc).unwrap(), [b, a]);
        assert_eq!(store.list_documents()[0].cover_page.as_deref(), Some(a));
        assert!(store
            .project_notebook_catalogue(doc, &view, &pages, actor, |_| unreachable!())
            .is_err());
        std::fs::write(dir.path().join(&content), original).unwrap();
        assert_eq!(store.notebook_projection_installed(&receipt), Some(true));
        store.remove_notebook_projection(&receipt);
        assert_eq!(std::fs::read(native).unwrap(), b"native page");
    }
}
