use super::*;
use crate::native_capture::{check_directory_path, rename_new_between};
use std::ffi::OsStr;
use std::fs::{self, File, Metadata, OpenOptions};
use std::os::unix::fs::MetadataExt;

#[derive(Deserialize, Serialize)]
pub(crate) struct StagedCreation {
    metadata: FileStamp,
    book: Option<Book>,
    content: Option<FileStamp>,
    source: Option<FileStamp>,
}

#[derive(Deserialize, Serialize)]
struct Book {
    root: FileStamp,
    members: String,
}

impl StagedCreation {
    pub(crate) fn record(stage: &Path, document: bool, pdf: bool) -> io::Result<Self> {
        let metadata = file_stamp(&stage.join("metadata"))?;
        let (book, content) = if document {
            let path = stage.join("book");
            let root = stamp(&fs::symlink_metadata(&path)?, true)?;
            (
                Some(Book {
                    root,
                    members: book_members(&path)?,
                }),
                Some(file_stamp(&stage.join("content"))?),
            )
        } else {
            (None, None)
        };
        let source = pdf.then(|| file_stamp(&stage.join("source"))).transpose()?;
        Ok(Self {
            metadata,
            book,
            content,
            source,
        })
    }

    fn parts(&self, doc: &str) -> [(&str, String, Option<&FileStamp>); 3] {
        [
            (
                "book",
                doc.to_owned(),
                self.book.as_ref().map(|book| &book.root),
            ),
            ("content", format!("{doc}.content"), self.content.as_ref()),
            ("source", format!("{doc}.pdf"), self.source.as_ref()),
        ]
    }

    pub(crate) fn is_folder(&self) -> bool {
        self.content.is_none()
    }

    pub(crate) fn is_published(&self, store: &Store, doc: &str) -> bool {
        store
            .paired_metadata_identity(doc)
            .is_ok_and(|(_, current)| current.installed_from(&self.metadata))
    }

    pub(crate) fn is_fully_published(&self, store: &Store, doc: &str, stage: &Path) -> bool {
        self.is_published(store, doc)
            && self
                .placements(doc, stage, &store.xochitl_dir)
                .is_ok_and(|parts| parts.into_iter().all(|staged| !staged))
    }

    pub(crate) fn is_private(&self, doc: &str, stage: &Path) -> bool {
        file_stamp(&stage.join("metadata")).is_ok_and(|current| current == self.metadata)
            && self.parts(doc).iter().all(|(name, _, part)| {
                part.is_none_or(|expected| {
                    fs::symlink_metadata(stage.join(name))
                        .ok()
                        .and_then(|info| stamp(&info, *name == "book").ok())
                        .is_some_and(|current| current.installed_from(expected))
                })
            })
            && self.book.as_ref().is_none_or(|book| {
                book_members(&stage.join("book")).is_ok_and(|members| members == book.members)
            })
    }

    pub(crate) fn independent_copy(
        &self,
        doc: &str,
        source: &Path,
        destination: &Path,
        live: &Path,
    ) -> io::Result<Self> {
        if !self.is_private(doc, source) {
            return Err(held());
        }
        crate::native_capture::migration::copy_creation_bundle(source, destination, live)?;
        if !self.is_private(doc, source) {
            return Err(held());
        }
        Self::record(destination, self.book.is_some(), self.source.is_some())
    }

    pub(crate) fn publish(
        &self,
        store: &Store,
        doc: &str,
        parent: &str,
        stage: &Path,
        excluded: &HashSet<String>,
        authorize: impl Fn() -> bool,
    ) -> io::Result<()> {
        let locks = qt_lock::NotebookLocks::acquire(doc)?;
        let destination = &store.xochitl_dir;
        let metadata = format!("{doc}.metadata");
        let allowed = || -> io::Result<()> {
            locks.verify()?;
            if !authorize()
                || !store.permitted_parent(doc, parent, excluded)
                || present(&destination.join(&metadata))?
                || has_native_removal_marker(destination, doc)?
            {
                return Err(held());
            }
            Ok(())
        };
        allowed()?;
        if file_stamp(&stage.join("metadata"))? != self.metadata {
            return Err(held());
        }
        for suffix in ["local", "epub", "pagedata"] {
            if present(&destination.join(format!("{doc}.{suffix}")))? {
                return Err(held());
            }
        }
        let staged = self.placements(doc, stage, destination)?;
        let from = open_directory(stage)?;
        let to = open_directory(destination)?;
        for ((source, name, _), inside_stage) in self.parts(doc).iter().zip(staged) {
            if inside_stage {
                check_directory_path(&from, stage)?;
                check_directory_path(&to, destination)?;
                allowed()?;
                rename_new_between(&from, OsStr::new(source), &to, OsStr::new(name))?;
            }
        }
        to.sync_all()?;
        from.sync_all()?;
        if self
            .placements(doc, stage, destination)?
            .into_iter()
            .any(|inside_stage| inside_stage)
        {
            return Err(held());
        }
        if file_stamp(&stage.join("metadata"))? != self.metadata {
            return Err(held());
        }
        check_directory_path(&from, stage)?;
        check_directory_path(&to, destination)?;
        allowed()?;
        rename_new_between(&from, OsStr::new("metadata"), &to, OsStr::new(&metadata))?;
        to.sync_all()?;
        from.sync_all()
    }

