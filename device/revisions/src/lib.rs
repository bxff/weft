//! The relay addresses immutable objects by the hash of their ciphertext.
//! The expected ID comes from a trusted pointer or a decrypted revision.
use chacha20poly1305::{
    aead::{Aead, AeadInPlace, Payload},
    KeyInit, XChaCha20Poly1305,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

const NONCE: usize = 24;
const TAG: usize = 16;
const INVALID: &str = "Invalid encrypted object";

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
#[derive(Clone, Copy)]
pub enum Kind {
    Revision = 1,
    Data = 2,
    Cover = 3,
    TabletStatus = 4,
}

// A recovery key is the original 32-byte key followed by one
// ".<frontier digest><fresh key>" per rotation. Only the owner receives
// this string. Notebook keys travel inside the encrypted directory.
const MAX_ROTATIONS: usize = 24;
const KEY_ID: usize = 16;

#[derive(Clone)]
struct Key {
    id: [u8; KEY_ID],
    cut: [u8; 32],
    check: [u8; 32],
    cipher: XChaCha20Poly1305,
}

impl Key {
    fn new(scope: &[u8], prefix: &str, cut: [u8; 32], raw: &[u8]) -> Result<Self, &'static str> {
        let hash = Sha256::new()
            .chain_update(b"weft/key/2")
            .chain_update(scope)
            .chain_update(prefix)
            .finalize();
        use hmac::{Hmac, Mac};
        let mut check = <Hmac<Sha256> as Mac>::new_from_slice(raw).map_err(|_| INVALID)?;
        check.update(b"weft/verification/3");
        check.update(scope);
        Ok(Self {
            check: check.finalize().into_bytes().into(),
            id: hash[..KEY_ID].try_into().unwrap(),
            cut,
            cipher: XChaCha20Poly1305::new_from_slice(raw).map_err(|_| "Invalid content key")?,
        })
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
#[derive(Clone)]
pub struct Vault {
    scope: [u8; 16],
    keys: Vec<Key>,
}

fn random<const N: usize>() -> Result<[u8; N], &'static str> {
    let mut bytes = [0; N];
    getrandom::getrandom(&mut bytes).map_err(|_| "Secure randomness unavailable")?;
    Ok(bytes)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
impl Vault {
    #[cfg_attr(target_arch = "wasm32", wasm_bindgen(constructor))]
    pub fn new(scope: &[u8], key: &[u8]) -> Result<Vault, &'static str> {
        if key.len() != 32 {
            return Err("Invalid content key");
        }
        Ok(Self {
            scope: scope.try_into().map_err(|_| "Invalid library ID")?,
            keys: vec![Key::new(scope, &hex::encode(key), [0; 32], key)?],
        })
    }

    pub fn from_hex(library: &str, key: &str) -> Result<Vault, &'static str> {
        if !identifier(library, 32) || key.len() > 64 + MAX_ROTATIONS * 129 {
            return Err(INVALID);
        }
        let mut chunks = key.split('.');
        let first = chunks.next().unwrap();
        if !identifier(first, 64) {
            return Err(INVALID);
        }
        let mut vault = Self::new(&hex::decode(library).unwrap(), &hex::decode(first).unwrap())?;
        let mut used = vec![first];
        for chunk in chunks {
            if !identifier(chunk, 128) {
                return Err(INVALID);
            }
            let (cut, raw) = chunk.split_at(64);
            if used.contains(&raw) {
                return Err(INVALID);
            }
            let end = 64 + 129 * used.len();
            let next = Key::new(
                &vault.scope,
                &key[..end],
                hex::decode(cut).unwrap().try_into().unwrap(),
                &hex::decode(raw).unwrap(),
            )?;
            if vault.keys.iter().any(|k| k.id == next.id) {
                return Err(INVALID);
            }
            vault.keys.push(next);
            used.push(raw);
        }
        Ok(vault)
    }

    pub fn generate_key() -> Result<Vec<u8>, &'static str> {
        Ok(random::<32>()?.to_vec())
    }

    pub fn id(object: &[u8]) -> String {
        hex::encode(Sha256::digest(object))
    }

    pub fn seal(&self, kind: Kind, bytes: &[u8]) -> Result<Vec<u8>, &'static str> {
        self.encrypt(kind, bytes, "")
    }

    pub fn open(&self, kind: Kind, id: &str, object: &[u8]) -> Result<Vec<u8>, &'static str> {
        // Disposable reports and previews expire on key rotation.
        if Self::id(object) != id
            || matches!(kind, Kind::Cover | Kind::TabletStatus)
                && self.generation(object)? + 1 != self.keys.len()
        {
            return Err(INVALID);
        }
        self.decrypt(kind, object, "")
    }
}

