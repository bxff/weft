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
