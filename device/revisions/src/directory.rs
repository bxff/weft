//! The library journal contains one encrypted directory. An entry pins the
//! first revision we saw, so writing on a page never needs a directory edit.
use crate::{catalogue::uuid, identifier, INVALID};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};

pub mod templates;

pub const TEMPLATE_LIMIT: usize = 4 * 1024 * 1024;

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Book {
    pub library: String,
    pub key: String,
    pub revision: String,
    pub kind: String,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Entry {
    pub document: String,
    pub metadata: String,
    /// Direct choice only. Inheritance follows the verified directory tree.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub excluded: bool,
    /// Native Trash is local. Only the reporting tablet can clear its marker.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub trashed_by: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub book: Option<Book>,
    /// Last live save that changed the listing. Enrollment still uses the
    /// original anchor when resuming an interrupted installation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub indexed: Option<String>,
}

// An explicit pause survives re-including the parent. Trash follows moves.
// The tablet must still receive those moves, including a restore from Trash.
#[derive(Default, Serialize)]
pub struct Visibility {
    pub excluded: BTreeSet<String>,
    pub trash: BTreeSet<String>,
}

pub fn visibility(entries: &[Entry]) -> Result<Visibility, &'static str> {
    let mut view = Visibility::default();
    for entry in entries {
        let meta: serde_json::Value = serde_json::from_str(&entry.metadata).map_err(|_| INVALID)?;
        let parent = meta["parent"].as_str().ok_or(INVALID)?;
        if entry.excluded || view.excluded.contains(parent) {
            view.excluded.insert(entry.document.clone());
        }
        if !entry.trashed_by.is_empty()
            || parent == "trash"
            || meta["deleted"] == true
            || view.trash.contains(parent)
        {
            view.trash.insert(entry.document.clone());
        }
    }
    Ok(view)
}

pub fn exclusions(entries: &[Entry]) -> Result<BTreeSet<String>, &'static str> {
    if !entries.iter().any(|entry| entry.excluded) {
        return Ok(BTreeSet::new());
    }
    Ok(visibility(entries)?.excluded)
}

/// Only these fields are shared between the two native folder files.
/// Each device keeps the other fields written by its own firmware.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Listing {
    pub name: String,
    pub parent: String,
    pub pinned: bool,
}

impl Listing {
    pub fn read(meta: &serde_json::Value) -> Option<Self> {
        if meta.get("deleted").is_some_and(|v| v != false) {
            return None;
        }
        Some(Self {
            name: meta["visibleName"]
                .as_str()
                .filter(|s| !s.is_empty())?
                .into(),
            parent: meta["parent"]
                .as_str()
                .filter(|s| s.is_empty() || uuid(s))?
                .into(),
            pinned: meta.get("pinned").map_or(Some(false), |v| v.as_bool())?,
        })
    }

    // A field that already changed on the published version takes precedence.
    pub fn rebase(&self, base: &Self, published: &Self) -> Self {
        let mut next = published.clone();
        if base.name == published.name {
            next.name.clone_from(&self.name);
        }
        if base.parent == published.parent {
            next.parent.clone_from(&self.parent);
        }
        if base.pinned == published.pinned {
            next.pinned = self.pinned;
        }
        next
    }

