//! Retain both migration inputs and record exact local agreement by document.

use super::*;
use crate::store::{sha256_hex, FileStamp};
use std::collections::{BTreeMap, BTreeSet};
#[cfg(test)]
use std::os::unix::fs::PermissionsExt;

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

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct StockSeed {
    directory: PathBuf,
    manifest_sha256: String,
}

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
        require_private(&archive.file, "migration archive must be private")?;
        require_private(&editor.file, "editor snapshot must be private")?;
        require_private(&stock.file, "stock snapshot must be private")?;
        require_stock_working_path(&parent.path)?;
        check_roots(&[&archive, &working], live)?;
        check_roots(&[&editor, &stock, &working], live)?;
        let encoded = read_small(&archive.file, OsStr::new(MANIFEST), MANIFEST_LIMIT)?;
        if sha256_hex(&encoded) != self.manifest_sha256 {
            return Err(invalid("migration manifest changed"));
        }
        let mut archived: ArchivedSeed = serde_json::from_slice(&encoded)?;
        if archived.version != 1
            || scan(&editor, Scan::Verify)? != archived.editor
            || scan(&stock, Scan::Verify)? != archived.stock
        {
            return Err(invalid("migration archive differs from its manifest"));
        }
        validate_stock_files(&archived.stock, &stock.file)?;
        archived.stock.remove(Path::new(".tree"));
        if scan(&working, Scan::Verify)? != archived.stock {
            return Err(invalid("working stock library differs from its verified seed"));
        }
        require_no_index(&working.file)?;
        parent.check_path()?;
        archive.check_path()?;
        editor.check_path()?;
        stock.check_path()?;
        working.check_path()?;
        if read_small(&archive.file, OsStr::new(MANIFEST), MANIFEST_LIMIT)? != encoded {
            return Err(invalid("migration manifest changed during verification"));
        }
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
    // External inputs, if a copy was requested. Keep them separate from
    // the working directory even after publishing the archive.
    #[serde(skip)]
    originals: Vec<PathBuf>,
    directory: PathBuf,
    manifest_sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    working_directory: Option<PathBuf>,
    #[serde(flatten)]
    counts: Counts,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Counts {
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
    let verify_roots = || {
        require_stock_working_path(&output.path)?;
        check_roots(&[&output, &editor, &stock], live)
    };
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
            let editor_files = scan(&editor, Scan::Verify)?;
            let stock_files = scan(&stock, Scan::Verify)?;
            let saved = build(
                scan(&saved_editor, Scan::Verify)?,
                scan(&saved_stock, Scan::Verify)?,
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
            let draft = draft_directory(&output, ".paired-migration-")?;
            let temporary = draft.path.file_name().ok_or_else(|| invalid("missing migration draft"))?;
            let pending = &draft.file;
            let editor_copy = CaptureDirectory {
                path: draft.path.join("editor"),
                file: child_directory(pending, OsStr::new("editor"))?,
            };
            let stock_copy = CaptureDirectory {
                path: draft.path.join("stock"),
                file: child_directory(pending, OsStr::new("stock"))?,
            };
            let editor_files = scan(&editor, Scan::Copy(&editor_copy.file))?;
            let stock_files = scan(&stock, Scan::Copy(&stock_copy.file))?;
            if scan(&editor, Scan::Verify)? != editor_files
                || scan(&stock, Scan::Verify)? != stock_files
                || scan(&editor_copy, Scan::Verify)? != editor_files
                || scan(&stock_copy, Scan::Verify)? != stock_files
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
            write_manifest(pending, MANIFEST, &encoded)?;
            verify_roots()?;
            draft.check_path()?;
            rename_new(&output.file, temporary, OsStr::new(&name))?;
            (record, encoded)
        };
    output.file.sync_all()?;
    Ok(receipt(directory, vec![editor.path, stock.path], &migration, &encoded))
}

struct Frozen<'a> {
    path: &'a Path,
    parent: CaptureDirectory,
    archive: CaptureDirectory,
    editor: CaptureDirectory,
    stock: CaptureDirectory,
}

