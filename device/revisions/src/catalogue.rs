//! The tablet and browser must agree which pages a v2 notebook contains.
use serde_json::Value;
use std::collections::HashSet;

pub const MAX_PAGES: usize = 4096;

pub fn uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

pub fn position(page: &Value) -> Option<&str> {
    page.pointer("/idx/value")?.as_str().filter(|key| {
        (2..=64).contains(&key.len()) && key.bytes().all(|byte| byte.is_ascii_lowercase())
    })
}

pub fn deleted(page: &Value) -> Option<bool> {
    match page.pointer("/deleted/value").and_then(Value::as_u64) {
        None if page.get("deleted").is_none() => Some(false),
        Some(0) => Some(false),
        Some(1) => Some(true),
        _ => None,
    }
}

pub fn live_order(content: &Value) -> Option<Vec<String>> {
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

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn notebook_pages(content: &[u8]) -> Result<Vec<String>, &'static str> {
    serde_json::from_slice(content)
        .ok()
        .and_then(|value| live_order(&value))
        .ok_or("Unsupported notebook catalogue")
}

pub fn document_parent(value: &Value) -> Option<&str> {
    if value["type"] != "DocumentType" || value.get("deleted").is_some_and(|v| v != false) {
        return None;
    }
    value["parent"].as_str().filter(|&p| p != "trash")
}

fn stamps(m: &Value) -> Option<(u64, u64)> {
    let version = m.get("version").map_or(Some(1), Value::as_u64)?;
    let modified = m
        .get("lastModified")
        .map_or(Some(0), |v| v.as_str()?.parse().ok())?;
    (version < u64::MAX).then_some((version, modified))
}

// Delivery and reconciliation must agree on the fields a move may change.
fn update(base: &Value, after: &Value) -> Option<(u64, u64)> {
    document_parent(base)?;
    document_parent(after)?;
    if after["visibleName"].as_str()?.is_empty() {
        return None;
    }
    let (old, time) = stamps(base)?;
    let (new, modified) = stamps(after)?;
    let changed = base["visibleName"] != after["visibleName"] || base["parent"] != after["parent"];
    if new < old || (changed && new == old) || modified < time {
        return None;
    }
    let mut value = base.clone();
    for key in ["parent", "visibleName", "version", "lastModified"] {
        if let Some(v) = after.get(key) {
            value[key] = v.clone();
        }
    }
    (value == *after).then_some((new, modified))
}

pub fn metadata_parent(prior: &[u8], next: &[u8]) -> Option<String> {
    let after = serde_json::from_slice(next).ok()?;
    update(&serde_json::from_slice(prior).ok()?, &after)?;
    Some(document_parent(&after)?.to_owned())
}

pub(crate) fn merge_metadata(base: &[u8], draft: &[u8], live: &[u8]) -> Option<Vec<u8>> {
    let mut result: Value = serde_json::from_slice(base).ok()?;
    let a: Value = serde_json::from_slice(draft).ok()?;
    let b: Value = serde_json::from_slice(live).ok()?;
    let (av, at) = update(&result, &a)?;
    let (bv, bt) = update(&result, &b)?;
    for key in ["parent", "visibleName"] {
        if a[key] != b[key] && a[key] != result[key] && b[key] != result[key] {
            return None;
        }
        result[key] = if a[key] == result[key] {
            &b[key]
        } else {
            &a[key]
        }
        .clone();
    }
    result["version"] = av.max(bv).checked_add(1)?.into();
    if a.get("lastModified").is_some() || b.get("lastModified").is_some() {
        result["lastModified"] = at.max(bt).to_string().into();
    }
    update(&a, &result)?;
    update(&b, &result)?;
    serde_json::to_vec(&result).ok()
}

#[test]
fn metadata_stamps_cannot_hide_other_changes() {
    use serde_json::json;
    let start = json!({"type":"DocumentType","parent":"","visibleName":"Notes","lastModified":"4"});
    let accepts = |changes: Value| {
        let mut next = start.clone();
        next.as_object_mut()
            .unwrap()
            .extend(changes.as_object().unwrap().clone());
        metadata_parent(start.to_string().as_bytes(), next.to_string().as_bytes()).is_some()
    };
    assert!(accepts(json!({"lastModified":"5"})));
    assert!(accepts(json!({"version":2,"visibleName":"Renamed"})));
    assert!(!accepts(json!({"version":1,"parent":"folder"})));
    assert!(!accepts(json!({"version":2,"lastModified":"3"})));
    assert!(!accepts(json!({"version":2,"deleted":true})));
    assert!(!accepts(json!({"version":2,"other":true})));
    assert!(!accepts(json!({"version":u64::MAX})));
}

#[test]
fn renaming_and_moving_commute() {
    let metadata = |name, parent, version| {
        serde_json::to_vec(&serde_json::json!({
            "type":"DocumentType", "parent":parent, "visibleName":name, "version":version
        }))
        .unwrap()
    };
    let base = metadata("A", "", 1u64);
    let moved = metadata("A", "folder", 3);
    let named = metadata("B", "", 2);
    for (a, b) in [(&moved, &named), (&named, &moved)] {
        assert_eq!(
            merge_metadata(&base, a, b),
            Some(metadata("B", "folder", 4))
        );
    }
    assert_eq!(merge_metadata(&base, &named, &metadata("C", "", 2)), None);
    assert_eq!(
        merge_metadata(&base, &moved, &metadata("B", "", u64::MAX - 1)),
        None
    );
}