    pub fn apply(&self, mut meta: serde_json::Value, now: u64) -> Option<String> {
        let before = Self::read(&meta)?;
        if self.name.trim().is_empty() || !self.parent.is_empty() && !uuid(&self.parent) {
            return None;
        }
        if self != &before {
            meta["visibleName"] = self.name.clone().into();
            meta["parent"] = self.parent.clone().into();
            if before.pinned != self.pinned {
                meta["pinned"] = self.pinned.into();
            }
            if let Some(version) = meta.get_mut("version") {
                *version = version.as_u64()?.checked_add(1)?.into();
            }
            let last = meta
                .get("lastModified")
                .map_or(Some(0u64), |v| v.as_str()?.parse().ok())?;
            meta["lastModified"] = now.max(last.checked_add(1)?).to_string().into();
        }
        serde_json::to_string(&meta).ok()
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn edit_listing(
    raw: &str,
    name: &str,
    parent: &str,
    pinned: bool,
    now: u64,
) -> Result<String, &'static str> {
    let meta: serde_json::Value = serde_json::from_str(raw).map_err(|_| INVALID)?;
    let next = Listing {
        name: name.into(),
        parent: parent.into(),
        pinned,
    };
    if next == Listing::read(&meta).ok_or(INVALID)? {
        return Ok(raw.into());
    }
    let folder = meta["type"] == "CollectionType";
    let after = next.apply(meta, now).ok_or(INVALID)?;
    if !folder && crate::catalogue::metadata_parent(raw.as_bytes(), after.as_bytes()).is_none() {
        return Err(INVALID);
    }
    Ok(after)
}

/// Parents before children, without relying on the depth of the folder tree.
pub fn decode(bytes: &[u8], root: &str) -> Result<Vec<Entry>, &'static str> {
    if !identifier(root, 32) {
        return Err(INVALID);
    }
    let entries: Vec<serde_json::Value> = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    if !entries
        .windows(2)
        .all(|w| w[0]["document"].as_str() < w[1]["document"].as_str())
    {
        return Err(INVALID);
    }
    let mut names = HashSet::new();
    let mut scopes = HashSet::from([root.to_owned()]);
    let mut children = HashMap::<String, Vec<Entry>>::new();
    let count = entries.len();
    for raw in entries {
        // Require named fields. Serde also accepts structs as arrays.
        if !raw.is_object()
            || raw.get("book").is_some_and(|book| !book.is_object())
            || raw.get("indexed").is_some_and(|id| !id.is_string())
        {
            return Err(INVALID);
        }
        let entry: Entry = serde_json::from_value(raw).map_err(|_| INVALID)?;
        let meta: serde_json::Value = serde_json::from_str(&entry.metadata).map_err(|_| INVALID)?;
        let parent = meta["parent"].as_str().ok_or(INVALID)?;
        let valid = match &entry.book {
            None => meta["type"] == "CollectionType" && entry.indexed.is_none(),
            Some(book) => {
                meta["type"] == "DocumentType"
                    && matches!(book.kind.as_str(), "notebook" | "pdf" | "epub")
                    && crate::Vault::from_hex(&book.library, &book.key).is_ok()
                    && identifier(&book.revision, 64)
                    && entry.indexed.as_ref().is_none_or(|id| identifier(id, 64))
                    && scopes.insert(book.library.clone())
            }
        };
        if !valid
            || entry
                .trashed_by
                .iter()
                .any(|id| id != "legacy" && !identifier(id, 32))
            || !uuid(&entry.document)
            || !names.insert(entry.document.to_ascii_lowercase())
            || !meta["visibleName"].as_str().is_some_and(|s| !s.is_empty())
            || meta.get("deleted").is_some_and(|v| !v.is_boolean())
        {
            return Err(INVALID);
        }
        children.entry(parent.to_owned()).or_default().push(entry);
    }
    let mut ordered = children.remove("").unwrap_or_default();
    ordered.extend(children.remove("trash").unwrap_or_default());
    for index in 0..count {
        let parent = ordered.get(index).ok_or("Missing folder or folder cycle")?;
        if parent.book.is_none() {
            if let Some(items) = children.remove(&parent.document) {
                ordered.extend(items);
            }
        }
    }
    Ok(ordered)
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn read_directory(bytes: &[u8], root: &str) -> Result<Vec<u8>, &'static str> {
    listing(&decode(bytes, root)?)
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn listing(entries: &[Entry]) -> Result<Vec<u8>, &'static str> {
    serde_json::to_vec(&(entries, visibility(entries)?)).map_err(|_| INVALID)
}

#[test]
fn a_pin_cannot_echo_a_rename_the_writer_has_not_seen() {
    let folder = |name: &str, pinned| Listing {
        name: name.into(),
        parent: String::new(),
        pinned,
    };
    let old = folder("A", false);
    let renamed = folder("B", false);
    let pinned = folder("A", true);
    let published = pinned.rebase(&old, &renamed);
    assert_eq!(published, folder("B", true));
    let acknowledged = published.rebase(&renamed, &old);
    assert_eq!(acknowledged, pinned);
    assert_eq!(pinned.rebase(&acknowledged, &published), published);
}
