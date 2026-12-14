//! The tablet and the offline importer use the same template bundle.
//! A tablet can update its own files or claim an identical imported one.
use super::TEMPLATE_LIMIT;
use crate::catalogue::{template_name, valid_image};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::collections::BTreeMap;
#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

pub const FILE_LIMIT: usize = 512 * 1024;
pub type Bundle = BTreeMap<String, (String, String, String)>;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub struct Templates {
    files: Bundle,
    used: usize,
    owner: String,
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
impl Templates {
    pub fn open(owner: &str, prior: &[u8]) -> Result<Templates, &'static str> {
        let files = if prior.is_empty() {
            Bundle::new()
        } else {
            serde_json::from_slice(prior).map_err(|_| "Invalid templates")?
        };
        Ok(Self {
            files,
            owner: owner.into(),
            used: prior.len().max(2),
        })
    }

    pub fn accepts(&self, name: &str) -> bool {
        name != "Blank"
            && template_name(name)
            && self
                .files
                .get(name)
                .is_none_or(|old| old.0.is_empty() || old.0 == self.owner)
    }

    pub fn add(&mut self, name: &str, kind: &str, bytes: &[u8]) -> bool {
        if !self.accepts(name) || bytes.len() > FILE_LIMIT {
            return false;
        }
        let valid = match kind {
            "template" => serde_json::from_slice::<serde_json::Value>(bytes)
                .is_ok_and(|v| v["items"].is_array()),
            "svg" => std::str::from_utf8(bytes).is_ok_and(|s| s.contains("<svg")),
            "png" => valid_image("page.png", bytes),
            _ => false,
        };
        if !valid {
            return false;
        }
        let file = (self.owner.clone(), kind.to_owned(), STANDARD.encode(bytes));
        // The values contain only strings, so JSON encoding is infallible.
        let next = match self.files.get(name) {
            Some(old) => {
                if old.0.is_empty() && (old.1 != file.1 || old.2 != file.2) {
                    return false;
                }
                self.used - serde_json::to_vec(old).unwrap().len()
            }
            None => {
                self.used
                    + serde_json::to_vec(name).unwrap().len()
                    + 1
                    + usize::from(!self.files.is_empty())
            }
        } + serde_json::to_vec(&file).unwrap().len();
        if next > TEMPLATE_LIMIT {
            return false;
        }
        self.used = next;
        self.files.insert(name.to_owned(), file);
        true
    }

    pub fn finish(self) -> Option<Vec<u8>> {
        (!self.files.is_empty()).then(|| serde_json::to_vec(&self.files).unwrap())
    }
}