    pub(crate) fn withdraw(
        &self,
        store: &Store,
        doc: &str,
        stage: &Path,
        authorize: impl Fn() -> bool,
    ) -> io::Result<()> {
        let locks = qt_lock::NotebookLocks::acquire(doc)?;
        let destination = &store.xochitl_dir;
        let allowed = || -> io::Result<()> {
            locks.verify()?;
            if !authorize() || present(&destination.join(format!("{doc}.metadata")))? {
                return Err(held());
            }
            Ok(())
        };
        allowed()?;
        if file_stamp(&stage.join("metadata"))? != self.metadata {
            return Err(held());
        }
        let staged = self.placements(doc, stage, destination)?;
        let from = open_directory(destination)?;
        let to = open_directory(stage)?;
        for ((source, name, part), inside_stage) in self.parts(doc).iter().zip(staged).rev() {
            if part.is_some() && !inside_stage {
                check_directory_path(&from, destination)?;
                check_directory_path(&to, stage)?;
                allowed()?;
                rename_new_between(&from, OsStr::new(name), &to, OsStr::new(source))?;
            }
        }
        from.sync_all()?;
        to.sync_all()
    }

    // Exactly one location must contain each recorded inode. A foreign file or
    // an edited partial installation is neither adopted nor withdrawn.
    fn placements(&self, doc: &str, stage: &Path, destination: &Path) -> io::Result<[bool; 3]> {
        let mut placements = [false; 3];
        for (index, (name, filed, expected)) in self.parts(doc).iter().enumerate() {
            let staged = stage.join(name);
            let live = destination.join(filed);
            let (at_stage, at_live) = (present(&staged)?, present(&live)?);
            let Some(expected) = expected else {
                if at_stage || at_live {
                    return Err(held());
                }
                continue;
            };
            if at_stage == at_live {
                return Err(held());
            }
            let path = if at_stage { staged } else { live };
            let current = stamp(&fs::symlink_metadata(&path)?, *name == "book")?;
            if !current.installed_from(expected) {
                return Err(held());
            }
            if *name == "book"
                && self.book.as_ref().ok_or_else(held)?.members != book_members(&path)?
            {
                return Err(held());
            }
            placements[index] = at_stage;
        }
        Ok(placements)
    }
}

impl Store {
    pub(crate) fn paired_parent_chain(
        &self,
        doc: &str,
        parent: &str,
        excluded: &HashSet<String>,
    ) -> Option<Vec<String>> {
        if !crate::stock_intake::uuid(doc) || excluded.contains(doc) {
            return None;
        }
        let mut chain = Vec::new();
        let mut visited = HashSet::new();
        let mut parent = parent.to_owned();
        while !parent.is_empty() {
            if !crate::stock_intake::uuid(&parent)
                || parent == doc
                || excluded.contains(&parent)
                || !visited.insert(parent.clone())
            {
                return None;
            }
            for suffix in ["tombstone", "cloudarchive"] {
                if present(&self.xochitl_dir.join(format!("{parent}.{suffix}"))).ok()? {
                    return None;
                }
            }
            let meta = read_inventory_file(
                &self.xochitl_dir.join(format!("{parent}.metadata")),
                4 << 20,
            )
            .ok()?;
            if meta["type"] != "CollectionType"
                || meta
                    .get("deleted")
                    .is_some_and(|flag| flag.as_bool() != Some(false))
            {
                return None;
            }
            chain.push(parent);
            parent = meta["parent"].as_str()?.to_owned();
        }
        Some(chain)
    }