impl Vault {
    fn generation(&self, object: &[u8]) -> Result<usize, &'static str> {
        match object.first() {
            Some(1) => Ok(0),
            Some(2) => {
                let tag = object.get(1..1 + KEY_ID).ok_or(INVALID)?;
                self.keys
                    .iter()
                    .position(|k| k.id == tag)
                    .filter(|&i| i != 0)
                    .ok_or(INVALID)
            }
            _ => Err(INVALID),
        }
    }

    fn overhead(&self) -> usize {
        1 + NONCE + TAG + if self.keys.len() > 1 { KEY_ID } else { 0 }
    }

    // v1: version || nonce || ciphertext || tag. v2 inserts the opaque key
    // ID before the nonce. Authenticate it with the scope and purpose.
    fn encrypt(&self, kind: Kind, bytes: &[u8], binding: &str) -> Result<Vec<u8>, &'static str> {
        let nonce = random::<NONCE>()?;
        let key = self.keys.last().unwrap();
        let mut object = Vec::with_capacity(self.overhead() + bytes.len());
        if self.keys.len() == 1 {
            object.push(1);
        } else {
            object.push(2);
            object.extend_from_slice(&key.id);
        }
        let context = self.context(kind, binding, &object);
        object.extend_from_slice(&nonce);
        let start = object.len();
        object.extend_from_slice(bytes);
        let tag = key
            .cipher
            .encrypt_in_place_detached((&nonce).into(), &context, &mut object[start..])
            .map_err(|_| "Encryption failed")?;
        object.extend_from_slice(&tag);
        Ok(object)
    }

    fn decrypt(&self, kind: Kind, object: &[u8], binding: &str) -> Result<Vec<u8>, &'static str> {
        let index = self.generation(object)?;
        let header = if index == 0 { 1 } else { 1 + KEY_ID };
        if object.len() < header + NONCE + TAG {
            return Err(INVALID);
        }
        let (nonce, msg) = object[header..].split_at(NONCE);
        self.keys[index]
            .cipher
            .decrypt(
                nonce.into(),
                Payload {
                    msg,
                    aad: &self.context(kind, binding, &object[..header]),
                },
            )
            .map_err(|_| INVALID)
    }

    fn context(&self, kind: Kind, binding: &str, header: &[u8]) -> Vec<u8> {
        [
            b"weft".as_slice(),
            header,
            &[kind as u8],
            &self.scope,
            binding.as_bytes(),
        ]
        .concat()
    }
}

fn identifier(value: &str, length: usize) -> bool {
    let hex = |b| matches!(b, b'0'..=b'9' | b'a'..=b'f');
    value.len() == length && value.bytes().all(hex)
}

pub const RECOVERY_LIMIT: usize = 4 * 1024 * 1024;
#[derive(Deserialize)]
#[serde(transparent)]
pub struct Pins(Vec<(String, Vec<String>)>);

impl Pins {
    fn tips(&self, scope: &str) -> Option<&[String]> {
        let i = self
            .0
            .binary_search_by(|(id, _)| id.as_str().cmp(scope))
            .ok()?;
        Some(&self.0[i].1)
    }

    pub fn valid(&self, library: &str) -> bool {
        self.0.windows(2).all(|w| w[0].0 < w[1].0)
            && self.0.iter().all(|(id, tips)| {
                id != library
                    && identifier(id, 32)
                    && !tips.is_empty()
                    && tips.iter().all(|t| identifier(t, 64))
                    && tips.windows(2).all(|w| w[0] < w[1])
            })
    }
    pub fn check(&self, entries: &[directory::Entry], exact: bool) -> Result<(), &'static str> {
        let scopes: std::collections::HashSet<_> = entries
            .iter()
            .filter_map(|e| Some(&e.book.as_ref()?.library))
            .collect();
        if exact && self.0.len() != scopes.len()
            || self.0.iter().any(|(id, _)| !scopes.contains(id))
        {
            return Err(INVALID);
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen(getter_with_clone))]
pub struct RecoveryKey {
    version: u8,
    relay: String,
    pub library: String,
    pub key: String,
    #[serde(default, deserialize_with = "present_document")]
    pub document: String,
    // Require the field even when the first tablet has yet to sync.
    #[serde(deserialize_with = "Option::deserialize")]
    pub revision: Option<String>,
    #[serde(default, deserialize_with = "present_pins")]
    pins: Option<Pins>,
}

// Sorted pairs avoid duplicate JSON object keys and keep lookups logarithmic.
pub fn present_pins<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Pins>, D::Error> {
    Pins::deserialize(d).map(Some)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
impl RecoveryKey {
    pub fn pinned(&self) -> bool {
        self.pins.is_some()
    }

    /// A present pin always has at least one tip. Copy only the requested
    /// notebook's tips into the browser, using the already validated key.
    #[cfg(target_arch = "wasm32")]
    pub fn tips(&self, scope: &str) -> Vec<String> {
        self.pinned_tips(scope).unwrap_or_default().to_vec()
    }

    #[cfg(target_arch = "wasm32")]
    pub fn read_directory(&self, bytes: &[u8], at: &str) -> Result<Vec<u8>, &'static str> {
        directory::listing(&self.checked_directory(bytes, at)?)
    }
}

