//! Let Xochitl resolve two frozen v6 scenes in a fresh owned scratch document.

use std::{
    collections::HashSet,
    ffi::OsStr,
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Read},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{
    dbus::{self, Bus},
    native_capture::{regular_file, rename_new, uuid, MAX_ASSET_BYTES, MAX_PAGE_BYTES},
};

use super::{
    atomic_write_durable, install_new_file, sync_directory, valid_asset_filename, FileStamp, Store,
};

const SCENE_HEADER: &[u8] = b"reMarkable .lines file, version=6          ";
const OWNERS: &str = ".weft-native-conflicts";
const RELOAD_TIMEOUT: Duration = Duration::from_secs(2);
const RETRIES: Duration = Duration::from_secs(6);
const POLL_INTERVAL: Duration = Duration::from_millis(150);
const CATALOGUE_SETTLE: Duration = Duration::from_millis(500);
const MAX_OWNER_BYTES: u64 = 2048;

pub(crate) struct NativeConflictAsset<'a> {
    pub(crate) name: &'a str,
    pub(crate) bytes: &'a [u8],
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Owner {
    doc: String,
    page: String,
    directory: Option<(u64, u64)>,
}

impl Owner {
    fn valid(&self) -> bool {
        uuid(&self.doc) && uuid(&self.page) && self.doc != self.page
    }

    fn canonical_name(&self) -> String {
        format!("{}.rm", self.page)
    }

    fn sibling_name(&self) -> String {
        format!("{}.rm.remote", self.page)
    }

    fn registration_paths(&self) -> Vec<String> {
        vec![
            format!("{}.metadata", self.doc),
            format!("{}.content", self.doc),
            format!("{}/{}", self.doc, self.canonical_name()),
        ]
    }
}

impl Store {
    fn conflict_owners(&self) -> PathBuf {
        self.xochitl_dir.join(OWNERS)
    }

    pub(crate) fn is_native_conflict_scratch(&self, doc: &str) -> bool {
        uuid(doc)
            && !matches!(
                self.conflict_owners().join(doc).symlink_metadata(),
                Err(error) if error.kind() == io::ErrorKind::NotFound
            )
    }

    pub(crate) async fn cleanup_stale_native_conflicts(&self, bus: Option<&Bus>) -> io::Result<()> {
        self.require_paired_editor()?;
        let _guard = self.native_conflict_lock.lock().await;
        let removed = self.sweep_conflict_owners()?;
        if let Some(bus) = bus {
            notify_removed_scratch(bus, &removed).await;
        }
        Ok(())
    }