impl<'a> Frozen<'a> {
    fn open(path: &'a Path) -> io::Result<Self> {
        let name = path.file_name().ok_or_else(|| invalid("missing archive directory name"))?;
        let parent = parent_directory(path)?;
        require_private(&parent.file, "migration archive parent must be private")?;
        let file = optional_directory(&parent.file, name)?
            .ok_or_else(|| invalid("missing frozen archive"))?;
        let archive = CaptureDirectory { path: parent.path.join(name), file };
        require_private(&archive.file, "migration archive must be private")?;
        let editor = retained_side(&archive.file, &archive.path, "editor")?;
        let stock = retained_side(&archive.file, &archive.path, "stock")?;
        Ok(Self { path, parent, archive, editor, stock })
    }

    fn verify_roots(&self, live: &Path) -> io::Result<()> {
        self.parent.check_path()?;
        check_directory_identity(&self.parent.file, &parent_directory(self.path)?.file)?;
        require_stock_working_path(&self.parent.path)?;
        require_private(&self.parent.file, "migration archive parent must be private")?;
        require_private(&self.archive.file, "migration archive must be private")?;
        require_private(&self.editor.file, "frozen editor directory must be private")?;
        require_private(&self.stock.file, "frozen stock directory must be private")?;
        check_roots(&[&self.archive], live)?;
        check_roots(&[&self.editor, &self.stock], live)
    }

    // The caller holds the archive lock through the last check or publication.
    fn inspect(&self, live: &Path, action: Scan<'_>, seed: bool) -> io::Result<(Migration, Vec<u8>)> {
        self.verify_roots(live)?;
        let migration = build(
            scan(&self.editor, action)?,
            scan(&self.stock, action)?,
            &self.editor.path,
            &self.stock.path,
        )?;
        if seed {
            validate_stock_files(&migration.stock, &self.stock.file)?;
        }
        let encoded = serde_json::to_vec(&migration)?;
        if encoded.len() as u64 > MANIFEST_LIMIT {
            return Err(invalid("migration manifest exceeds its size limit"));
        }
        if scan(&self.editor, Scan::Verify)? != migration.editor
            || scan(&self.stock, Scan::Verify)? != migration.stock
        {
            return Err(invalid("frozen migration inputs changed while preparing"));
        }
        self.verify_roots(live)?;
        Ok((migration, encoded))
    }

    // Only a retry using a published manifest can adopt a working directory.
    fn new_working_parent(&self, target: &Path, live: &Path) -> io::Result<CaptureDirectory> {
        let (parent, name) = working_parent(target, &[&self.archive], live)?;
        if optional_directory(&parent.file, name)?.is_some() {
            return Err(invalid("choose a new stock working directory"));
        }
        Ok(parent)
    }
}

// This is a measurement, never an input to activation or preparation.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Estimate {
    dry_run: bool,
    editor_bytes: u64,
    stock_bytes: u64,
    stock_index_bytes: u64,
    working_bytes: u64,
    manifest_bytes: u64,
    frozen_additional_bytes: u64,
    copied_additional_bytes: u64,
    avoided_bytes: u64,
    stock_reserve_bytes: u64,
    archive_available_bytes: u64,
    working_available_bytes: u64,
    #[serde(flatten)]
    counts: Counts,
}

fn add_bytes(a: u64, b: u64) -> io::Result<u64> {
    a.checked_add(b).ok_or_else(|| invalid("migration byte count overflow"))
}

fn file_bytes(files: &Inventory) -> io::Result<u64> {
    files.values().try_fold(0, |sum, entry| match entry {
        Entry::File { bytes, .. } => add_bytes(sum, *bytes),
        _ => Ok(sum),
    })
}