    pub(crate) fn paired_document_paths_absent(&self, doc: &str) -> io::Result<bool> {
        if !crate::stock_intake::uuid(doc) || present(&self.xochitl_dir.join(doc))? {
            return Ok(false);
        }
        if has_native_removal_marker(&self.xochitl_dir, doc)? {
            return Ok(false);
        }
        for suffix in ["metadata", "content", "local", "pdf", "epub", "pagedata"] {
            if present(&self.xochitl_dir.join(format!("{doc}.{suffix}")))? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub(crate) fn paired_document_is_live(&self, doc: &str, excluded: &HashSet<String>) -> bool {
        if !crate::stock_intake::uuid(doc) {
            return false;
        }
        read_inventory_file(&self.xochitl_dir.join(format!("{doc}.metadata")), 4 << 20).is_ok_and(
            |metadata| {
                matches!(
                    metadata["type"].as_str(),
                    Some("DocumentType" | "CollectionType")
                ) && metadata
                    .get("deleted")
                    .is_none_or(|flag| flag.as_bool() == Some(false))
                    && metadata["parent"]
                        .as_str()
                        .is_some_and(|parent| self.permitted_parent(doc, parent, excluded))
            },
        )
    }
}

fn has_native_removal_marker(root: &Path, doc: &str) -> io::Result<bool> {
    for suffix in ["tombstone", "cloudarchive", "dirty"] {
        if present(&root.join(format!("{doc}.{suffix}")))? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn book_members(path: &Path) -> io::Result<String> {
    let mut members = std::collections::BTreeMap::new();
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let info = fs::symlink_metadata(entry.path())?;
        let name = entry.file_name().into_string().map_err(|_| held())?;
        members.insert(name.clone(), stamp(&info, info.is_dir())?);
        if info.is_dir() {
            for asset in fs::read_dir(entry.path())? {
                let asset = asset?;
                let file = asset.file_name().into_string().map_err(|_| held())?;
                members.insert(format!("{name}/{file}"), file_stamp(&asset.path())?);
                if members.len() > 8192 {
                    return Err(held());
                }
            }
        }
        if members.len() > 8192 {
            return Err(held());
        }
    }
    Ok(sha256_hex(&serde_json::to_vec(&members)?))
}

fn stamp(metadata: &Metadata, directory: bool) -> io::Result<FileStamp> {
    if (directory && metadata.is_dir())
        || (!directory && metadata.is_file() && metadata.nlink() == 1)
    {
        FileStamp::from_metadata(metadata).ok_or_else(held)
    } else {
        Err(held())
    }
}

fn file_stamp(path: &Path) -> io::Result<FileStamp> {
    stamp(&fs::symlink_metadata(path)?, false)
}

fn present(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn open_directory(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(path)
}

fn held() -> io::Error {
    io::Error::new(
        io::ErrorKind::WouldBlock,
        "paired document installation changed",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_creation_withdraws_only_its_own_files_and_publishes_metadata_last() {
        let manager = tempfile::tempdir().unwrap();
        let stage = manager.path().join("staged");
        let native = manager.path().join("native");
        let doc = "11111111-1111-4111-a111-111111111111";
        fs::create_dir_all(stage.join("book/page")).unwrap();
        fs::create_dir(&native).unwrap();
        let metadata = br#"{"type":"DocumentType","parent":"","visibleName":"Note"}"#;
        fs::write(stage.join("metadata"), metadata).unwrap();
        fs::write(stage.join("content"), b"catalogue").unwrap();
        fs::write(stage.join("source"), b"source").unwrap();
        fs::write(stage.join("book/page.rm"), b"native").unwrap();
        fs::write(stage.join("book/page/asset.png"), b"image").unwrap();
        fs::write(native.join(".tree"), b"stock index").unwrap();
        let store = Store::new(native.clone());
        let pending = StagedCreation::record(&stage, true, true).unwrap();
        let allowed = HashSet::new();
        let content = native.join(format!("{doc}.content"));
        let metadata_path = native.join(format!("{doc}.metadata"));
        let tombstone = native.join(format!("{doc}.tombstone"));
        fs::write(&tombstone, b"deleted").unwrap();
        assert!(!store.paired_document_paths_absent(doc).unwrap());
        assert!(pending
            .publish(&store, doc, "", &stage, &allowed, || true)
            .is_err());
        assert!(!native.join(doc).exists());
        fs::remove_file(tombstone).unwrap();

        assert_eq!(
            pending
                .publish(&store, doc, "", &stage, &allowed, || !content.exists())
                .unwrap_err()
                .kind(),
            io::ErrorKind::WouldBlock
        );
        assert!(native.join(doc).is_dir() && content.is_file());
        assert!(!metadata_path.exists());
        pending.withdraw(&store, doc, &stage, || true).unwrap();
        assert!(!native.join(doc).exists() && !content.exists());
        assert_eq!(
            fs::read(stage.join("book/page/asset.png")).unwrap(),
            b"image"
        );

        fs::write(&content, b"other writer").unwrap();
        assert!(pending
            .publish(&store, doc, "", &stage, &allowed, || true)
            .is_err());
        assert_eq!(fs::read(&content).unwrap(), b"other writer");
        assert!(!native.join(doc).exists() && !metadata_path.exists());
        fs::remove_file(content).unwrap();

        pending
            .publish(&store, doc, "", &stage, &allowed, || true)
            .unwrap();
        assert!(pending.is_published(&store, doc));
        assert!(pending.withdraw(&store, doc, &stage, || true).is_err());
        assert_eq!(fs::read(metadata_path).unwrap(), metadata);
        assert_eq!(
            fs::read(native.join(doc).join("page.rm")).unwrap(),
            b"native"
        );
        assert_eq!(
            fs::read(native.join(format!("{doc}.pdf"))).unwrap(),
            b"source"
        );
        assert_eq!(fs::read(native.join(".tree")).unwrap(), b"stock index");
    }
}
