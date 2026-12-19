//! A combined document is immutable throughout import. Publish its original
//! bytes and all converted pages as a unit in a private, fresh directory.

use super::split_lines;
use rustix::fs::{open, Mode, OFlags};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
};

fn open_regular(path: &Path) -> io::Result<File> {
    let file = File::from(open(
        path,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK,
        Mode::empty(),
    )?);
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("Expected a regular .lines import file"));
    }
    Ok(file)
}

fn verify(path: &Path, expected: &[u8]) -> io::Result<()> {
    let mut file = open_regular(path)?;
    let mut buf = [0; 16384];
    for chunk in expected.chunks(buf.len()) {
        file.read_exact(&mut buf[..chunk.len()])?;
        if &buf[..chunk.len()] != chunk {
            return Err(io::Error::other("The .lines import changed"));
        }
    }
    if file.read(&mut buf[..1])? != 0 {
        return Err(io::Error::other("The .lines import changed"));
    }
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
fn publish(staged: &Path, target: &Path) -> io::Result<()> {
    use rustix::fs::{renameat_with, RenameFlags, CWD};
    Ok(renameat_with(
        CWD,
        staged,
        CWD,
        target,
        RenameFlags::NOREPLACE,
    )?)
}

#[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
fn publish(_: &Path, _: &Path) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}

/// Convert a combined .lines file to a *new* directory containing
/// source.lines, manifest.json and numbered v5 pages starting at 0.rm.
/// A retry before publication rebuilds from the unchanged input. After the
/// atomic rename it verifies the complete directory without rewriting it.
/// This operation never writes to the editor's live page directory.
pub fn import_lines(source: &Path, target: &Path) -> io::Result<usize> {
    let parent = target.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let parent = if parent.as_os_str().is_empty() {
        Path::new(".")
    } else {
        parent
    };
    let mut original = Vec::new();
    open_regular(source)?.read_to_end(&mut original)?;
    let pages = split_lines(&original).map_err(io::Error::other)?;
    let mut entries = vec![("source.lines".to_owned(), original.as_slice())];
    for (i, page) in pages.iter().enumerate() {
        entries.push((format!("{i}.rm"), page));
    }
    let hashes = entries
        .iter()
        .map(|(name, bytes)| (name, hex::encode(Sha256::digest(bytes))))
        .collect::<std::collections::BTreeMap<_, _>>();
    let manifest = serde_json::to_vec(&serde_json::json!({ "version": 1, "sha256": hashes }))?;
    entries.push(("manifest.json".to_owned(), &manifest));

    let stage = match target.symlink_metadata() {
        Ok(meta) if meta.is_dir() => None,
        Ok(_) => return Err(io::ErrorKind::AlreadyExists.into()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            let stage = tempfile::Builder::new()
                .prefix(".pending-lines-")
                .permissions(fs::Permissions::from_mode(0o700))
                .tempdir_in(parent)?;
            for (name, data) in &entries {
                let mut file = File::options()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(stage.path().join(name))?;
                file.write_all(data)?;
                file.sync_all()?;
            }
            File::open(stage.path())?.sync_all()?;
            Some(stage)
        }
        Err(err) => return Err(err),
    };
    let path = stage.as_ref().map_or(target, |s| s.path());
    if fs::read_dir(path)?.count() != entries.len() {
        return Err(io::Error::other(
            "Unexpected .lines import directory contents",
        ));
    }
    for (name, data) in &entries {
        verify(&path.join(name), data)?;
    }
    verify(source, &original)?;
    if let Some(stage) = stage {
        publish(stage.path(), target)?;
        let _ = stage.keep();
    }
    File::open(parent)?.sync_all()?;
    Ok(pages.len())
}