impl RecoveryKey {
    pub fn pinned_tips(&self, scope: &str) -> Option<&[String]> {
        self.pins.as_ref()?.tips(scope)
    }

    // A verified recovery file covers the entire directory it names. A
    // tablet profile can name a newer directory than its last verification.
    pub fn checked_directory(
        &self,
        bytes: &[u8],
        at: &str,
    ) -> Result<Vec<directory::Entry>, &'static str> {
        let entries = directory::decode(bytes, &self.library)?;
        if let Some(pins) = &self.pins {
            pins.check(
                &entries,
                self.version == 3 && self.revision.as_deref() == Some(at),
            )?;
        }
        Ok(entries)
    }
}

fn present_document<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let id = String::deserialize(d)?;
    if !catalogue::uuid(&id) {
        return Err(serde::de::Error::custom(INVALID));
    }
    Ok(id)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub fn parse_recovery_key(file: &[u8], relay: &str) -> Result<RecoveryKey, &'static str> {
    if file.len() > RECOVERY_LIMIT || file.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{')
    {
        return Err(INVALID);
    }
    let key: RecoveryKey = serde_json::from_slice(file).map_err(|_| INVALID)?;
    let pin = key.revision.as_deref();
    let valid = match (key.version, &key.pins) {
        (1, None) => file.len() <= 4096 && !key.document.is_empty(),
        (2, None) => file.len() <= 4096 && key.document.is_empty() && pin.is_some(),
        (3 | 4, Some(pins)) => {
            key.document.is_empty()
                && pin.is_some()
                && (key.version == 3 || !pins.0.is_empty())
                && pins.valid(&key.library)
        }
        _ => false,
    };
    if !valid
        || relay.strip_suffix('/').unwrap_or(relay) != key.relay
        || Vault::from_hex(&key.library, &key.key).is_err()
        || pin.is_some_and(|id| !identifier(id, 64))
    {
        return Err(INVALID);
    }
    Ok(key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_v1_from_libsodium() {
        let vault = Vault::new(&[0; 16], &(0..32).collect::<Vec<_>>()).unwrap();
        let object = hex::decode("01000102030405060708090a0b0c0d0e0f1011121314151617e9a7690bb0a6e8dd47f4f93c781da897b32cb1b58400997861").unwrap();
        let id = "629668174bd0b6cca15c4d8a12678689352e0027212de162d81907c4b6327f11";
        assert_eq!(
            vault.open(Kind::Revision, id, &object).unwrap(),
            b"weft test"
        );
    }

    #[test]
    fn binds_the_object_to_its_library_purpose_and_key() {
        assert!(Vault::new(&[], &[0; 32]).is_err());
        assert!(Vault::new(&[0; 16], &[0; 31]).is_err());
        let key = Vault::generate_key().unwrap();
        let vault = Vault::new(&[1; 16], &key).unwrap();
        for bytes in [b"".as_slice(), b"ink"] {
            let object = vault.seal(Kind::Data, bytes).unwrap();
            let id = Vault::id(&object);
            assert_eq!(vault.open(Kind::Data, &id, &object).unwrap(), bytes);
            assert_ne!(object, vault.seal(Kind::Data, bytes).unwrap());
            assert!(vault.open(Kind::Revision, &id, &object).is_err());
            assert!(vault.open(Kind::Data, "", &object).is_err());
            for other in [Vault::new(&[0; 16], &key), Vault::new(&[1; 16], &[0; 32])] {
                assert!(other.unwrap().open(Kind::Data, &id, &object).is_err());
            }
            for i in [0, 1, 1 + NONCE, object.len() - 1] {
                let mut changed = object.clone();
                changed[i] ^= 1;
                assert!(vault
                    .open(Kind::Data, &Vault::id(&changed), &changed)
                    .is_err());
            }
            for short in [&[][..], &object[..object.len() - 1]] {
                assert!(vault.open(Kind::Data, &Vault::id(short), short).is_err());
            }
        }
    }
}

pub mod access;
pub mod catalogue;
pub mod codec;
pub mod directory;
mod drawing_rows;
pub mod ink;
#[cfg(unix)]
pub mod journal;
pub mod legacy;
pub mod log;
pub mod order;
mod overlay;
#[cfg(all(unix, feature = "relay"))]
pub mod relay;
#[cfg(all(unix, feature = "relay"))]
pub use journal::SiblingCapture;
#[cfg(unix)]
pub use journal::{source_files, Delivery, Journal, Provenance, MAX_SOURCE_BYTES};

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn merge_scene(
    base: &[u8],
    incoming: &[u8],
    live: &[u8],
    observed: bool,
    verified: Vec<String>,
) -> Option<Vec<u8>> {
    ink::merge_scene(base, incoming, live, observed, &verified)
}
