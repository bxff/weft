//! Retain both migration inputs and record exact local agreement by document.

use super::*;
use crate::store::{sha256_hex, FileStamp};
use std::collections::{BTreeMap, BTreeSet};

mod reconcile;
pub(crate) use reconcile::reconcile;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) use reconcile::stock_apply::{admit_stock_cloud, apply_to_stock, install_stock_file, recovery_seed, retained_document_ids, stock_epoch, CloudAdmission, StockMigration};

const MANIFEST: &str = "migration.json";
const MANIFEST_LIMIT: u64 = 64 << 20;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Entry {
    Directory,
    File { bytes: u64, sha256: String },
}

type Inventory = BTreeMap<PathBuf, Entry>;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Heads {
    editor: Option<DocumentState>,
    stock: Option<DocumentState>,
    equal_local_bytes: Option<String>,
}

#[derive(Serialize, Deserialize)]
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
    if !crate::stock_intake::uuid(id) {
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
            let draft = Draft::create(&output)?;
            let editor_files = scan(&editor, Some(&draft.editor.file))?;
            let stock_files = scan(&stock, Some(&draft.stock.file))?;
            if scan(&editor, None)? != editor_files
                || scan(&stock, None)? != stock_files
                || scan(&draft.editor, None)? != editor_files
                || scan(&draft.stock, None)? != stock_files
            {
                return Err(invalid(
                    "migration input or stored copy changed while preparing",
                ));
            }
            let record = build(
                editor_files,
                stock_files,
                &draft.editor.path,
                &draft.stock.path,
            )?;
            let encoded = write_migration(&draft.file, &record)?;
            verify_roots()?;
            draft.publish(&output, &name)?;
            (record, encoded)
        };
    output.file.sync_all()?;
    let mut receipt = Receipt {
        directory,
        manifest_sha256: sha256_hex(&encoded),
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

struct Draft {
    temporary: tempfile::TempDir,
    file: File,
    editor: CaptureDirectory,
    stock: CaptureDirectory,
}

impl Draft {
    fn create(output: &CaptureDirectory) -> io::Result<Self> {
        let temporary = tempfile::Builder::new()
            .prefix(".paired-migration-")
            .tempdir_in(&output.path)?;
        let path = temporary.path();
        let name = path
            .file_name()
            .ok_or_else(|| invalid("missing migration staging path"))?;
        let file = optional_directory(&output.file, name)?
            .ok_or_else(|| invalid("migration draft moved"))?;
        check_directory_path(&file, path)?;
        let editor = CaptureDirectory {
            path: path.join("editor"),
            file: child_directory(&file, OsStr::new("editor"))?,
        };
        let stock = CaptureDirectory {
            path: path.join("stock"),
            file: child_directory(&file, OsStr::new("stock"))?,
        };
        Ok(Self {
            temporary,
            file,
            editor,
            stock,
        })
    }

    fn publish(&self, output: &CaptureDirectory, name: &str) -> io::Result<()> {
        let path = self.temporary.path();
        check_directory_path(&self.file, path)?;
        let temporary = path
            .file_name()
            .ok_or_else(|| invalid("missing migration staging path"))?;
        rename_new(&output.file, temporary, OsStr::new(name))?;
        output.file.sync_all()
    }
}

fn write_migration(file: &File, record: &Migration) -> io::Result<Vec<u8>> {
    let encoded = serde_json::to_vec(record)?;
    if encoded.len() as u64 > MANIFEST_LIMIT {
        return Err(invalid("migration manifest exceeds its size limit"));
    }
    write_manifest(file, MANIFEST, &encoded)?;
    Ok(encoded)
}

fn read_small(parent: &File, name: &OsStr, limit: u64) -> io::Result<Vec<u8>> {
    let file = regular_file(parent, name, limit)?;
    let metadata = file.metadata()?;
    if metadata.len() > limit {
        return Err(invalid("migration record exceeds its size limit"));
    }
    let mut bytes = Vec::new();
    (&file).take(metadata.len() + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != metadata.len()
        || FileStamp::from_metadata(&metadata) != FileStamp::from_metadata(&file.metadata()?)
    {
        return Err(invalid("migration record changed while reading"));
    }
    Ok(bytes)
}

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) fn copy_creation_bundle(source: &Path, destination: &Path, live: &Path) -> io::Result<()> {
    let source = CaptureDirectory::open(source)?;
    let destination = CaptureDirectory::open(destination)?;
    check_roots(&[&source, &destination], live)?;
    let copied = scan(&source, Some(&destination.file))?;
    if copied != scan(&destination, None)? {
        return Err(invalid("creation bundle changed while making an independent copy"));
    }
    destination.file.sync_all()
}

fn scan(source: &CaptureDirectory, destination: Option<&File>) -> io::Result<Inventory> {
    let mut files = BTreeMap::new();
    scan_directory(
        &source.file,
        &source.path,
        Path::new(""),
        destination,
        &mut files,
        None,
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
    document: Option<&str>,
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
        if document.is_some_and(|id| !reconcile::belongs(&path, id)) {
            continue;
        }
        if entry.file_type()?.is_dir() {
            let child = optional_directory(source, &name)?
                .ok_or_else(|| invalid("migration directory disappeared"))?;
            let target = destination
                .map(|parent| child_directory(parent, &name))
                .transpose()?;
            scan_directory(&child, &named.join(&name), &path, target.as_ref(), files, None)?;
            files.insert(path, Entry::Directory);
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

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DocumentState {
    sha256: String,
    parent: Option<String>,
    folder: bool,
    disposition: Disposition,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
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
        if crate::stock_intake::uuid(id) && suffix != "thumbnails" {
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