pub(crate) fn estimate_frozen(path: &Path, working: &Path, live: &Path) -> io::Result<Estimate> {
    let frozen = Frozen::open(path)?;
    let _lock = InboxLock::take(&frozen.archive.file)?;
    frozen.verify_roots(live)?;
    let fresh = || {
        match open_at(&frozen.archive.file, OsStr::new(MANIFEST), libc::O_RDONLY) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
            Ok(_) => return Err(invalid("preview requires a new archive")),
        }
        frozen.new_working_parent(working, live)
    };
    let parent = fresh()?;
    let (migration, encoded) = frozen.inspect(live, Scan::Verify, true)?;
    let editor_bytes = file_bytes(&migration.editor)?;
    let stock_bytes = file_bytes(&migration.stock)?;
    let stock_index_bytes = match migration.stock.get(Path::new(".tree")) {
        Some(Entry::File { bytes, .. }) => *bytes,
        None => 0,
        _ => return Err(invalid("invalid stock index")),
    };
    let working_bytes = stock_bytes.checked_sub(stock_index_bytes)
        .ok_or_else(|| invalid("invalid stock index size"))?;
    let manifest_bytes = encoded.len() as u64;
    let avoided_bytes = add_bytes(editor_bytes, stock_bytes)?;
    let frozen_additional_bytes = add_bytes(manifest_bytes, working_bytes)?;
    let copied_additional_bytes = add_bytes(avoided_bytes, frozen_additional_bytes)?;
    let report = Estimate {
        dry_run: true,
        editor_bytes,
        stock_bytes,
        stock_index_bytes,
        working_bytes,
        manifest_bytes,
        frozen_additional_bytes,
        copied_additional_bytes,
        avoided_bytes,
        stock_reserve_bytes: STOCK_FREE_RESERVE,
        archive_available_bytes: free_bytes(&frozen.archive.file)?,
        working_available_bytes: free_bytes(&parent.file)?,
        counts: counts(&migration),
    };
    parent.check_path()?;
    check_directory_identity(&parent.file, &fresh()?.file)?;
    frozen.verify_roots(live)?;
    Ok(report)
}

// The two frozen directories are themselves the retained recovery copies.
// Neither may ever be handed to a writer. Only a new manifest is published.
pub(crate) fn seal_frozen(
    path: &Path,
    working: Option<&Path>,
    live: &Path,
) -> io::Result<Receipt> {
    let frozen = Frozen::open(path)?;
    let archive = &frozen.archive;
    let _lock = InboxLock::take(&archive.file)?;
    let (migration, encoded) = frozen.inspect(live, Scan::Seal, working.is_some())?;
    let manifest = OsStr::new(MANIFEST);
    match read_small(&archive.file, manifest, MANIFEST_LIMIT) {
        Ok(saved) if saved == encoded => (),
        Ok(_) => return Err(invalid("migration archive differs from its manifest")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if let Some(target) = working {
                frozen.new_working_parent(target, live)?;
            }
            // A torn draft has no authority. Leave it on failure. Cleanup
            // by path could unlink a file in a replacement directory.
            let mut draft = tempfile::Builder::new()
                .prefix(".paired-manifest-")
                .disable_cleanup(true)
                .make_in(&archive.path, |path| {
                    let name = path.file_name().ok_or_else(|| invalid("missing manifest draft"))?;
                    create_file(&archive.file, name)
                })?;
            draft.write_all(&encoded)?;
            draft.as_file().sync_all()?;
            let temporary = draft.path().file_name().ok_or_else(|| invalid("missing manifest draft"))?;
            frozen.verify_roots(live)?;
            if read_small(&archive.file, temporary, MANIFEST_LIMIT)? != encoded {
                return Err(invalid("migration draft changed"));
            }
            rename_new(&archive.file, temporary, manifest)?;
        }
        Err(error) => return Err(error),
    }
    archive.file.sync_all()?;
    frozen.parent.file.sync_all()?;
    frozen.verify_roots(live)?;
    let saved = regular_file(&archive.file, manifest, MANIFEST_LIMIT)?;
    if crate::store::read_stable(&saved, MANIFEST_LIMIT, None)? != encoded {
        return Err(invalid("migration manifest changed"));
    }
    saved.sync_all()?;
    Ok(receipt(archive.path.clone(), vec![], &migration, &encoded))
}

