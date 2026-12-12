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

const VERSION: u8 = 1;
const NONCE: usize = 24;
const TAG: usize = 16;
const INVALID: &str = "Invalid encrypted object";

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
#[derive(Clone, Copy)]
pub enum Kind {
    Revision = 1,
    Data = 2,
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub struct Vault {
    scope: [u8; 16],
    cipher: XChaCha20Poly1305,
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
        Ok(Self {
            scope: scope.try_into().map_err(|_| "Invalid library ID")?,
            cipher: XChaCha20Poly1305::new_from_slice(key).map_err(|_| "Invalid content key")?,
        })
    }

    pub fn from_hex(library: &str, key: &str) -> Result<Vault, &'static str> {
        if !identifier(library, 32) || !identifier(key, 64) {
            return Err(INVALID);
        }
        let decode = |s| hex::decode(s).map_err(|_| INVALID);
        Self::new(&decode(library)?, &decode(key)?)
    }

    pub fn generate_key() -> Result<Vec<u8>, &'static str> {
        Ok(random::<32>()?.to_vec())
    }

    pub fn id(object: &[u8]) -> String {
        hex::encode(Sha256::digest(object))
    }

    // Wire format: version || nonce || ciphertext || tag. Bind the library
    // and purpose without revealing the object type in its header.
    pub fn seal(&self, kind: Kind, bytes: &[u8]) -> Result<Vec<u8>, &'static str> {
        self.encrypt(kind, bytes, "")
    }

    pub fn open(&self, kind: Kind, id: &str, object: &[u8]) -> Result<Vec<u8>, &'static str> {
        if Self::id(object) != id {
            return Err(INVALID);
        }
        self.decrypt(kind, object, "")
    }
}

impl Vault {
    fn encrypt(&self, kind: Kind, bytes: &[u8], binding: &str) -> Result<Vec<u8>, &'static str> {
        let nonce = random::<NONCE>()?;
        let mut object = Vec::with_capacity(1 + NONCE + bytes.len() + TAG);
        object.push(VERSION);
        object.extend_from_slice(&nonce);
        object.extend_from_slice(bytes);
        let tag = self
            .cipher
            .encrypt_in_place_detached(
                (&nonce).into(),
                &self.context(kind, binding),
                &mut object[1 + NONCE..],
            )
            .map_err(|_| "Encryption failed")?;
        object.extend_from_slice(&tag);
        Ok(object)
    }

    fn decrypt(&self, kind: Kind, object: &[u8], binding: &str) -> Result<Vec<u8>, &'static str> {
        if object.len() < 1 + NONCE + TAG || object[0] != VERSION {
            return Err(INVALID);
        }
        let (nonce, msg) = object[1..].split_at(NONCE);
        self.cipher
            .decrypt(
                nonce.into(),
                Payload {
                    msg,
                    aad: &self.context(kind, binding),
                },
            )
            .map_err(|_| INVALID)
    }

    fn context(&self, kind: Kind, binding: &str) -> Vec<u8> {
        [
            b"weft".as_slice(),
            &[VERSION, kind as u8],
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
    if file.len() > 4096 || file.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return Err(INVALID);
    }
    let key: RecoveryKey = serde_json::from_slice(file).map_err(|_| INVALID)?;
    let pin = key.revision.as_deref();
    let valid = match key.version {
        1 => !key.document.is_empty(),
        2 => key.document.is_empty() && pin.is_some(),
        _ => false,
    };
    if !valid
        || relay.strip_suffix('/').unwrap_or(relay) != key.relay
        || !identifier(&key.library, 32)
        || !identifier(&key.key, 64)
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

pub mod catalogue;
pub mod directory;
mod history;
pub mod ink;
#[cfg(all(unix, feature = "relay"))]
pub mod relay;
#[cfg(unix)]
pub use history::disk::{Delivery, Journal};
#[cfg(unix)]
pub use history::source::source_files;
pub use history::source::MAX_SOURCE_BYTES;
pub use history::{Action, Changes, History, Reader};
