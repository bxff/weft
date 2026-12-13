use std::{ffi::OsStr, fs::File, io, path::Path};

use super::{sha256_hex, sync_directory, Store};
use crate::native_capture::regular_file;
use serde::{Deserialize, Serialize};

const MAX_CATALOGUE: u64 = 32 << 20;
const STAGED_PREFIX: &str = ".weft-catalogue-";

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

fn read_leaf(root: &Path, leaf: &str) -> io::Result<(File, Vec<u8>)> {
    let dir = File::open(root)?;
    let file = regular_file(&dir, OsStr::new(leaf), MAX_CATALOGUE)?;
    let bytes = super::read_stable(&file, MAX_CATALOGUE, None)?;
    Ok((file, bytes))
}

impl Store {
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
}

#[test]
fn an_old_receipt_requires_a_durable_catalogue_swap() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path().to_owned());
    let receipt = PageProjection {
        before: vec![],
        after: vec![],
        staged: ".weft-catalogue-a".into(),
        before_sha256: sha256_hex(b"original"),
        after_sha256: sha256_hex(b"proposed"),
    };
    let staged = dir.path().join(&receipt.staged);
    std::fs::write(&staged, b"proposed").unwrap();
    assert_eq!(store.notebook_projection_installed(&receipt), Some(false));
    std::fs::write(&staged, b"original").unwrap();
    super::fail_directory_sync_once(dir.path());
    assert_eq!(store.notebook_projection_installed(&receipt), None);
    assert_eq!(store.notebook_projection_installed(&receipt), Some(true));
    store.remove_notebook_projection(&receipt);
    assert!(!staged.exists());
}