fn parent_directory(path: &Path) -> io::Result<CaptureDirectory> {
    CaptureDirectory::open(
        path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new(".")),
    )
}

fn receipt(directory: PathBuf, originals: Vec<PathBuf>, migration: &Migration, encoded: &[u8]) -> Receipt {
    Receipt {
        originals,
        directory,
        manifest_sha256: sha256_hex(encoded),
        working_directory: None,
        counts: counts(migration),
    }
}

fn counts(migration: &Migration) -> Counts {
    let mut counts = Counts::default();
    for heads in migration.documents.values() {
        match (&heads.equal_local_bytes, &heads.editor, &heads.stock) {
            (Some(_), _, _) => counts.equal_local += 1,
            (None, Some(_), None) => counts.editor_only += 1,
            (None, None, Some(_)) => counts.stock_only += 1,
            (None, Some(a), Some(b)) if a.sha256 != b.sha256 => counts.divergent += 1,
            _ => counts.held += 1,
        }
    }
    counts
}

// Work relative to the opened parent. Never recursively remove a path on
// failure. It may have been replaced, and only a published name is trusted.
fn draft_directory(parent: &CaptureDirectory, prefix: &str) -> io::Result<CaptureDirectory> {
    parent.check_path()?;
    let draft = tempfile::Builder::new()
        .prefix(prefix)
        .disable_cleanup(true)
        .make_in(&parent.path, |path| {
            let name = path.file_name().ok_or_else(|| invalid("missing draft name"))?;
            child_directory(&parent.file, name)
        })?;
    let (file, path) = draft.into_parts();
    let pinned = CaptureDirectory { file, path: path.to_path_buf() };
    pinned.check_path()?;
    require_private(&pinned.file, "migration draft must be private")?;
    Ok(pinned)
}

// On a case-insensitive volume an alternate spelling can also mark the
// parent as an archive after publication, making a successful seed unusable.
fn archive_marker(name: &OsStr) -> bool {
    ARCHIVE_MARKERS.iter().any(|marker| name.eq_ignore_ascii_case(OsStr::new(marker)))
}

fn working_parent<'a>(
    target: &'a Path,
    inputs: &[&CaptureDirectory],
    live: &Path,
) -> io::Result<(CaptureDirectory, &'a OsStr)> {
    let name = target.file_name().ok_or_else(|| invalid("missing stock working directory name"))?;
    if archive_marker(name) {
        return Err(invalid("reserved stock working directory name"));
    }
    let parent = parent_directory(target)?;
    require_private(&parent.file, "stock working parent must be private")?;
    let target = parent.path.join(name);
    check_locations(inputs, live, Some((&target, &parent.file)))?;
    #[cfg(target_os = "linux")]
    match CaptureDirectory::open(live) {
        Ok(editor) => check_stock_mounts(&editor, &target, &parent.file)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(error),
    }
    parent.check_path()?;
    require_stock_working_path(&target)?;
    Ok((parent, name))
}

// A case-insensitive volume can resolve an archived ".TREE" as ".tree".
// Keep unknown files on case-sensitive filesystems. Never silently discard
// a different spelling or report a usable working copy with an old index.
fn require_no_index(root: &File) -> io::Result<()> {
    match open_at(root, OsStr::new(".tree"), libc::O_RDONLY) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
        Ok(_) => Err(invalid("stock index is present or has an ambiguous name")),
    }
}

fn validate_stock_files(files: &Inventory, stock: &File) -> io::Result<()> {
    if files.keys().any(|path| archive_marker(path.as_os_str())) {
        return Err(invalid("stock requires a working copy"));
    }
    match files.get(Path::new(".tree")) {
        None => require_no_index(stock),
        Some(Entry::File { .. }) => Ok(()),
        _ => Err(invalid("invalid stock index")),
    }
}

