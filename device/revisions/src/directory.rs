//! The library journal contains one encrypted directory. An entry pins the
//! first revision we saw, so writing on a page never needs a directory edit.
use crate::{catalogue::uuid, identifier, INVALID};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub book: Option<Book>,
    /// Last live save that changed the listing. Enrollment still uses the
    /// original anchor when resuming an interrupted installation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub indexed: Option<String>,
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
                    && identifier(&book.library, 32)
                    && identifier(&book.key, 64)
                    && identifier(&book.revision, 64)
                    && entry.indexed.as_ref().is_none_or(|id| identifier(id, 64))
                    && scopes.insert(book.library.clone())
            }
        };
        if !valid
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
    serde_json::to_vec(&decode(bytes, root)?).map_err(|_| INVALID)
}
