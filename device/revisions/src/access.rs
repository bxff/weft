//! A portable key contains the relay authorization and an unchanged library
//! recovery file. Only the authorization goes in a remote request.
use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

const PREFIX: &str = "weft_local_1_";
pub const LIMIT: usize = RECOVERY_LIMIT * 2;

fn validate(file: &[u8], relay: &str) -> Result<(), &'static str> {
    if !parse_recovery_key(file, relay)?.document.is_empty() {
        return Err(INVALID);
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub fn create_api_key(file: &[u8], relay: &str, token: &str) -> Result<String, &'static str> {
    validate(file, relay)?;
    let api = token
        .strip_prefix("chs_")
        .filter(|s| identifier(s, 64))
        .ok_or(INVALID)?;
    let mut data = hex::decode(api).map_err(|_| INVALID)?;
    data.extend_from_slice(file);
    data.extend_from_slice(&Sha256::digest(&data)[..16]);
    Ok(format!("{PREFIX}{}", URL_SAFE_NO_PAD.encode(data)))
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen(getter_with_clone))]
pub struct Script {
    pub file: String,
    pub authorization: String,
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub fn parse_api_key(secret: &str, relay: &str) -> Result<Script, &'static str> {
    if secret.len() > LIMIT {
        return Err(INVALID);
    }
    let raw = URL_SAFE_NO_PAD
        .decode(secret.strip_prefix(PREFIX).ok_or(INVALID)?)
        .map_err(|_| INVALID)?;
    let (data, tag) = raw.split_at(raw.len().saturating_sub(16));
    // Detect copy errors before contacting the trusted relay.
    if data.len() < 32 || Sha256::digest(data)[..16] != *tag {
        return Err(INVALID);
    }
    let (api, file) = data.split_at(32);
    validate(file, relay)?;
    Ok(Script {
        file: std::str::from_utf8(file).map_err(|_| INVALID)?.to_owned(),
        authorization: format!("chs_{}", hex::encode(api)),
    })
}
