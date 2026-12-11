//! Keep the editor's submitted generation stable while the user keeps writing.
use super::{prepare_archive_directory, read_exact_local};
use crate::{
    cloud::{
        freeze_page_archive, settle_stock_capture, stock_page_stamp, AppState, CloudState,
        NativeBasis,
    },
    native_capture::{uuid, MAX_PAGE_BYTES},
    recovery::is_digest,
    store::{atomic_write_durable, sha256_hex, sync_directory},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize)]
pub(in crate::cloud) struct Submission {
    pub basis: Option<NativeBasis>,
    #[serde(default)]
    pub first_observed: bool,
    pub sha: String,
    pub assets: BTreeMap<String, String>,
    pub predecessors: BTreeMap<String, String>,
    archive: String,
}

fn marker(root: &Path, doc: &str, page: &str) -> io::Result<PathBuf> {
    if !uuid(doc) || !uuid(page) {
        return Err(io::Error::other("invalid editor page identity"));
    }
    Ok(root.join(format!("{doc}.{page}.pending")))
}

impl Submission {
    pub fn load(root: &Path, doc: &str, page: &str) -> io::Result<Option<Self>> {
        let path = marker(root, doc, page)?;
        let name = path.file_name().unwrap().to_str().unwrap();
        let data = match read_exact_local(root, name, 32 * 1024) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        let pending: Self = serde_json::from_slice(&data)?;
        if !is_digest(&pending.archive) || !is_digest(&pending.sha) {
            return Err(io::Error::other("invalid pending editor capture"));
        }
        Ok(Some(pending))
    }

    pub fn stage(
        state: &AppState,
        root: &Path,
        doc: &str,
        page: &str,
        basis: Option<NativeBasis>,
        first_observed: bool,
        sha: String,
        assets: BTreeMap<String, String>,
        predecessors: BTreeMap<String, String>,
    ) -> io::Result<Self> {
        let path = marker(root, doc, page)?;
        prepare_archive_directory(root)?;
        let stamp = stock_page_stamp(&state.store, doc, page, false)
            .ok_or_else(|| io::Error::other("editor page is changing"))?;
        let dir = freeze_page_archive(state, root, doc, page, &stamp)
            .ok_or_else(|| io::Error::other("could not freeze editor page"))?;
        let archive = dir
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| is_digest(name))
            .ok_or_else(|| io::Error::other("invalid editor archive"))?
            .to_owned();
        let pending = Self {
            basis,
            first_observed,
            sha,
            assets,
            predecessors,
            archive,
        };
        // Verify the page and all file digests describe the same generation.
        let manifest = read_exact_local(&dir, "source.json", 1024 * 1024)?;
        let value: serde_json::Value = serde_json::from_slice(&manifest)?;
        let mut digests: BTreeMap<String, String> =
            serde_json::from_value(value["sha256"].clone())?;
        digests.remove(&format!("{page}.rm.remote"));
        if sha256_hex(&manifest) != pending.archive
            || digests.remove(&format!("{page}.rm")).as_ref() != Some(&pending.sha)
            || digests != pending.assets
        {
            return Err(io::Error::other("editor source changed while freezing"));
        }
        atomic_write_durable(&path, &serde_json::to_vec(&pending)?)?;
        Ok(pending)
    }

    pub fn observe(
        &mut self,
        root: &Path,
        doc: &str,
        page: &str,
        head: NativeBasis,
    ) -> io::Result<()> {
        self.basis = Some(head);
        self.first_observed = true;
        atomic_write_durable(&marker(root, doc, page)?, &serde_json::to_vec(self)?)
    }

    pub fn directory(&self, root: &Path) -> PathBuf {
        root.join("detached").join(&self.archive)
    }

    pub fn bytes(&self, root: &Path, page: &str) -> io::Result<Vec<u8>> {
        let bytes = read_exact_local(&self.directory(root), &format!("{page}.rm"), MAX_PAGE_BYTES)?;
        if sha256_hex(&bytes) != self.sha {
            return Err(io::Error::other("pending editor source changed"));
        }
        Ok(bytes)
    }

    /// A PNG can change in place while the .rm SHA stays the same. Publish
    /// its new outbox marker before removing the acknowledged working copy.
    pub fn acknowledge(
        &self,
        state: &AppState,
        cloud: &mut CloudState,
        root: &Path,
        doc: &str,
        page: &str,
        images_confirmed: bool,
    ) -> io::Result<bool> {
        let key = format!("{doc}/{page}");
        let Some((_, sha)) = state.store.read_page(doc, page) else {
            if !settle_stock_capture(cloud, &key) {
                return Err(io::Error::other("could not settle stock capture"));
            }
            self.finish(root, doc, page, images_confirmed)?;
            return Ok(false);
        };
        let assets = super::sibling::live_asset_digests(&state.store, cloud, doc, page)
            .ok_or_else(|| io::Error::other("editor images are changing"))?;
        if sha == self.sha && assets == self.assets {
            self.finish(root, doc, page, images_confirmed)?;
            return Ok(true);
        }
        // On restart either the old marker replays its receipt or the new
        // one begins a fresh observation. Never pair it with the old journal.
        if !settle_stock_capture(cloud, &key) {
            return Err(io::Error::other("could not settle stock capture"));
        }
        let predecessors = super::sibling::previous_assets(cloud, &key, &assets);
        Self::stage(
            state,
            root,
            doc,
            page,
            self.basis.clone(),
            self.first_observed,
            sha,
            assets,
            predecessors,
        )?;
        self.remove_confirmed_archive(root, images_confirmed);
        Ok(false)
    }

    pub fn release_marker(&self, root: &Path, doc: &str, page: &str) -> io::Result<()> {
        fs::remove_file(marker(root, doc, page)?)?;
        sync_directory(root)
    }

    pub fn finish(
        &self,
        root: &Path,
        doc: &str,
        page: &str,
        images_confirmed: bool,
    ) -> io::Result<()> {
        self.release_marker(root, doc, page)?;
        self.remove_confirmed_archive(root, images_confirmed);
        Ok(())
    }

    fn remove_confirmed_archive(&self, root: &Path, images_confirmed: bool) {
        // A legacy .rm ACK may precede (or lack) separate image uploads.
        if images_confirmed || self.assets.is_empty() {
            let _ = fs::remove_dir_all(self.directory(root));
        }
    }
}
