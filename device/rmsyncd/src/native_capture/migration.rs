//! Retain both migration inputs and record exact local agreement by document.

use super::*;
use crate::store::{sha256_hex, FileStamp};
use std::{collections::{BTreeMap, BTreeSet}, os::unix::fs::PermissionsExt};

const MANIFEST: &str = "migration.json";
const MANIFEST_LIMIT: u64 = 64 << 20;
const STOCK_FREE_RESERVE: u64 = 64 << 20;

// statvfs field widths vary between the ARM tablets and the host.
#[allow(clippy::unnecessary_cast)]
fn free_bytes(dir: &File) -> io::Result<u64> {
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // The descriptor is live and statvfs initializes stats on success.
    if unsafe { libc::fstatvfs(dir.as_raw_fd(), stats.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let stats = unsafe { stats.assume_init() };
    Ok((stats.f_bavail as u64).saturating_mul(stats.f_frsize as u64))
}

#[derive(Deserialize, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Entry {
    Directory,
    File { bytes: u64, sha256: String },
    Link { target: PathBuf },
}

type Inventory = BTreeMap<PathBuf, Entry>;

#[derive(Deserialize)]
struct ArchivedStock {
    version: u8,
    stock: Inventory,
}

#[cfg(target_os = "linux")]
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct StockSeed {
    directory: PathBuf,
    manifest_sha256: String,
}

#[cfg(target_os = "linux")]
impl StockSeed {
    pub(crate) fn verify(&self, working: &Path, live: &Path) -> io::Result<()> {
        #[derive(Deserialize)]
        struct ArchivedSeed {
            version: u8,
            editor: Inventory,
            stock: Inventory,
        }

        let archive = CaptureDirectory::open(&self.directory)?;
        let parent = CaptureDirectory::open(
            archive.path.parent().ok_or_else(|| invalid("missing migration archive parent"))?,
        )?;
        let editor = retained_side(&archive.file, &archive.path, "editor")?;
        let stock = retained_side(&archive.file, &archive.path, "stock")?;
        let working = CaptureDirectory::open(working)?;
        require_private(&parent.file, "migration archive must be stored privately")?;
        check_roots(&[&archive, &working], live)?;
        check_roots(&[&editor, &stock, &working], live)?;
        let encoded = read_small(&archive.file, OsStr::new(MANIFEST), MANIFEST_LIMIT)?;
        if sha256_hex(&encoded) != self.manifest_sha256 {
            return Err(invalid("migration manifest changed"));
        }
        let mut archived: ArchivedSeed = serde_json::from_slice(&encoded)?;
        if archived.version != 1
            || scan(&editor, None)? != archived.editor
            || scan(&stock, None)? != archived.stock
        {
            return Err(invalid("migration archive differs from its manifest"));
        }
        archived.stock.remove(Path::new(".tree"));
        if scan(&working, None)? != archived.stock {
            return Err(invalid("working stock library differs from its verified seed"));
        }
        archive.check_path()?;
        working.check_path()?;
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Heads {
    editor: Option<DocumentState>,
    stock: Option<DocumentState>,
    equal_local_bytes: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Migration {
    version: u8,
    editor: Inventory,
    stock: Inventory,
    documents: BTreeMap<String, Heads>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Receipt {
    directory: PathBuf,
    manifest_sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    working_directory: Option<PathBuf>,
    equal_local: usize,
    divergent: usize,
    held: usize,
    editor_only: usize,
    stock_only: usize,
}

pub(crate) fn prepare(
    output: &Path,
    editor: &Path,
    stock: &Path,
    live: &Path,
    id: &str,
) -> io::Result<Receipt> {
    if !uuid(id) {
        return Err(invalid("expected a canonical migration UUID"));
    }
    let output = CaptureDirectory::open(output)?;
    let editor = CaptureDirectory::open(editor)?;
    let stock = CaptureDirectory::open(stock)?;
    let verify_roots = || check_roots(&[&output, &editor, &stock], live);
    verify_roots()?;
    require_private(&output.file, "migration storage must be private")?;
    let _lock = InboxLock::take(&output.file)?;
    let name = format!("migration-{id}");
    let directory = output.path.join(&name);

    let (migration, encoded) =
        if let Some(published) = optional_directory(&output.file, OsStr::new(&name))? {
            // A retry verifies the saved archive and both named inputs. It cannot
            // replace a migration ID after any of the source files have changed.
            let encoded = read_small(&published, OsStr::new(MANIFEST), MANIFEST_LIMIT)?;
            let saved_editor = retained_side(&published, &directory, "editor")?;
            let saved_stock = retained_side(&published, &directory, "stock")?;
            check_roots(&[&saved_editor, &saved_stock, &editor, &stock], live)?;
            let editor_files = scan(&editor, None)?;
            let stock_files = scan(&stock, None)?;
            let saved = build(
                scan(&saved_editor, None)?,
                scan(&saved_stock, None)?,
                &saved_editor.path,
                &saved_stock.path,
            )?;
            if serde_json::to_vec(&saved)? != encoded
                || saved.editor != editor_files
                || saved.stock != stock_files
            {
                return Err(invalid("migration archive or source has changed"));
            }
            verify_roots()?;
            check_directory_path(&published, &directory)?;
            published.sync_all()?;
            (saved, encoded)
        } else {
            let draft = tempfile::Builder::new()
                .prefix(".paired-migration-")
                .permissions(fs::Permissions::from_mode(0o700))
                .tempdir_in(&output.path)?;
            let temporary = draft
                .path()
                .file_name()
                .ok_or_else(|| invalid("missing migration staging path"))?;
            let pending = optional_directory(&output.file, temporary)?
                .ok_or_else(|| invalid("migration draft moved"))?;
            check_directory_path(&pending, draft.path())?;
            let editor_copy = CaptureDirectory {
                path: draft.path().join("editor"),
                file: child_directory(&pending, OsStr::new("editor"))?,
            };
            let stock_copy = CaptureDirectory {
                path: draft.path().join("stock"),
                file: child_directory(&pending, OsStr::new("stock"))?,
            };
            let editor_files = scan(&editor, Some(&editor_copy.file))?;
            let stock_files = scan(&stock, Some(&stock_copy.file))?;
            if scan(&editor, None)? != editor_files
                || scan(&stock, None)? != stock_files
                || scan(&editor_copy, None)? != editor_files
                || scan(&stock_copy, None)? != stock_files
            {
                return Err(invalid(
                    "migration input or stored copy changed while preparing",
                ));
            }
            let record = build(
                editor_files,
                stock_files,
                &editor_copy.path,
                &stock_copy.path,
            )?;
            let encoded = serde_json::to_vec(&record)?;
            if encoded.len() as u64 > MANIFEST_LIMIT {
                return Err(invalid("migration manifest exceeds its size limit"));
            }
            write_manifest(&pending, MANIFEST, &encoded)?;
            verify_roots()?;
            check_directory_path(&pending, draft.path())?;
            rename_new(&output.file, temporary, OsStr::new(&name))?;
            (record, encoded)
        };
    output.file.sync_all()?;
    let mut receipt = Receipt {
        directory,
        manifest_sha256: sha256_hex(&encoded),
        working_directory: None,
        equal_local: 0,
        divergent: 0,
        held: 0,
        editor_only: 0,
        stock_only: 0,
    };
    for heads in migration.documents.values() {
        match (&heads.equal_local_bytes, &heads.editor, &heads.stock) {
            (Some(_), _, _) => receipt.equal_local += 1,
            (None, Some(_), None) => receipt.editor_only += 1,
            (None, None, Some(_)) => receipt.stock_only += 1,
            (None, Some(a), Some(b)) if a.sha256 != b.sha256 => receipt.divergent += 1,
            _ => receipt.held += 1,
        }
    }
    Ok(receipt)
}

impl Receipt {
    #[cfg(target_os = "linux")]
    pub(crate) fn pairing(self) -> io::Result<(PathBuf, StockSeed)> {
        let working = self.working_directory.ok_or_else(|| invalid("paired setup requires --stock-working"))?;
        Ok((working, StockSeed { directory: self.directory, manifest_sha256: self.manifest_sha256 }))
    }

    pub(crate) fn stage_stock(
        &mut self, target: &Path, editor_snapshot: &Path, stock_snapshot: &Path, live: &Path,
    ) -> io::Result<()> {
        let archive = CaptureDirectory::open(&self.directory)?;
        let editor_snapshot = CaptureDirectory::open(editor_snapshot)?;
        let stock_snapshot = CaptureDirectory::open(stock_snapshot)?;
        let encoded = read_small(&archive.file, OsStr::new(MANIFEST), MANIFEST_LIMIT)?;
        if sha256_hex(&encoded) != self.manifest_sha256 {
            return Err(invalid("migration manifest changed"));
        }
        let mut record: ArchivedStock = serde_json::from_slice(&encoded)?;
        if record.version != 1 {
            return Err(invalid("unsupported migration manifest"));
        }
        let stock = retained_side(&archive.file, &archive.path, "stock")?;
        let name = target.file_name().ok_or_else(|| invalid("missing stock working directory name"))?;
        let parent = CaptureDirectory::open(
            target.parent().filter(|path| !path.as_os_str().is_empty()).unwrap_or(Path::new(".")),
        )?;
        require_private(&parent.file, "stock working parent must be private")?;
        let target = parent.path.join(name);
        for directory in [&archive.path, &editor_snapshot.path, &stock_snapshot.path] {
            if overlaps(&target, directory)? {
                return Err(invalid("stock working directory overlaps a migration input"));
            }
        }
        for native in [live, Path::new(LIVE_ROOT)] {
            let native = fs::canonicalize(native).or_else(|error| {
                if error.kind() == io::ErrorKind::NotFound { std::path::absolute(native) } else { Err(error) }
            })?;
            if overlaps(&target, &native)? {
                return Err(invalid("stock working directory must be outside the live store"));
            }
        }
        let check_working = |working: &CaptureDirectory| -> io::Result<()> {
            check_roots(&[&archive, &editor_snapshot, &stock_snapshot, working], live)?;
            #[cfg(target_os = "linux")]
            match fs::canonicalize(live) {
                Ok(live) => { open_stock_library(&working.path, &live)?; }
                Err(error) if error.kind() == io::ErrorKind::NotFound => require_stock_working_path(&working.path)?,
                Err(error) => return Err(error),
            }
            #[cfg(not(target_os = "linux"))]
            require_stock_working_path(&working.path)?;
            Ok(())
        };
        let _lock = InboxLock::take(&parent.file)?;
        let index = Path::new(".tree");
        if let Some(file) = optional_directory(&parent.file, name)? {
            let existing = CaptureDirectory { file, path: target.clone() };
            check_working(&existing)?;
            require_private(&existing.file, "stock working directory must be private")?;
            if scan(&stock, None)? != record.stock {
                return Err(invalid("archived stock files changed"));
            }
            record.stock.remove(index);
            if scan(&existing, None)? != record.stock {
                return Err(invalid("stock working directory already exists with different contents"));
            }
            existing.file.sync_all()?;
        } else {
            let draft = tempfile::Builder::new()
                .prefix(".paired-stock-")
                .permissions(fs::Permissions::from_mode(0o700))
                .tempdir_in(&parent.path)?;
            let staged = CaptureDirectory::open(draft.path())?;
            check_working(&staged)?;
            if scan(&stock, Some(&staged.file))? != record.stock {
                return Err(invalid("archived stock files changed"));
            }
            // Stock must establish its own prior index with the signed-in account.
            if record.stock.remove(index).is_some() {
                fs::remove_file(staged.path.join(index))?;
            }
            if scan(&staged, None)? != record.stock {
                return Err(invalid("stock copy differs from the migration archive"));
            }
            check_working(&staged)?;
            staged.file.sync_all()?;
            parent.check_path()?;
            let draft_name = draft.path().file_name().ok_or_else(|| invalid("missing stock draft name"))?;
            rename_new(&parent.file, draft_name, name)?;
        }
        parent.file.sync_all()?;
        self.working_directory = Some(target);
        Ok(())
    }
}

fn retained_side(parent: &File, path: &Path, name: &str) -> io::Result<CaptureDirectory> {
    let file = optional_directory(parent, OsStr::new(name))?
        .ok_or_else(|| invalid("migration archive incomplete"))?;
    let retained = CaptureDirectory {
        path: path.join(name),
        file,
    };
    retained.check_path()?;
    Ok(retained)
}

fn read_small(parent: &File, name: &OsStr, limit: u64) -> io::Result<Vec<u8>> {
    crate::store::read_stable(&regular_file(parent, name, limit)?, limit, None)
}

fn scan(source: &CaptureDirectory, destination: Option<&File>) -> io::Result<Inventory> {
    let mut files = BTreeMap::new();
    scan_directory(
        &source.file,
        &source.path,
        Path::new(""),
        destination,
        &mut files,
    )?;
    source.check_path()?;
    Ok(files)
}

fn scan_directory(
    source: &File,
    named: &Path,
    relative: &Path,
    destination: Option<&File>,
    files: &mut Inventory,
) -> io::Result<()> {
    let before = FileStamp::from_metadata(&source.metadata()?);
    #[cfg(target_os = "linux")]
    let entries = fs::read_dir(format!("/proc/self/fd/{}", source.as_raw_fd()))?;
    #[cfg(not(target_os = "linux"))]
    let entries = fs::read_dir(named)?;
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        if name.to_str().is_none() {
            return Err(invalid("migration filename is not UTF-8"));
        }
        let path = relative.join(&name);
        let kind = entry.file_type()?;
        if kind.is_dir() {
            let child = optional_directory(source, &name)?
                .ok_or_else(|| invalid("migration directory disappeared"))?;
            let target = destination
                .map(|parent| child_directory(parent, &name))
                .transpose()?;
            scan_directory(&child, &named.join(&name), &path, target.as_ref(), files)?;
            files.insert(path, Entry::Directory);
        } else if kind.is_symlink() {
            let target = fs::read_link(entry.path())?;
            verify_image_link(source, &path, &target)?;
            if let Some(destination) = destination {
                let raw_target = CString::new(target.as_os_str().as_bytes())?;
                let raw_name = CString::new(name.as_bytes())?;
                // The target is confined to the independently copied page directory.
                if unsafe {
                    libc::symlinkat(
                        raw_target.as_ptr(),
                        destination.as_raw_fd(),
                        raw_name.as_ptr(),
                    )
                } != 0
                {
                    return Err(io::Error::last_os_error());
                }
            }
            if fs::read_link(entry.path())? != target {
                return Err(invalid("migration image link changed while reading"));
            }
            files.insert(path, Entry::Link { target });
        } else {
            let input = regular_file(source, &name, i64::MAX as u64)?;
            let metadata = input.metadata()?;
            let bytes = metadata.len();
            let mut target = destination
                .map(|parent| {
                    if free_bytes(parent)?.saturating_sub(STOCK_FREE_RESERVE) < bytes {
                        return Err(io::Error::from_raw_os_error(libc::ENOSPC));
                    }
                    create_file(parent, &name)
                })
                .transpose()?;
            let sha256 = hash_payload(&input, bytes, true, target.as_mut())?;
            if FileStamp::from_metadata(&metadata) != FileStamp::from_metadata(&input.metadata()?) {
                return Err(invalid("migration file changed while reading"));
            }
            if let Some(target) = target {
                target.sync_all()?;
            }
            files.insert(path, Entry::File { bytes, sha256 });
        }
    }
    if before != FileStamp::from_metadata(&source.metadata()?) {
        return Err(invalid("migration directory changed while reading"));
    }
    check_directory_path(source, named)?;
    if let Some(destination) = destination {
        destination.sync_all()?;
    }
    Ok(())
}

pub(crate) fn linked_image(root: &Path, path: &Path) -> io::Result<(PathBuf, fs::Metadata)> {
    let relative = path.strip_prefix(root).map_err(io::Error::other)?;
    let page = relative.parent().ok_or_else(|| invalid("missing image directory"))?;
    let mut dir = File::open(root)?;
    for name in page.iter() {
        if !name.to_str().is_some_and(uuid) {
            return Err(invalid("invalid image directory"));
        }
        dir = optional_directory(&dir, name)?.ok_or_else(|| invalid("missing image directory"))?;
    }
    let target = fs::read_link(path)?;
    let file = verify_image_link(&dir, relative, &target)?;
    if target != fs::read_link(path)? {
        return Err(invalid("image link changed while reading"));
    }
    Ok((root.join(page).join(target), file.metadata()?))
}

fn verify_image_link(page: &File, path: &Path, target: &Path) -> io::Result<File> {
    let mut parts = path.iter();
    let bad_link = || invalid("migration link must resolve within its own page");
    for _ in 0..2 {
        if !parts.next().and_then(OsStr::to_str).is_some_and(uuid) {
            return Err(bad_link());
        }
    }
    if !parts
        .next()
        .and_then(OsStr::to_str)
        .is_some_and(crate::store::valid_asset_filename)
        || parts.next().is_some()
        || target.to_str().is_none()
        || target.components().collect::<PathBuf>().as_os_str() != target.as_os_str()
    {
        return Err(bad_link());
    }

    let mut directory = page.try_clone()?;
    let mut names = target.components().peekable();
    while let Some(component) = names.next() {
        let name = match component {
            Component::Normal(name) => name,
            Component::CurDir => continue,
            _ => return Err(bad_link()),
        };
        if names.peek().is_none() {
            return regular_file(&directory, name, MAX_ASSET_BYTES);
        }
        directory = optional_directory(&directory, name)?.ok_or_else(bad_link)?;
    }
    Err(bad_link())
}

fn child_directory(parent: &File, name: &OsStr) -> io::Result<File> {
    let raw = CString::new(name.as_bytes())?;
    if unsafe { libc::mkdirat(parent.as_raw_fd(), raw.as_ptr(), 0o700) } != 0 {
        return Err(io::Error::last_os_error());
    }
    open_at(parent, name, libc::O_RDONLY | libc::O_DIRECTORY)
}

fn build(
    editor: Inventory,
    stock: Inventory,
    editor_path: &Path,
    stock_path: &Path,
) -> io::Result<Migration> {
    let local = documents(&editor, editor_path)?;
    let remote = documents(&stock, stock_path)?;
    let ids: BTreeSet<_> = local.keys().chain(remote.keys()).collect();
    let mut documents = BTreeMap::new();
    for id in ids {
        let left = local.get(id);
        let right = remote.get(id);
        let equal_local_bytes = left.zip(right).and_then(|(a, b)| {
            (a.sha256 == b.sha256 && same_ancestry(id, &local, &remote)).then(|| a.sha256.clone())
        });
        documents.insert(
            id.clone(),
            Heads {
                editor: left.cloned(),
                stock: right.cloned(),
                equal_local_bytes,
            },
        );
    }
    Ok(Migration {
        version: 1,
        editor,
        stock,
        documents,
    })
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DocumentState {
    sha256: String,
    parent: Option<String>,
    folder: bool,
    disposition: Disposition,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Disposition {
    Present,
    Trash,
    Deleted,
    Archived,
    Incomplete,
}

// Derived thumbnails and the stock tree are retained in the archive. The
// document digest includes all other bytes named by the document ID.
fn documents(files: &Inventory, root: &Path) -> io::Result<BTreeMap<String, DocumentState>> {
    let root = directory(root)?;
    let mut by_id = BTreeMap::<&str, Vec<(&PathBuf, &Entry)>>::new();
    for (path, entry) in files {
        let first = path
            .iter()
            .next()
            .and_then(OsStr::to_str)
            .ok_or_else(|| invalid("missing migration path"))?;
        let (id, suffix) = first.split_once('.').unwrap_or((first, ""));
        if uuid(id) && suffix != "thumbnails" {
            by_id.entry(id).or_default().push((path, entry));
        }
    }
    by_id
        .into_iter()
        .map(|(id, entries)| {
            let sha256 = sha256_hex(&serde_json::to_vec(&entries)?);
            let metadata = PathBuf::from(format!("{id}.metadata"));
            let mut state = DocumentState {
                sha256,
                parent: None,
                folder: false,
                disposition: Disposition::Incomplete,
            };
            let value = catalogue_file(files, &root, &metadata)?.unwrap_or_default();
            state.folder = value["type"] == "CollectionType";
            state.parent = value["parent"].as_str().map(str::to_owned);
            if files.contains_key(Path::new(&format!("{id}.tombstone"))) || value["deleted"] == true
            {
                state.disposition = Disposition::Deleted;
            } else if files.contains_key(Path::new(&format!("{id}.cloudarchive"))) {
                state.disposition = Disposition::Archived;
            } else if state.parent.as_deref() == Some("trash") {
                state.disposition = Disposition::Trash;
            } else if state.parent.is_some()
                && value.get("deleted").is_none_or(|flag| flag == false)
                && (state.folder
                    || (value["type"] == "DocumentType"
                        && catalogue_file(files, &root, Path::new(&format!("{id}.content")))?
                            .is_some()))
            {
                state.disposition = Disposition::Present;
            }
            Ok((id.to_owned(), state))
        })
        .collect()
}

fn catalogue_file(
    files: &Inventory,
    root: &File,
    name: &Path,
) -> io::Result<Option<serde_json::Value>> {
    let limit = 32 << 20;
    let Some(Entry::File { bytes, sha256 }) = files
        .get(name)
        .filter(|entry| matches!(entry, Entry::File { bytes, .. } if *bytes <= limit))
    else {
        return Ok(None);
    };
    let raw = read_small(root, name.as_os_str(), *bytes)?;
    if raw.len() as u64 != *bytes || sha256_hex(&raw) != *sha256 {
        return Err(invalid("retained catalogue file changed"));
    }
    Ok(serde_json::from_slice::<serde_json::Value>(&raw)
        .ok()
        .filter(|value| value.is_object()))
}

fn same_ancestry(
    id: &str,
    editor: &BTreeMap<String, DocumentState>,
    stock: &BTreeMap<String, DocumentState>,
) -> bool {
    let mut visited = BTreeSet::new();
    let mut current = id;
    while !current.is_empty() && visited.insert(current) {
        let Some((left, right)) = editor.get(current).zip(stock.get(current)) else {
            return false;
        };
        let Some(parent) = left.parent.as_deref() else {
            return false;
        };
        if left.disposition != Disposition::Present
            || right.disposition != Disposition::Present
            || right.parent.as_deref() != Some(parent)
            || (current != id && (!left.folder || !right.folder))
        {
            return false;
        }
        current = parent;
    }
    current.is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retains_divergent_and_one_sided_bytes_across_retry() {
        let root = tempfile::tempdir().unwrap();
        let editor = root.path().join("editor");
        let stock = root.path().join("stock");
        let live = root.path().join("live");
        let output = root.path().join("output");
        for path in [&editor, &stock, &live, &output] {
            fs::create_dir(path).unwrap();
        }
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&output, fs::Permissions::from_mode(0o700)).unwrap();
        let folder = "11111111-1111-4111-8111-111111111111.metadata";
        let one_sided = "22222222-2222-4222-8222-222222222222.metadata";
        let id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let local = br#"{"type":"CollectionType","parent":"","visibleName":"Local"}"#;
        let official = br#"{"type":"CollectionType","parent":"","visibleName":"Stock"}"#;
        fs::write(editor.join(folder), local).unwrap();
        fs::write(editor.join(one_sided), local).unwrap();
        fs::write(stock.join(folder), official).unwrap();
        fs::write(stock.join(".tree"), b"old index").unwrap();

        let mut first = prepare(&output, &editor, &stock, &live, id).unwrap();
        assert_eq!(first.divergent, 1);
        assert_eq!(first.editor_only, 1);
        assert_eq!(
            fs::read(first.directory.join("editor").join(folder)).unwrap(),
            local
        );
        assert_eq!(
            fs::read(first.directory.join("stock").join(folder)).unwrap(),
            official
        );
        let retry = prepare(&output, &editor, &stock, &live, id).unwrap();
        assert_eq!(retry.manifest_sha256, first.manifest_sha256);

        let working = output.join("working");
        assert!(first.stage_stock(&stock, &editor, &stock, &live).is_err());
        first.stage_stock(&working, &editor, &stock, &live).unwrap();
        first.stage_stock(&working, &editor, &stock, &live).unwrap();
        assert_eq!(fs::read(working.join(folder)).unwrap(), official);
        assert!(!working.join(".tree").exists());
        assert_eq!(fs::read(first.directory.join("stock/.tree")).unwrap(), b"old index");
        #[cfg(target_os = "linux")]
        let seed = StockSeed {
            directory: first.directory.clone(),
            manifest_sha256: first.manifest_sha256.clone(),
        };
        #[cfg(target_os = "linux")]
        seed.verify(&working, &live).unwrap();
        fs::write(working.join(folder), b"working copy changed").unwrap();
        #[cfg(target_os = "linux")]
        assert!(seed.verify(&working, &live).is_err());
        assert!(first.stage_stock(&working, &editor, &stock, &live).is_err());
        assert_eq!(fs::read(working.join(folder)).unwrap(), b"working copy changed");
        fs::write(first.directory.join("stock").join(folder), b"altered archive").unwrap();
        let rejected = output.join("altered");
        assert!(first.stage_stock(&rejected, &editor, &stock, &live).is_err());
        assert!(!rejected.exists());
        fs::write(first.directory.join("stock").join(folder), official).unwrap();

        fs::write(stock.join(folder), local).unwrap();
        assert!(prepare(&output, &editor, &stock, &live, id).is_err());
        assert_eq!(
            fs::read(first.directory.join("stock").join(folder)).unwrap(),
            official
        );
    }

    #[test]
    fn retains_a_confined_image_link_and_rejects_a_link_outside_its_page() {
        let root = tempfile::tempdir().unwrap();
        let source = CaptureDirectory::open(root.path()).unwrap();
        let page = Path::new("11111111-1111-4111-8111-111111111111")
            .join("22222222-2222-4222-8222-222222222222");
        let page_dir = root.path().join(&page);
        fs::create_dir_all(&page_dir).unwrap();
        fs::write(page_dir.join("source.png"), b"image").unwrap();
        let alias = page_dir.join("alias.png");
        std::os::unix::fs::symlink("source.png", &alias).unwrap();
        let copy = tempfile::tempdir().unwrap();
        let output = CaptureDirectory::open(copy.path()).unwrap();
        let files = scan(&source, Some(&output.file)).unwrap();
        assert!(files == scan(&output, None).unwrap());
        assert_eq!(
            fs::read(copy.path().join(&page).join("alias.png")).unwrap(),
            b"image"
        );
        let resolve = || linked_image(root.path(), &alias).map(|(path, _)| path);
        assert_eq!(resolve().unwrap(), page_dir.join("source.png"));
        fs::remove_file(&alias).unwrap();
        let nested = page_dir.join("media");
        fs::create_dir(&nested).unwrap();
        std::os::unix::fs::symlink("media/image", &alias).unwrap();
        assert!(resolve().is_err());
        fs::write(nested.join("image"), b"bytes").unwrap();
        assert_eq!(resolve().unwrap(), nested.join("image"));
        fs::hard_link(nested.join("image"), page_dir.join("other")).unwrap();
        assert!(resolve().is_err());
        fs::remove_file(nested.join("image")).unwrap();
        std::os::unix::fs::symlink("../source.png", nested.join("image")).unwrap();
        assert!(resolve().is_err());
        fs::remove_file(nested.join("image")).unwrap();
        fs::remove_file(&alias).unwrap();
        scan(&source, None).unwrap();
        fs::write(page_dir.parent().unwrap().join("source.png"), b"outside").unwrap();
        std::os::unix::fs::symlink("../source.png", &alias).unwrap();
        assert_eq!(fs::read(&alias).unwrap(), b"outside");
        assert!(resolve().is_err());
        assert!(scan(&source, None).is_err());
    }
}