    /// The caller durably retains both input generations before invoking this
    /// method. No scratch identity or working copy is forwarded to the relay.
    pub(crate) async fn resolve_native_conflict(
        &self,
        bus: &Bus,
        local: &[u8],
        incoming: &[u8],
        assets: &[NativeConflictAsset<'_>],
    ) -> io::Result<Vec<u8>> {
        let mut names = HashSet::with_capacity(assets.len());
        self.require_paired_editor()?;
        if local == incoming
            || !scene_file(local)
            || !scene_file(incoming)
            || assets.iter().any(|asset| {
                !valid_asset_filename(asset.name)
                    || !names.insert(asset.name)
                    || asset.bytes.is_empty()
                    || asset.bytes.len() as u64 > MAX_ASSET_BYTES
            })
        {
            return Err(invalid("invalid native conflict inputs"));
        }
        let _guard = self.native_conflict_lock.lock().await;
        let removed = self.sweep_conflict_owners()?;
        notify_removed_scratch(bus, &removed).await;
        let mut scratch = Owner {
            doc: random_uuid()?,
            page: random_uuid()?,
            directory: None,
        };
        let result = async {
            let baseline = self.register_conflict_scratch(&mut scratch, local, assets)?;
            if !notify_editor(bus, &scratch.doc, &scratch.registration_paths()).await {
                return Err(io::Error::other(
                    "could not notify native editor of conflict scratch",
                ));
            }
            tokio::time::sleep(CATALOGUE_SETTLE).await;
            let sibling = self.stage_conflict_sibling(&scratch, &baseline, incoming)?;
            let relative = format!("{}/{}", scratch.doc, scratch.sibling_name());
            if !notify_editor(bus, &scratch.doc, &[relative]).await {
                return Err(io::Error::other(
                    "could not notify native editor of conflict sibling",
                ));
            }
            let deadline = Instant::now() + RETRIES;
            loop {
                match self.read_conflict_result(&scratch, &sibling, assets) {
                    Ok(Some(bytes)) => break Ok(bytes),
                    Ok(None) => {}
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                    Err(error) => break Err(error),
                }
                if Instant::now() >= deadline {
                    break Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "native conflict result was not confirmed",
                    ));
                }
                tokio::time::sleep(POLL_INTERVAL).await;
            }
        }
        .await;
        // A cancelled future or killed process leaves an ownership token. The
        // startup sweep reaps the same scratch generation before the next use.
        let owned = self.is_native_conflict_scratch(&scratch.doc);
        let cleanup = self.remove_conflict_scratch(&scratch);
        if owned && cleanup.is_ok() {
            // Remove any cached catalogue entry without naming a user document.
            notify_removed_scratch(bus, std::slice::from_ref(&scratch.doc)).await;
        }
        match result {
            Ok(bytes) => {
                cleanup?;
                Ok(bytes)
            }
            Err(error) => {
                if let Err(cleanup_error) = cleanup {
                    eprintln!("store: scratch cleanup deferred ({cleanup_error})");
                }
                Err(error)
            }
        }
    }

    fn require_paired_editor(&self) -> io::Result<()> {
        if !self.editor_page_locks || self.stock_owns_index {
            return Err(invalid(
                "native conflict resolution requires the paired editor store",
            ));
        }
        Ok(())
    }

    fn register_conflict_scratch(
        &self,
        owner: &mut Owner,
        local: &[u8],
        assets: &[NativeConflictAsset<'_>],
    ) -> io::Result<FileStamp> {
        if !owner.valid() {
            return Err(invalid("invalid native scratch identity"));
        }
        let native = self
            .lock_editor_page(&owner.doc)?
            .ok_or_else(|| invalid("native editor locks unavailable"))?;
        let path = self.xochitl_dir.join(&owner.doc);
        for candidate in scratch_paths(&self.xochitl_dir, &owner.doc) {
            require_absent(&candidate)?;
        }
        require_absent(&path)?;
        let owners = self.conflict_owners();
        match DirBuilder::new().mode(0o700).create(&owners) {
            Ok(()) => sync_directory(&self.xochitl_dir)?,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
        open_directory(&owners)?;
        let token = owners.join(&owner.doc);
        install_new_file(&token, &serde_json::to_vec(owner)?, || native.verify())?;
        let draft_name = format!(".{}.scratch", owner.doc);
        let draft = owners.join(&draft_name);
        fs::create_dir(&draft)?;
        let directory = open_directory(&draft)?;
        let info = directory.metadata()?;
        owner.directory = Some((info.dev(), info.ino()));
        atomic_write_durable(&token, &serde_json::to_vec(owner)?)?;
        let canonical = draft.join(owner.canonical_name());
        install_new_file(&canonical, local, || native.verify())?;
        if !assets.is_empty() {
            let asset_dir = draft.join(&owner.page);
            fs::create_dir(&asset_dir)?;
            for asset in assets {
                install_new_file(&asset_dir.join(asset.name), asset.bytes, || native.verify())?;
            }
            directory.sync_all()?;
        }
        let library = open_directory(&self.xochitl_dir)?;
        native.verify()?;
        rename_new(
            &library,
            OsStr::new(&format!("{OWNERS}/{draft_name}")),
            OsStr::new(&owner.doc),
        )?;
        sync_directory(&owners)?;
        library.sync_all()?;
        let content = json!({
            "cPages": {
                "lastOpened": { "timestamp": "1:1", "value": owner.page },
                "original": { "timestamp": "1:1", "value": -1 },
                "pages": [{ "id": owner.page, "idx": { "timestamp": "1:2", "value": "ba" } }],
                "uuids": [{ "first": owner.doc, "second": 1 }]
            },
            "fileType": "notebook",
            "formatVersion": 2,
            "orientation": "portrait",
            "pageCount": 1,
            "pageTags": [],
            "tags": [],
            "documentMetadata": {}
        });
        install_new_file(
            &self.xochitl_dir.join(format!("{}.content", owner.doc)),
            &serde_json::to_vec(&content)?,
            || native.verify(),
        )?;
        // Publish metadata last. The hidden catalogue form is isolated from
        // the paired stock library, and the durable token filters Weft scans.
        let modified = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?;
        let metadata = json!({
            "visibleName": "Weft conflict resolution",
            "type": "DocumentType",
            "parent": "trash",
            "lastModified": modified.as_millis().to_string(),
            "deleted": false,
            "pinned": false
        });
        install_new_file(
            &self.xochitl_dir.join(format!("{}.metadata", owner.doc)),
            &serde_json::to_vec(&metadata)?,
            || native.verify(),
        )?;
        path_stamp(&path.join(owner.canonical_name()))
    }

    fn stage_conflict_sibling(
        &self,
        owner: &Owner,
        baseline: &FileStamp,
        incoming: &[u8],
    ) -> io::Result<FileStamp> {
        let native = self
            .lock_editor_page(&owner.doc)?
            .ok_or_else(|| invalid("native editor locks unavailable"))?;
        let path = self.xochitl_dir.join(&owner.doc);
        self.verify_conflict_owner(owner)?;
        let canonical = path.join(owner.canonical_name());
        let sibling = path.join(owner.sibling_name());
        install_new_file(&sibling, incoming, || {
            if path_stamp(&canonical)? != *baseline {
                return Err(changed("native conflict input changed before reload"));
            }
            native.verify()
        })?;
        path_stamp(&sibling)
    }

    fn read_conflict_result(
        &self,
        owner: &Owner,
        staged: &FileStamp,
        assets: &[NativeConflictAsset<'_>],
    ) -> io::Result<Option<Vec<u8>>> {
        let native = self
            .lock_editor_page(&owner.doc)?
            .ok_or_else(|| invalid("native editor locks unavailable"))?;
        let directory = self.verify_conflict_owner(owner)?;
        let path = self.xochitl_dir.join(&owner.doc);
        let canonical = path.join(owner.canonical_name());
        let sibling = path.join(owner.sibling_name());
        match path_stamp(&sibling) {
            Ok(stamp) if stamp == *staged => return Ok(None),
            Ok(_) => return Err(invalid("native conflict sibling was replaced")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        let (bytes, stamp) =
            read_regular(&directory, &owner.canonical_name(), MAX_PAGE_BYTES, true)?;
        // A stock selection can legitimately preserve one input. The
        // caller's exact-head publication validates coverage of both inputs.
        if !scene_file(&bytes) {
            return Err(invalid("native conflict produced invalid scene framing"));
        }
        if !assets.is_empty() {
            let asset_directory = open_directory(&path.join(&owner.page))?;
            for asset in assets {
                if read_regular(&asset_directory, asset.name, MAX_ASSET_BYTES, false)?.0
                    != asset.bytes
                {
                    return Err(invalid("native conflict image changed"));
                }
            }
        }
        directory.sync_all()?;
        require_absent(&sibling)?;
        if path_stamp(&canonical)? != stamp {
            return Err(changed(
                "native conflict result changed during certification",
            ));
        }
        native.verify()?;
        Ok(Some(bytes))
    }

    fn verify_conflict_owner(&self, owner: &Owner) -> io::Result<File> {
        let directory = open_directory(&self.xochitl_dir.join(&owner.doc))?;
        let info = directory.metadata()?;
        if owner.directory != Some((info.dev(), info.ino())) {
            return Err(invalid("native conflict scratch identity changed"));
        }
        Ok(directory)
    }

    fn sweep_conflict_owners(&self) -> io::Result<Vec<String>> {
        let directory = self.conflict_owners();
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        let directory = open_directory(&directory)?;
        let mut removed = Vec::new();
        for entry in entries {
            let name = entry?.file_name();
            let Some(doc) = name.to_str().filter(|doc| uuid(doc)) else {
                continue;
            };
            let (bytes, _) = read_regular(&directory, doc, MAX_OWNER_BYTES, false)?;
            let owner: Owner = serde_json::from_slice(&bytes)?;
            if owner.doc != doc || !owner.valid() {
                return Err(invalid("invalid native conflict ownership record"));
            }
            self.remove_conflict_scratch(&owner)?;
            removed.push(owner.doc);
        }
        Ok(removed)
    }

    fn remove_conflict_scratch(&self, owner: &Owner) -> io::Result<()> {
        let token = self.conflict_owners().join(&owner.doc);
        let tokens = match open_directory(&self.conflict_owners()) {
            Ok(tokens) => tokens,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        };
        match read_regular(&tokens, &owner.doc, MAX_OWNER_BYTES, false) {
            Ok((bytes, _)) => {
                let recorded: Owner = serde_json::from_slice(&bytes)?;
                if !recorded.valid()
                    || recorded.doc != owner.doc
                    || recorded.page != owner.page
                    || (recorded.directory.is_some() && recorded.directory != owner.directory)
                {
                    return Err(invalid("native conflict cleanup ownership changed"));
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        }
        let native = self
            .lock_editor_page(&owner.doc)?
            .ok_or_else(|| invalid("native editor locks unavailable"))?;
        native.verify()?;
        let path = self.xochitl_dir.join(&owner.doc);
        match self.verify_conflict_owner(owner) {
            Ok(_) => fs::remove_dir_all(&path)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        if owner.directory.is_some() {
            for path in scratch_paths(&self.xochitl_dir, &owner.doc) {
                match path.symlink_metadata() {
                    Ok(info) if info.is_dir() => fs::remove_dir_all(&path)?,
                    Ok(_) => fs::remove_file(&path)?,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error),
                }
            }
        }
        let draft = self
            .conflict_owners()
            .join(format!(".{}.scratch", owner.doc));
        match fs::remove_dir_all(draft) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        sync_directory(&self.xochitl_dir)?;
        fs::remove_file(token)?;
        tokens.sync_all()
    }
}

async fn notify_editor(bus: &Bus, doc: &str, paths: &[String]) -> bool {
    tokio::time::timeout(RELOAD_TIMEOUT, dbus::trigger_reload(bus, doc, paths))
        .await
        .unwrap_or(false)
}

async fn notify_removed_scratch(bus: &Bus, docs: &[String]) {
    let _ = tokio::time::timeout(RELOAD_TIMEOUT, async {
        for doc in docs {
            let _ = dbus::trigger_reload(bus, doc, &[format!("{doc}.metadata")]).await;
        }
    })
    .await;
}

fn scratch_paths<'a>(root: &'a Path, doc: &'a str) -> impl Iterator<Item = PathBuf> + 'a {
    [
        "metadata",
        "content",
        "metadata.remote",
        "content.remote",
        "pagedata",
        "highlights",
        "thumbnails",
        "dirty",
        "local",
    ]
    .into_iter()
    .map(move |suffix| root.join(format!("{doc}.{suffix}")))
}

fn random_uuid() -> io::Result<String> {
    let mut bytes = [0; 16];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(format!(
        "{}-{}-{}-{}-{}",
        hex::encode(&bytes[..4]),
        hex::encode(&bytes[4..6]),
        hex::encode(&bytes[6..8]),
        hex::encode(&bytes[8..10]),
        hex::encode(&bytes[10..])
    ))
}

fn open_directory(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}

fn path_stamp(path: &Path) -> io::Result<FileStamp> {
    let metadata = path.symlink_metadata()?;
    if !metadata.is_file() {
        return Err(invalid("native conflict path is not a regular file"));
    }
    FileStamp::from_metadata(&metadata)
        .ok_or_else(|| invalid("native conflict identity unavailable"))
}

fn require_absent(path: &Path) -> io::Result<()> {
    match path.symlink_metadata() {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "native scratch path already exists",
        )),
        Err(error) => Err(error),
    }
}

fn read_regular(
    directory: &File,
    name: &str,
    limit: u64,
    durable: bool,
) -> io::Result<(Vec<u8>, FileStamp)> {
    let file = regular_file(directory, OsStr::new(name), limit)?;
    let stamp = FileStamp::from_metadata(&file.metadata()?);
    let mut bytes = Vec::new();
    (&file).take(limit + 1).read_to_end(&mut bytes)?;
    if durable {
        file.sync_all()?;
    }
    if bytes.len() as u64 > limit || FileStamp::from_metadata(&file.metadata()?) != stamp {
        return Err(changed("native conflict file changed during read"));
    }
    Ok((
        bytes,
        stamp.ok_or_else(|| invalid("native conflict identity unavailable"))?,
    ))
}

// Validate frame boundaries while preserving unknown native blocks verbatim.
fn scene_file(bytes: &[u8]) -> bool {
    let Some(mut body) = bytes.strip_prefix(SCENE_HEADER) else {
        return false;
    };
    if bytes.len() as u64 > MAX_PAGE_BYTES || body.is_empty() {
        return false;
    }
    while !body.is_empty() {
        let Some(header) = body.get(..8) else {
            return false;
        };
        let size = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
        let Some(next) = body[8..].get(size..) else {
            return false;
        };
        body = next;
    }
    true
}

fn invalid(reason: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason)
}

fn changed(reason: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::WouldBlock, reason)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_store(root: &Path) -> Store {
        let mut store = Store::new(root.to_path_buf()).with_editor_page_locks();
        let lock_dir = root.join("test-locks");
        if !lock_dir.exists() {
            fs::create_dir(&lock_dir).unwrap();
        }
        store.editor_lock_directory = Some(lock_dir);
        store
    }

    fn scene(value: u8) -> Vec<u8> {
        let mut bytes = SCENE_HEADER.to_vec();
        bytes.extend_from_slice(&[1, 0, 0, 0, 0, 1, 1, 5, value]);
        bytes
    }

    fn owner() -> Owner {
        Owner {
            doc: random_uuid().unwrap(),
            page: random_uuid().unwrap(),
            directory: None,
        }
    }

    #[test]
    fn scratch_remains_unreported_and_cleanup_removes_only_owned_generation() {
        let root = tempfile::tempdir().unwrap();
        let store = test_store(root.path());
        let neighbor = root.path().join("unrelated.metadata");
        fs::write(&neighbor, b"existing").unwrap();
        let mut scratch = owner();
        let local = scene(1);
        let incoming = scene(2);
        let merged = scene(3);
        let assets = [NativeConflictAsset {
            name: "image.png",
            bytes: b"verified source",
        }];
        let baseline = store
            .register_conflict_scratch(&mut scratch, &local, &assets)
            .unwrap();
        assert!(store.is_native_conflict_scratch(&scratch.doc));
        assert!(store.read_document(&scratch.doc).is_none());
        let stage = store
            .stage_conflict_sibling(&scratch, &baseline, &incoming)
            .unwrap();
        assert!(store
            .read_conflict_result(&scratch, &stage, &assets)
            .unwrap()
            .is_none());
        let page = store.page_path(&scratch.doc, &scratch.page);
        fs::remove_file(page.with_extension("rm.remote")).unwrap();
        atomic_write_durable(&page, &incoming).unwrap();
        assert_eq!(
            store
                .read_conflict_result(&scratch, &stage, &assets)
                .unwrap(),
            Some(incoming)
        );
        let image = root
            .path()
            .join(&scratch.doc)
            .join(&scratch.page)
            .join(assets[0].name);
        atomic_write_durable(&image, b"changed").unwrap();
        assert_eq!(
            store
                .read_conflict_result(&scratch, &stage, &assets)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        atomic_write_durable(&image, assets[0].bytes).unwrap();
        atomic_write_durable(&page, &merged).unwrap();
        assert_eq!(
            store
                .read_conflict_result(&scratch, &stage, &assets)
                .unwrap(),
            Some(merged)
        );
        // A new process has no in-memory attempt state.
        let restarted = test_store(root.path());
        restarted.sweep_conflict_owners().unwrap();
        assert!(!restarted.is_native_conflict_scratch(&scratch.doc));
        assert!(!page.exists());
        assert_eq!(fs::read(neighbor).unwrap(), b"existing");
    }

    #[test]
    fn scratch_refuses_any_existing_document_or_sibling_and_preserves_bytes() {
        let root = tempfile::tempdir().unwrap();
        let store = test_store(root.path());
        let mut scratch = owner();
        let metadata = root.path().join(format!("{}.metadata", scratch.doc));
        fs::write(&metadata, b"existing").unwrap();
        assert_eq!(
            store
                .register_conflict_scratch(&mut scratch, &scene(1), &[])
                .unwrap_err()
                .kind(),
            io::ErrorKind::AlreadyExists
        );
        store.remove_conflict_scratch(&scratch).unwrap();
        assert_eq!(fs::read(metadata).unwrap(), b"existing");

        let mut scratch = owner();
        let baseline = store
            .register_conflict_scratch(&mut scratch, &scene(1), &[])
            .unwrap();
        let sidecar = store
            .page_path(&scratch.doc, &scratch.page)
            .with_extension("rm.remote");
        fs::write(&sidecar, b"foreign").unwrap();
        assert_eq!(
            store
                .stage_conflict_sibling(&scratch, &baseline, &scene(2))
                .unwrap_err()
                .kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read(sidecar).unwrap(), b"foreign");
    }
}