impl Receipt {
    #[cfg(target_os = "linux")]
    pub(crate) fn pairing(self) -> io::Result<(PathBuf, StockSeed)> {
        let working = self.working_directory.ok_or_else(|| invalid("paired setup requires --stock-working"))?;
        Ok((working, StockSeed { directory: self.directory, manifest_sha256: self.manifest_sha256 }))
    }

    pub(crate) fn stage_stock(
        &mut self, target: &Path, live: &Path,
    ) -> io::Result<()> {
        self.working_directory = None;
        let archive = CaptureDirectory::open(&self.directory)?;
        let originals = self.originals.iter()
            .map(|p| CaptureDirectory::open(p))
            .collect::<io::Result<Vec<_>>>()?;
        let inputs: Vec<_> = std::iter::once(&archive).chain(originals.iter()).collect();
        let (parent, name) = working_parent(target, &inputs, live)?;
        let target = parent.path.join(name);
        let check_working = |working: &CaptureDirectory| -> io::Result<()> {
            let mut roots = inputs.clone();
            roots.push(working);
            check_roots(&roots, live)?;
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
        parent.check_path()?;
        check_locations(&inputs, live, Some((&target, &parent.file)))?;
        let seed = StockSeed {
            directory: self.directory.clone(),
            manifest_sha256: self.manifest_sha256.clone(),
        };
        if let Some(file) = optional_directory(&parent.file, name)? {
            let existing = CaptureDirectory { file, path: target.clone() };
            check_working(&existing)?;
            require_private(&existing.file, "stock working directory must be private")?;
            seed.verify(&existing.path, live)?;
            existing.file.sync_all()?;
        } else {
            let encoded = read_small(&archive.file, OsStr::new(MANIFEST), MANIFEST_LIMIT)?;
            if sha256_hex(&encoded) != self.manifest_sha256 {
                return Err(invalid("migration manifest changed"));
            }
            let record: ArchivedStock = serde_json::from_slice(&encoded)?;
            if record.version != 1 {
                return Err(invalid("unsupported migration manifest"));
            }
            let stock = retained_side(&archive.file, &archive.path, "stock")?;
            validate_stock_files(&record.stock, &stock.file)?;
            let staged = draft_directory(&parent, ".paired-stock-")?;
            check_working(&staged)?;
            if scan(&stock, Scan::Working(&staged.file))? != record.stock {
                return Err(invalid("archived stock files changed"));
            }
            // Verification covers the editor too. It may have changed
            // between sealing the archive and acquiring the working lock.
            seed.verify(&staged.path, live)?;
            check_working(&staged)?;
            staged.file.sync_all()?;
            parent.check_path()?;
            let draft_name = staged.path.file_name().ok_or_else(|| invalid("missing stock draft name"))?;
            check_locations(&inputs, live, Some((&target, &parent.file)))?;
            rename_new(&parent.file, draft_name, name)?;
            let published = CaptureDirectory { file: staged.file, path: target.clone() };
            published.check_path()?;
            check_working(&published)?;
        }
        parent.file.sync_all()?;
        parent.check_path()?;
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

#[derive(Clone, Copy)]
enum Scan<'a> {
    Verify,
    Seal,
    Copy(&'a File),
    Working(&'a File),
}

fn scan(source: &CaptureDirectory, action: Scan<'_>) -> io::Result<Inventory> {
    let mut files = BTreeMap::new();
    scan_directory(
        &source.file,
        &source.path,
        Path::new(""),
        action,
        &mut files,
    )?;
    source.check_path()?;
    Ok(files)
}

fn scan_directory(
    source: &File,
    named: &Path,
    relative: &Path,
    action: Scan<'_>,
    files: &mut Inventory,
) -> io::Result<()> {
    let destination = match action {
        Scan::Verify | Scan::Seal => None,
        Scan::Copy(file) | Scan::Working(file) => Some(file),
    };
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
        // Hash and verify the original top-level index, but do not write a
        // discarded copy into a new stock library. Nested files are retained.
        let destination = if matches!(action, Scan::Working(_)) && path == Path::new(".tree") {
            if !kind.is_file() {
                return Err(invalid("invalid stock index"));
            }
            None
        } else {
            destination
        };
        if kind.is_dir() {
            let child = optional_directory(source, &name)?
                .ok_or_else(|| invalid("migration directory disappeared"))?;
            let target = destination
                .map(|parent| child_directory(parent, &name))
                .transpose()?;
            let nested = target.as_ref().map_or(action, Scan::Copy);
            scan_directory(&child, &named.join(&name), &path, nested, files)?;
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
            } else if matches!(action, Scan::Seal) {
                input.sync_all()?;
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
    } else if matches!(action, Scan::Seal) {
        source.sync_all()?;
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
    fn reported_file_bytes_never_wrap_or_charge_a_link_twice() {
        let mut files = Inventory::new();
        let file = |bytes| Entry::File { bytes, sha256: String::new() };
        files.insert("photo".into(), file(u64::MAX));
        files.insert("alias".into(), Entry::Link { target: "photo".into() });
        assert_eq!(file_bytes(&files).unwrap(), u64::MAX);
        files.insert("extra".into(), file(1));
        assert!(file_bytes(&files).is_err());
        assert!(add_bytes(u64::MAX, 1).is_err());
    }

    #[test]
    fn frozen_inputs_recheck_the_named_parent_and_both_pinned_snapshots() {
        use std::os::unix::fs::symlink;
        let home = tempfile::tempdir().unwrap();
        let base = home.path().canonicalize().unwrap();
        let alias = base.join("alias");
        let live = base.join("live");
        let parent = base.join("private");
        let archive = parent.join("archive");
        for dir in [&live, &parent, &archive, &archive.join("editor"), &archive.join("stock")] {
            fs::create_dir(dir).unwrap();
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).unwrap();
        }
        symlink(&parent, &alias).unwrap();
        let path = alias.join("archive");
        let frozen = Frozen::open(&path).unwrap();
        frozen.verify_roots(&live).unwrap();
        for name in ["editor", "stock"] {
            let side = archive.join(name);
            let moved = archive.join("old");
            fs::rename(&side, &moved).unwrap();
            fs::create_dir(&side).unwrap();
            fs::set_permissions(&side, fs::Permissions::from_mode(0o700)).unwrap();
            assert!(frozen.verify_roots(&live).is_err());
            fs::remove_dir(&side).unwrap();
            fs::rename(&moved, &side).unwrap();
        }
        frozen.verify_roots(&live).unwrap();
        fs::remove_file(&alias).unwrap();
        symlink(&live, &alias).unwrap();
        assert!(frozen.verify_roots(&live).is_err());
        assert!(!archive.join(MANIFEST).exists());
    }

    #[test]
    fn a_moved_draft_never_removes_its_replacement() {
        let home = tempfile::tempdir().unwrap();
        let parent = CaptureDirectory::open(home.path()).unwrap();
        let draft = draft_directory(&parent, ".paired-stock-").unwrap();
        let moved = parent.path.join("relocated");
        let replacement = draft.path.join("file");
        fs::rename(&draft.path, &moved).unwrap();
        fs::create_dir(&draft.path).unwrap();
        fs::write(&replacement, b"independent").unwrap();
        assert!(draft.check_path().is_err());
        drop(draft);
        assert_eq!(fs::read(replacement).unwrap(), b"independent");
        assert!(moved.is_dir());
    }

    #[test]
    fn stock_staging_rechecks_editor_and_manifest_after_preparation() {
        let home = tempfile::tempdir().unwrap();
        let parent = home.path().canonicalize().unwrap();
        let live = parent.join("live");
        let archive = parent.join("archive");
        let editor = archive.join("editor");
        let stock = archive.join("stock");
        let working = parent.join("working");
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o700)).unwrap();
        for path in [&live, &archive, &editor, &stock] {
            fs::create_dir(path).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let file = editor.join("note");
        fs::write(&file, b"first").unwrap();
        let mut receipt = seal_frozen(&archive, Some(&working), &live).unwrap();
        fs::write(&file, b"other").unwrap();
        assert!(receipt.stage_stock(&working, &live).is_err());
        assert!(!working.exists());
        fs::write(&file, b"first").unwrap();
        receipt.stage_stock(&working, &live).unwrap();
        fs::write(&file, b"other").unwrap();
        assert!(receipt.stage_stock(&working, &live).is_err());
        fs::write(&file, b"first").unwrap();
        fs::write(archive.join(MANIFEST), b"changed").unwrap();
        assert!(receipt.stage_stock(&working, &live).is_err());
        assert!(receipt.working_directory.is_none());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn frozen_seed_checks_both_sides_and_the_independent_working_copy() {
        let root = tempfile::tempdir().unwrap();
        let parent = root.path().canonicalize().unwrap();
        let live = parent.join("live");
        let archive = parent.join("archive");
        let editor = archive.join("editor");
        let stock = archive.join("stock");
        let working = parent.join("working");
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o700)).unwrap();
        for path in [&live, &archive, &editor, &stock] {
            fs::create_dir(path).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        fs::write(editor.join("file"), b"editor").unwrap();
        fs::write(stock.join("file"), b"stock").unwrap();
        fs::write(stock.join(".tree"), b"index").unwrap();
        let estimate = estimate_frozen(&archive, &working, &live).unwrap();
        assert_eq!((estimate.working_bytes, estimate.avoided_bytes), (5, 16));
        assert_eq!(fs::read_dir(&archive).unwrap().count(), 2);
        assert!(!working.exists());
        let mut receipt = seal_frozen(&archive, Some(&working), &live).unwrap();
        receipt.stage_stock(&working, &live).unwrap();
        let written = fs::metadata(archive.join(MANIFEST)).unwrap().len()
            + fs::metadata(working.join("file")).unwrap().len();
        assert_eq!(estimate.frozen_additional_bytes, written);
        assert_eq!(estimate.copied_additional_bytes, written + 16);
        assert!(!working.join(".tree").exists());
        assert_eq!(fs::read(stock.join(".tree")).unwrap(), b"index");
        let (staged, seed) = receipt.pairing().unwrap();
        assert_eq!(staged, working);
        for path in [editor.join("file"), stock.join("file"), stock.join(".tree"), working.join("file")] {
            seed.verify(&working, &live).unwrap();
            let saved = fs::read(&path).unwrap();
            fs::write(&path, b"changed").unwrap();
            assert!(seed.verify(&working, &live).is_err());
            fs::write(path, saved).unwrap();
        }
        seed.verify(&working, &live).unwrap();
    }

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
        assert_eq!(first.counts.divergent, 1);
        assert_eq!(first.counts.editor_only, 1);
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
        assert!(first.stage_stock(&stock, &live).is_err());
        first.stage_stock(&working, &live).unwrap();
        first.stage_stock(&working, &live).unwrap();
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
        assert!(first.stage_stock(&working, &live).is_err());
        assert_eq!(fs::read(working.join(folder)).unwrap(), b"working copy changed");
        fs::write(first.directory.join("stock").join(folder), b"altered archive").unwrap();
        let rejected = output.join("altered");
        assert!(first.stage_stock(&rejected, &live).is_err());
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
        let files = scan(&source, Scan::Copy(&output.file)).unwrap();
        assert!(files == scan(&output, Scan::Verify).unwrap());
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
        scan(&source, Scan::Verify).unwrap();
        fs::write(page_dir.parent().unwrap().join("source.png"), b"outside").unwrap();
        std::os::unix::fs::symlink("../source.png", &alias).unwrap();
        assert_eq!(fs::read(&alias).unwrap(), b"outside");
        assert!(resolve().is_err());
        assert!(scan(&source, Scan::Verify).is_err());
    }
}
