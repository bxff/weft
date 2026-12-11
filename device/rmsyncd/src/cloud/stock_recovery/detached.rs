use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsStr,
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

use crate::{
    native_capture::{
        hash_payload, regular_file, rename_new, uuid, MAX_ASSET_BYTES, MAX_PAGE_BYTES,
    },
    store::{atomic_write_durable, sha256_hex, sync_directory, valid_asset_filename, Store},
};

use super::{linked_live_asset, prepare_archive_directory};

/// Find physical pages and preserve stock's alternate catalogue files before
/// the live catalogue is read. Stock can replace those files on its next pass.
pub(in crate::cloud) fn capture_inventory(
    store: &Store,
    recovery: &Path,
) -> io::Result<BTreeSet<(String, String)>> {
    let mut pages = BTreeSet::new();
    let mut conflicts = BTreeSet::new();
    for entry in fs::read_dir(&store.xochitl_dir)? {
        let entry = entry?;
        let doc = entry.file_name();
        let Some(name) = doc.to_str() else { continue };
        if let Some(doc) = name
            .strip_suffix(".metadata.remote")
            .or_else(|| name.strip_suffix(".content.remote"))
            .filter(|key| uuid(key))
        {
            conflicts.insert(doc.to_owned());
        }
        if !uuid(name) {
            continue;
        }
        let doc = name;
        if !entry.file_type()?.is_dir() {
            return Err(io::Error::other("invalid stock document directory"));
        }
        for child in fs::read_dir(entry.path())? {
            let child = child?;
            let name = child.file_name();
            let Some(name) = name.to_str() else { continue };
            if let Some(page) = name
                .strip_suffix(".rm")
                .or_else(|| name.strip_suffix(".rm.remote"))
                .filter(|key| uuid(key))
            {
                if !child.file_type()?.is_file() {
                    return Err(io::Error::other("invalid stock page file"));
                }
                pages.insert((doc.to_owned(), page.to_owned()));
            } else if uuid(name) {
                if !child.file_type()?.is_dir() {
                    return Err(io::Error::other("invalid stock page asset directory"));
                }
                pages.insert((doc.to_owned(), name.to_owned()));
            }
        }
    }
    let directory = File::open(&store.xochitl_dir)?;
    for doc in conflicts {
        let mut files = Vec::new();
        let mut has_remote = false;
        for extension in ["metadata.remote", "content.remote", "metadata", "content"] {
            let name = format!("{doc}.{extension}");
            match regular_file(&directory, OsStr::new(&name), MAX_PAGE_BYTES) {
                Ok(file) => {
                    has_remote |= extension.ends_with(".remote");
                    files.push((name, file, MAX_PAGE_BYTES));
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        if !has_remote {
            return Err(io::Error::other(
                "stock catalogue conflict changed during capture",
            ));
        }
        archive_files(recovery, &doc, None, files)?;
    }
    Ok(pages)
}

/// Keep the complete local view when a page has no relay catalogue entry or
/// its sidecars cannot be represented by the normal recovery endpoint.
#[cfg(test)]
pub(in crate::cloud) fn archive(
    store: &Store,
    root: &Path,
    doc: &str,
    page: &str,
    native: bool,
    remote: bool,
    assets: &[&str],
) -> io::Result<PathBuf> {
    archive_with_freshness(store, root, doc, page, native, remote, assets)
        .map(|(archive, _)| archive)
}

pub(in crate::cloud) fn archive_with_freshness(
    store: &Store,
    root: &Path,
    doc: &str,
    page: &str,
    native: bool,
    remote: bool,
    assets: &[&str],
) -> io::Result<(PathBuf, bool)> {
    let invalid = || io::Error::other("invalid stock recovery source");
    if !uuid(doc) || !uuid(page) || assets.iter().any(|name| !valid_asset_filename(name)) {
        return Err(invalid());
    }
    let document = store.xochitl_dir.join(doc);
    if document.canonicalize()? != store.xochitl_dir.canonicalize()?.join(doc) {
        return Err(invalid());
    }
    let directory = File::open(&document)?;
    let native_name = format!("{page}.rm");
    let mut files = Vec::new();
    if native {
        let file = regular_file(&directory, OsStr::new(&native_name), MAX_PAGE_BYTES)?;
        files.push((native_name, file, MAX_PAGE_BYTES));
    }
    if remote {
        let name = format!("{page}.rm.remote");
        let file = regular_file(&directory, OsStr::new(&name), MAX_PAGE_BYTES)?;
        files.push((name, file, MAX_PAGE_BYTES));
    }
    let asset_dir = document.join(page);
    if !assets.is_empty() && asset_dir.canonicalize()? != document.canonicalize()?.join(page) {
        return Err(invalid());
    }
    for name in assets {
        let (target, _) = linked_live_asset(&asset_dir.join(name)).ok_or_else(invalid)?;
        let parent = File::open(target.parent().ok_or_else(invalid)?)?;
        let file = regular_file(
            &parent,
            target.file_name().ok_or_else(invalid)?,
            MAX_ASSET_BYTES,
        )?;
        files.push(((*name).to_owned(), file, MAX_ASSET_BYTES));
    }
    archive_files(root, doc, Some(page), files)
}

fn archive_files(
    root: &Path,
    doc: &str,
    page: Option<&str>,
    files: Vec<(String, File, u64)>,
) -> io::Result<(PathBuf, bool)> {
    let invalid = || io::Error::other("invalid stock recovery source");
    let digests = files
        .iter()
        .map(|(name, file, limit)| {
            hash_payload(file, *limit, true, None).map(|digest| (name.clone(), digest))
        })
        .collect::<io::Result<BTreeMap<_, _>>>()?;
    if digests.is_empty() || digests.len() != files.len() {
        return Err(invalid());
    }
    let manifest = match page {
        Some(page) => {
            serde_json::json!({"version": 1, "doc": doc, "page": page, "sha256": digests})
        }
        None => serde_json::json!({"version": 1, "doc": doc, "sha256": digests}),
    };
    let manifest = serde_json::to_vec(&manifest)?;
    prepare_archive_directory(root)?;
    // The relay retry scans direct JSON children only. These raw files stay local.
    let root = root.join("detached");
    prepare_archive_directory(&root)?;
    let name = sha256_hex(&manifest);
    let destination = root.join(&name);
    let fresh = if let Ok(metadata) = destination.symlink_metadata() {
        if !metadata.is_dir() {
            return Err(invalid());
        }
        let archived = File::open(&destination)?;
        let mut saved = Vec::new();
        regular_file(&archived, OsStr::new("source.json"), manifest.len() as u64)?
            .read_to_end(&mut saved)?;
        if saved != manifest {
            return Err(invalid());
        }
        for (file, _, limit) in &files {
            let copy = regular_file(&archived, OsStr::new(file), *limit)?;
            if hash_payload(&copy, *limit, true, None)? != digests[file] {
                return Err(invalid());
            }
        }
        false
    } else {
        let bytes = files
            .iter()
            .try_fold(manifest.len() as u64, |size, (_, source, _)| {
                source
                    .metadata()
                    .map(|metadata| size.saturating_add(metadata.len()))
            })?;
        crate::recovery::Budget::open(&root)?.write(&root, bytes, || {
            let draft = tempfile::Builder::new()
                .prefix(".capture-")
                .tempdir_in(&root)?;
            for (file, mut source, limit) in files {
                source.seek(SeekFrom::Start(0))?;
                let mut copy = File::create(draft.path().join(&file))?;
                if hash_payload(&source, limit, true, Some(&mut copy))? != digests[&file] {
                    return Err(io::Error::other("stock data changed during capture"));
                }
                copy.sync_all()?;
            }
            atomic_write_durable(&draft.path().join("source.json"), &manifest)?;
            rename_new(
                &File::open(&root)?,
                draft.path().file_name().ok_or_else(invalid)?,
                OsStr::new(&name),
            )
        })?;
        true
    };
    sync_directory(&root)?;
    Ok((destination, fresh))
}
