use std::{
    collections::HashSet,
    ffi::OsStr,
    fs, io,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

use crate::{
    native_capture::{rename_new, uuid, MAX_PAGE_BYTES},
    store::{self, Store},
};

use super::super::{
    asset_install::AssetHead, certify_manifest_asset, linked_live_asset, read_live_asset, recovery,
};
use recovery::AssetDigest;

const PENDING: &str = "page-install";
const STAGING: &str = ".page-install-stage";
const RETIRED: &str = ".page-install-retired";

#[derive(Serialize, Deserialize)]
pub(in crate::cloud) struct Asset {
    #[serde(flatten)]
    pub target: AssetDigest,
    pub predecessor: Option<String>,
}

impl Asset {
    pub(in crate::cloud) fn current(path: &Path) -> io::Result<Option<String>> {
        match path.symlink_metadata() {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
            Ok(_) => linked_live_asset(path)
                .and_then(|(target, _)| read_live_asset(&target))
                .map(|bytes| Some(store::sha256_hex(&bytes)))
                .ok_or_else(|| io::Error::other("could not read stock image")),
        }
    }
}

#[derive(Serialize, Deserialize)]
pub(in crate::cloud) struct Page {
    pub scope: String,
    pub doc: String,
    pub page: String,
    pub predecessor: String,
    pub revision: String,
    pub sha256: String,
    pub assets: Vec<Asset>,
    pub asset_head: Option<AssetHead>,
}

impl Page {
    fn valid(&self) -> bool {
        let mut names = HashSet::with_capacity(self.assets.len());
        uuid(&self.doc)
            && uuid(&self.page)
            && (self.predecessor.is_empty() || recovery::is_digest(&self.predecessor))
            && (super::super::valid_ops_revision(&self.revision) || self.revision == self.sha256)
            && recovery::is_digest(&self.sha256)
            && self.asset_head.as_ref().is_none_or(AssetHead::valid)
            && self.assets.iter().all(|asset| {
                let target = &asset.target;
                store::valid_asset_filename(&target.name)
                    && recovery::is_digest(&target.sha256)
                    && asset.predecessor.as_deref().is_none_or(recovery::is_digest)
                    && names.insert(&target.name)
            })
    }

    pub(in crate::cloud) fn pending(root: &Path) -> bool {
        // An unreadable marker is also a reason to keep stock parked.
        [PENDING, RETIRED].into_iter().any(|name| {
            !matches!(root.join(name).symlink_metadata(), Err(error) if error.kind() == io::ErrorKind::NotFound)
        })
    }

    pub(in crate::cloud) fn stage(root: &Path) -> io::Result<PathBuf> {
        super::prepare_archive_directory(root)?;
        if Self::pending(root) {
            return Err(io::Error::other("a stock page install is pending"));
        }
        let staging = root.join(STAGING);
        match fs::remove_dir_all(&staging) {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }
        super::prepare_archive_directory(&staging)?;
        Ok(staging)
    }

    pub(in crate::cloud) fn publish(&self, root: &Path, native: &[u8]) -> io::Result<()> {
        let staging = root.join(STAGING);
        let manifest = serde_json::to_vec(self).map_err(io::Error::other)?;
        if !self.valid()
            || manifest.len() > super::MAX_PENDING
            || native.len() as u64 > MAX_PAGE_BYTES
            || store::sha256_hex(native) != self.sha256
            || !self
                .assets
                .iter()
                .all(|asset| recovery::has_asset(&staging, &asset.target.sha256))
        {
            return Err(io::Error::other("stock install bundle is incomplete"));
        }
        store::atomic_write_durable(&staging.join("native.rm"), native)?;
        store::atomic_write_durable(&staging.join("manifest.json"), &manifest)?;
        rename_new(
            &fs::File::open(root)?,
            OsStr::new(STAGING),
            OsStr::new(PENDING),
        )?;
        store::sync_directory(root)
    }

    pub(in crate::cloud) fn load(root: &Path, scope: &str) -> io::Result<Option<Self>> {
        let dir = root.join(PENDING);
        if matches!(dir.symlink_metadata(), Err(error) if error.kind() == io::ErrorKind::NotFound) {
            Self::cleanup_retired(root)?;
            return Ok(None);
        }
        let bytes = super::read_exact_local(&dir, "manifest.json", super::MAX_PENDING as u64)?;
        let page: Self = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
        if page.scope != scope || !page.valid() {
            return Err(io::Error::other(
                "stock install does not match this library",
            ));
        }
        // A rename whose directory sync failed may still be visible in this
        // process. Certify it before touching any installed files.
        store::sync_directory(root)?;
        Ok(Some(page))
    }

    pub(in crate::cloud) async fn apply(&self, root: &Path, store: &Store) -> io::Result<()> {
        let dir = root.join(PENDING);
        let native = super::read_exact_local(&dir, "native.rm", MAX_PAGE_BYTES)?;
        if store::sha256_hex(&native) != self.sha256
            || !self
                .assets
                .iter()
                .all(|asset| recovery::has_asset(&dir, &asset.target.sha256))
        {
            return Err(io::Error::other("stock install bundle changed"));
        }
        let doc = &self.doc;
        let page = &self.page;
        match store.xochitl_dir.join(doc).symlink_metadata() {
            Ok(meta) if meta.is_dir() => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            _ => return Err(io::Error::other("invalid stock document directory")),
        }
        let path = store.page_path(doc, page);
        let current = match path.symlink_metadata() {
            Ok(meta) if meta.is_file() => {
                store
                    .read_page(doc, page)
                    .ok_or_else(|| io::Error::other("could not read stock page"))?
                    .1
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => String::new(),
            _ => return Err(io::Error::other("invalid stock page")),
        };
        if current != self.predecessor && current != self.sha256 {
            return Err(io::Error::other("stock page changed during install"));
        }
        let asset_dir = store.xochitl_dir.join(doc).join(page);
        for asset in &self.assets {
            let target = asset_dir.join(&asset.target.name);
            let current = Asset::current(&target)?;
            if current != asset.predecessor && current.as_deref() != Some(&asset.target.sha256) {
                return Err(io::Error::other("stock image changed during install"));
            }
        }
        for asset in &self.assets {
            let predecessor = asset.predecessor.as_ref();
            let asset = &asset.target;
            let target = asset_dir.join(&asset.name);
            if certify_manifest_asset(store, doc, page, &target, &asset.sha256) {
                continue;
            }
            let name = format!("{}.asset", asset.sha256);
            let bytes =
                super::read_exact_local(&dir, &name, crate::native_capture::MAX_ASSET_BYTES)?;
            if store::sha256_hex(&bytes) != asset.sha256 {
                return Err(io::Error::other("stock install image changed"));
            }
            // The worker is parked and the original bundle was saved before
            // publication. A same-name image now belongs to this generation.
            store.write_asset_if(doc, page, &asset.name, &bytes, true, || {
                Asset::current(&target).is_ok_and(|digest| {
                    digest.as_ref() == predecessor || digest.as_deref() == Some(&asset.sha256)
                })
            })?;
            if !certify_manifest_asset(store, doc, page, &target, &asset.sha256) {
                return Err(io::Error::other("stock image was not installed"));
            }
        }
        let result = if current == self.sha256 {
            store.certify_pulled_page(doc, page, &current).await
        } else {
            store
                .write_pulled_page(doc, page, &current, &native, || Ok(()))
                .await
        };
        result
            .map_err(|error| io::Error::other(format!("stock page install failed: {error:?}")))?;
        Ok(())
    }

    pub(in crate::cloud) fn retire(root: &Path) -> io::Result<()> {
        // A visible but uncertified retirement still holds the worker.
        rename_new(
            &fs::File::open(root)?,
            OsStr::new(PENDING),
            OsStr::new(RETIRED),
        )?;
        Self::cleanup_retired(root)
    }

    fn cleanup_retired(root: &Path) -> io::Result<()> {
        store::sync_directory(root)?;
        match fs::remove_dir_all(root.join(RETIRED)) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }
}
