//! Install sealed editor changes before the isolated stock worker can write.

use super::*;
use crate::stock_observer::StockRecovery;

pub(crate) struct StockMigration {
    pub base: PathBuf,
    pub base_sha256: String,
    pub observed: PathBuf,
    pub observed_sha256: String,
}

type PageInstall = (PathBuf, Entry, Entry);

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum InstallReceipt {
    Page(PageInstall),
    Notebook(Vec<PageInstall>),
}

impl InstallReceipt {
    fn pages(&self) -> &[PageInstall] {
        match self {
            Self::Page(page) => std::slice::from_ref(page),
            Self::Notebook(pages) => pages,
        }
    }
}

fn planned_install(transfer: Transfer, observed: &Migration) -> Option<InstallReceipt> {
    if !matches!(transfer.direction, Direction::ToStock) {
        return None;
    }
    let mut pages: Vec<_> = transfer
        .paths
        .into_iter()
        .filter(|path| path.extension() == Some(OsStr::new("rm")))
        .map(|path| {
            let before = observed.stock[&path].clone();
            let after = observed.editor[&path].clone();
            (path, before, after)
        })
        .collect();
    match pages.len() {
        0 => None,
        1 => pages.pop().map(InstallReceipt::Page),
        _ => Some(InstallReceipt::Notebook(pages)),
    }
}

pub(crate) fn stock_epoch(migration: &StockMigration, library: &str) -> io::Result<String> {
    let plan = format!("{}-{}", migration.base_sha256, migration.observed_sha256);
    Ok(sha256_hex(&serde_json::to_vec(&(library, plan.as_str()))?))
}

// This inventory suppresses unchanged captures and our own startup writes.
// It never gives an observed stock page authority to replace the relay head.
pub(crate) fn recovery_seed(
    migration: &StockMigration,
    journal: &Path,
    epoch: &str,
) -> io::Result<StockRecovery> {
    let record = read_pinned_manifest(&migration.observed, &migration.observed_sha256)?;
    let journal = directory(journal)?;
    let plan = format!("{}-{}", migration.base_sha256, migration.observed_sha256);
    let mut recovery = StockRecovery::new(stock_epoch(migration, epoch)?);
    for (path, entry) in &record.stock {
        if path.extension() == Some(OsStr::new("rm")) && record.editor.get(path) == Some(entry) {
            let stock = parents(&record, path, |heads| heads.stock.as_ref());
            let editor = parents(&record, path, |heads| heads.editor.as_ref());
            if stock.is_some() && stock == editor {
                recovery.remember(path, entry_sha(entry), &stock);
            }
        }
    }
    for id in record.documents.keys() {
        let name = format!("installed-{plan}-{id}");
        let receipt = match read_small(&journal, OsStr::new(&name), MANIFEST_LIMIT) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        let receipt: InstallReceipt = serde_json::from_slice(&receipt)?;
        if receipt.pages().is_empty() {
            return Err(invalid("stock recovery install receipt changed"));
        }
        let mut seen = BTreeSet::new();
        for (path, before, after) in receipt.pages() {
            if path.parent() != Some(Path::new(id))
                || path.extension() != Some(OsStr::new("rm"))
                || !seen.insert(path)
                || record.stock.get(path) != Some(before)
                || record.editor.get(path) != Some(after)
            {
                return Err(invalid("stock recovery install receipt changed"));
            }
            let scope = parents(&record, path, |heads| heads.stock.as_ref());
            recovery.remember(path, entry_sha(after), &scope);
        }
    }
    Ok(recovery)
}

pub(crate) fn retained_document_ids(migration: &StockMigration) -> io::Result<HashSet<String>> {
    let base = read_pinned_manifest(&migration.base, &migration.base_sha256)?;
    let observed = read_pinned_manifest(&migration.observed, &migration.observed_sha256)?;
    Ok(base
        .documents
        .into_keys()
        .chain(observed.documents.into_keys())
        .collect())
}

fn read_pinned_manifest(path: &Path, expected: &str) -> io::Result<Migration> {
    let root = CaptureDirectory::open(path)?;
    let bytes = read_small(&root.file, OsStr::new(MANIFEST), MANIFEST_LIMIT)?;
    if sha256_hex(&bytes) != expected {
        return Err(invalid("stock migration digest changed"));
    }
    let record: Migration = serde_json::from_slice(&bytes)?;
    if record.version != 1 {
        return Err(invalid("unsupported stock migration version"));
    }
    Ok(record)
}

fn entry_sha(entry: &Entry) -> Option<&str> {
    match entry {
        Entry::File { sha256, .. } => Some(sha256),
        Entry::Directory => None,
    }
}

fn parents(
    record: &Migration,
    path: &Path,
    head: impl Fn(&Heads) -> Option<&DocumentState>,
) -> Option<BTreeSet<String>> {
    let doc = path.parent()?.to_str()?;
    let mut current = doc;
    let mut parents = BTreeSet::new();
    loop {
        let state = head(record.documents.get(current)?)?;
        if state.disposition != Disposition::Present || state.folder != (current != doc) {
            return None;
        }
        current = state.parent.as_deref()?;
        if current.is_empty() {
            return Some(parents);
        }
        if !crate::stock_intake::uuid(current)
            || parents.len() == 128
            || !parents.insert(current.to_owned())
        {
            return None;
        }
    }
}

pub(crate) fn apply_to_stock(
    migration: &StockMigration,
    editor: (&Path, &File),
    stock: (&Path, &File),
    journal: &Path,
    check_session: impl Fn() -> io::Result<()>,
) -> io::Result<()> {
    if !is_digest(&migration.base_sha256) || !is_digest(&migration.observed_sha256) {
        return Err(invalid("expected both migration receipt digests"));
    }
    let copy = |root: (&Path, &File)| -> io::Result<CaptureDirectory> {
        Ok(CaptureDirectory {
            path: root.0.to_owned(),
            file: root.1.try_clone()?,
        })
    };
    let editor = copy(editor)?;
    let stock = copy(stock)?;
    let journal = CaptureDirectory::open(journal)?;
    check_roots(&[&stock, &journal], &editor.path)?;
    require_private(&journal.file, "stock apply journal must be private")?;
    mounts::require_same_mount(&journal.file, &stock.file)?;
    let _lock = InboxLock::take(&journal.file)?;
    let journal_fd = PathBuf::from(format!("/proc/self/fd/{}", journal.file.as_raw_fd()));
    let plan_id = format!("{}-{}", migration.base_sha256, migration.observed_sha256);
    let done = format!("complete-v2-{plan_id}");
    match read_small(&journal.file, OsStr::new(&done), 1) {
        Ok(bytes) if bytes == b"1" => return journal.file.sync_all(),
        Ok(_) => return Err(invalid("invalid stock migration completion")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(error),
    }

    let base = Archive::open(&migration.base, &editor.path, Some(&migration.base_sha256))?;
    let observed = Archive::open(
        &migration.observed,
        &editor.path,
        Some(&migration.observed_sha256),
    )?;
    check_roots(
        &[&stock, &base.root, &observed.root, &journal],
        &editor.path,
    )?;
    let (transfers, _) = plan(&base, &observed)?;
    let mut held = false;
    'documents: for (id, transfer) in transfers {
        let Some(install) = planned_install(transfer, &observed.record) else {
            continue;
        };
        let receipt_name = format!("installed-{plan_id}-{id}");
        let receipt_path = journal_fd.join(&receipt_name);
        // The sealed inputs and their pinned digests are the durable intent.
        // An installed receipt prevents replay after stock has edited the page.
        let receipt = serde_json::to_vec(&install)?;
        match read_small(&journal.file, OsStr::new(&receipt_name), MANIFEST_LIMIT) {
            Ok(saved) if saved == receipt => {
                journal.file.sync_all()?;
                continue;
            }
            Ok(_) => return Err(invalid("stock apply receipt does not match")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }

        let mut expected = document_files(&observed.record.stock, &id);
        let mut after = expected.clone();
        let stock_files = scan_document(&stock, &id)?;
        for (path, _, target) in install.pages() {
            after.insert(path.clone(), target.clone());
            if stock_files.get(path) == Some(target) {
                expected.insert(path.clone(), target.clone());
            }
        }
        if stock_files != expected {
            eprintln!("stock broker: retained migration diverged for {id}");
            held = true;
            continue;
        }
        let parent = open_parent(&stock, &install.pages()[0].0)?;
        let editor_head = document_files(&observed.record.editor, &id);
        let catalogue = [format!("{id}.metadata"), format!("{id}.content")];
        for (path, _, target) in install.pages() {
            let name = path.file_name().ok_or_else(|| invalid("missing stock page name"))?;
            if stock_files.get(path) == Some(target) {
                // Complete interrupted installs before stock can write again.
                regular_file(&parent, name, MAX_PAGE_BYTES)?.sync_all()?;
                parent.sync_all()?;
                continue;
            }
            let bytes = read_page(&observed.editor, &observed.record.editor, path)?
                .ok_or_else(|| invalid("missing retained editor page"))?;
            let page = path.file_stem().and_then(OsStr::to_str).unwrap_or_default();
            let preflight = || {
                let matches_editor = scan_document(&editor, &id)? == editor_head;
                let matches_stock = read_page(&stock, &observed.record.stock, path)
                    .is_ok_and(|page| page.is_some())
                    && catalogue.iter().all(|name| {
                        catalogue_file(&observed.record.stock, &stock.file, Path::new(name))
                            .is_ok_and(|entry| entry.is_some())
                    });
                check_directory_path(&parent, &stock.path.join(&id))?;
                check_session()?;
                Ok(matches_editor && matches_stock
                    && same_page_ancestry(&observed.editor, &editor, &stock, &id, page))
            };
            if !install_stock_file(&journal.file, &journal_fd, &parent, name, &bytes, preflight)? {
                eprintln!("stock broker: retained migration diverged for {id}");
                held = true;
                continue 'documents;
            }
            parent.sync_all()?;
        }
        if scan_document(&stock, &id)? != after {
            return Err(invalid("stock document changed while recording install"));
        }
        stock.check_path()?;
        journal.check_path()?;
        crate::store::atomic_write_durable(&receipt_path, &receipt)?;
    }
    if !held {
        crate::store::atomic_write_durable(&journal_fd.join(done), b"1")?;
    }
    Ok(())
}

/// Local proof for the first online worker. An interrupted first start still
/// requires the approved stock working copy on retry.
pub(crate) struct CloudAdmission {
    editor: CaptureDirectory,
    stock: CaptureDirectory,
    journal: CaptureDirectory,
    marker: String,
    expected: Option<Inventory>,
}

impl CloudAdmission {
    fn verify_paths(&self) -> io::Result<()> {
        self.editor.check_path()?;
        self.stock.check_path()?;
        self.journal.check_path()
    }

    fn marker(&self) -> io::Result<Option<Vec<u8>>> {
        match read_small(&self.journal.file, OsStr::new(&self.marker), 16) {
            Ok(value) => Ok(Some(value)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn save(&self, value: &[u8]) -> io::Result<()> {
        let directory = PathBuf::from(format!("/proc/self/fd/{}", self.journal.file.as_raw_fd()));
        crate::store::atomic_write_durable(&directory.join(&self.marker), value)
    }

    pub(crate) fn is_online(&self) -> io::Result<bool> {
        self.verify_paths()?;
        Ok(self.marker()?.as_deref() == Some(b"online"))
    }

    pub(crate) fn begin(&self) -> io::Result<()> {
        self.verify_paths()?;
        let _lock = InboxLock::take(&self.journal.file)?;
        match self.marker()?.as_deref() {
            Some(b"online") => return Ok(()),
            None | Some(b"activating") => (),
            _ => return Err(invalid("invalid stock cloud admission record")),
        }
        let Some(stock) = &self.expected else {
            return Err(invalid("stock cloud admission record disappeared"));
        };
        if scan(&self.stock, None)? != *stock {
            return Err(invalid("stock working copy changed since the cloud archive"));
        }
        self.verify_paths()?;
        self.save(b"activating")
    }

    pub(crate) fn online(&self) -> io::Result<()> {
        self.verify_paths()?;
        let _lock = InboxLock::take(&self.journal.file)?;
        match self.marker()?.as_deref() {
            Some(b"online") => Ok(()),
            Some(b"activating") => self.save(b"online"),
            _ => Err(invalid("stock cloud activation was not prepared")),
        }
    }
}

/// Verify both archives before launching stock with its normal network.
pub(crate) fn admit_stock_cloud(
    migration: &StockMigration,
    editor: (&Path, &File),
    stock: (&Path, &File),
    journal: &Path,
    approval: &str,
    check_session: impl Fn() -> io::Result<()>,
) -> io::Result<CloudAdmission> {
    if !is_digest(approval) {
        return Err(invalid("invalid stock cloud approval identity"));
    }
    let base = Archive::open(&migration.base, editor.0, Some(&migration.base_sha256))?;
    let observed = Archive::open(&migration.observed, editor.0, Some(&migration.observed_sha256))?;
    let journal = CaptureDirectory::open(journal)?;
    let copy = |(path, file): (&Path, &File)| -> io::Result<CaptureDirectory> {
        Ok(CaptureDirectory { path: path.to_owned(), file: file.try_clone()? })
    };
    let editor = copy(editor)?;
    let stock = copy(stock)?;
    check_roots(&[&stock, &base.root, &observed.root, &journal], &editor.path)?;
    require_private(&journal.file, "stock cloud journal must be private")?;
    let root_id = |root: &CaptureDirectory| -> io::Result<(u64, u64)> {
        let info = root.file.metadata()?;
        Ok((info.dev(), info.ino()))
    };
    let plan_id = format!("{}-{}", migration.base_sha256, migration.observed_sha256);
    let identity = sha256_hex(&serde_json::to_vec(&(approval, &plan_id, root_id(&editor)?, root_id(&stock)?))?);
    let marker = format!("cloud-{identity}");
    let mut admission = CloudAdmission { editor, stock, journal, marker, expected: None };
    admission.verify_paths()?;
    check_session()?;
    match admission.marker()?.as_deref() {
        Some(b"online") => return Ok(admission),
        None | Some(b"activating") => (),
        _ => return Err(invalid("invalid stock cloud admission record")),
    }
    // Divergent editor versions stay in the editor library and backup.
    // Stock sees its archived generation plus proven page installs.
    let (transfers, _) = plan(&base, &observed)?;
    let mut expected_stock = observed.record.stock.clone();
    for (id, transfer) in transfers {
        let Some(install) = planned_install(transfer, &observed.record) else { continue };
        let receipt = serde_json::to_vec(&install)?;
        let name = format!("installed-{plan_id}-{id}");
        if read_small(&admission.journal.file, OsStr::new(&name), MANIFEST_LIMIT)? != receipt {
            return Err(invalid("stock cloud migration install differs from its archive"));
        }
        for (path, _, target) in install.pages() {
            expected_stock.insert(path.clone(), target.clone());
        }
    }
    admission.expected = Some(expected_stock);
    Ok(admission)
}

fn document_files(inventory: &Inventory, id: &str) -> Inventory {
    inventory
        .iter()
        .filter(|(path, _)| belongs(path, id))
        .map(|(path, entry)| (path.clone(), entry.clone()))
        .collect()
}

fn scan_document(root: &CaptureDirectory, id: &str) -> io::Result<Inventory> {
    let mut files = BTreeMap::new();
    scan_directory(
        &root.file,
        &root.path,
        Path::new(""),
        None,
        &mut files,
        Some(id),
    )?;
    root.check_path()?;
    Ok(files)
}

pub(crate) fn install_stock_file(
    journal: &File,
    journal_fd: &Path,
    parent: &File,
    name: &OsStr,
    bytes: &[u8],
    preflight: impl FnOnce() -> io::Result<bool>,
) -> io::Result<bool> {
    if free_bytes(journal)?.saturating_sub(STOCK_FREE_RESERVE) < bytes.len() as u64 {
        return Err(io::Error::from_raw_os_error(libc::ENOSPC));
    }
    let mut temp = tempfile::Builder::new()
        .prefix(".install-")
        .tempfile_in(journal_fd)?;
    let original = regular_file(parent, name, MAX_PAGE_BYTES)?.metadata()?;
    let stamp = FileStamp::from_metadata(&original);
    temp.as_file().set_permissions(original.permissions())?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    if !preflight()?
        || FileStamp::from_metadata(&regular_file(parent, name, MAX_PAGE_BYTES)?.metadata()?)
            != stamp
    {
        return Ok(false);
    }
    temp.persist(PathBuf::from(format!("/proc/self/fd/{}", parent.as_raw_fd())).join(name))
        .map_err(|error| error.error)?;
    journal.sync_all()?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::DirBuilderExt;

    #[test]
    fn stock_install_holds_changed_pages_and_recovers_without_replaying() {
        const DOC: &str = "11111111-1111-4111-a111-111111111111";
        const PAGE: &str = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
        const SECOND: &str = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
        // Keep the scene from a real page and add two simple linked lines.
        let mut before = include_bytes!("../../../../../../fixtures/ferrari-bridge-real-page.rm")
            [..424]
            .to_vec();
        let line = |id, left_author, left| {
            let mut body = vec![
                0x1f,
                0,
                11,
                0x2f,
                1,
                id,
                0x3f,
                left_author,
                left,
                0x4f,
                0,
                0,
                0x54,
                0,
                0,
                0,
                0,
                0x6c,
                47,
                0,
                0,
                0,
                3,
                0x14,
                0,
                0,
                0,
                0,
                0x24,
                0,
                0,
                0,
                0,
                0x38,
            ];
            body.extend([0; 8]);
            body.extend([0x44, 0, 0, 0, 0, 0x5c, 14, 0, 0, 0]);
            body.extend([0; 14]);
            body.extend([0x6f, 1, id]);
            let mut block = (body.len() as u32).to_le_bytes().to_vec();
            block.extend([0, 2, 2, 5]);
            block.extend(body);
            block
        };
        before.extend(line(14, 0, 0));
        let mut after = before.clone();
        after.extend(line(15, 1, 14));
        assert!(retains_page(&before, &after));

        let scratch = tempfile::tempdir().unwrap();
        let root = scratch.path().canonicalize().unwrap();
        let path = Path::new(DOC).join(format!("{PAGE}.rm"));
        let second = Path::new(DOC).join(format!("{SECOND}.rm"));
        let library = |name: &str| {
            let root = root.join(name);
            fs::create_dir(&root).unwrap();
            fs::create_dir(root.join(DOC)).unwrap();
            fs::write(
                root.join(format!("{DOC}.metadata")),
                br#"{"type":"DocumentType","parent":"","lastModified":"1"}"#,
            )
            .unwrap();
            fs::write(
                root.join(format!("{DOC}.content")),
                format!(r#"{{"fileType":"notebook","pages":["{PAGE}","{SECOND}"]}}"#),
            )
            .unwrap();
            fs::write(root.join(&path), &before).unwrap();
            fs::write(root.join(&second), &before).unwrap();
            fs::write(root.join(".tree"), b"stock index").unwrap();
            root
        };
        let editor = library("editor");
        let stock = library("stock");
        let archives = root.join("archives");
        let journal = root.join("journal");
        for directory in [&archives, &journal] {
            fs::DirBuilder::new().mode(0o700).create(directory).unwrap();
        }
        let base = prepare(&archives, &editor, &stock, &root.join("live"), DOC).unwrap();
        fs::write(editor.join(&path), &after).unwrap();
        fs::write(editor.join(&second), &after).unwrap();
        fs::write(
            editor.join(format!("{DOC}.metadata")),
            br#"{"type":"DocumentType","parent":"","lastModified":"2"}"#,
        )
        .unwrap();
        let observed = prepare(&archives, &editor, &stock, &root.join("live"), PAGE).unwrap();
        let migration = StockMigration {
            base: base.directory,
            base_sha256: base.manifest_sha256,
            observed: observed.directory,
            observed_sha256: observed.manifest_sha256,
        };
        let apply = |check_session: &dyn Fn() -> io::Result<()>| {
            apply_to_stock(
                &migration,
                (&editor, &directory(&editor).unwrap()),
                (&stock, &directory(&stock).unwrap()),
                &journal,
                check_session,
            )
            .unwrap()
        };

        let installed = stock.join(path);
        let original_digest = sha256_hex(&before);
        let active = || Ok(());
        let sidecar = editor.join(DOC).join(format!("{PAGE}.rm.remote"));
        fs::write(&sidecar, b"pending editor replacement").unwrap();
        apply(&active);
        assert_eq!(fs::read(&installed).unwrap(), before);
        fs::remove_file(sidecar).unwrap();
        apply(&|| fs::write(&installed, b"independent stock head"));
        assert_eq!(fs::read(&installed).unwrap(), b"independent stock head");
        assert_eq!(fs::read(stock.join(&second)).unwrap(), before);
        fs::write(&installed, before).unwrap();
        fs::write(stock.join(&second), &after).unwrap();
        apply(&active);
        assert_eq!(fs::read(&installed).unwrap(), after);
        assert_eq!(fs::read(stock.join(&second)).unwrap(), after);
        assert_eq!(fs::read(stock.join(".tree")).unwrap(), b"stock index");
        assert_eq!(
            fs::read(stock.join(format!("{DOC}.metadata"))).unwrap(),
            br#"{"type":"DocumentType","parent":"","lastModified":"1"}"#
        );
        let seed = recovery_seed(&migration, &journal, "fixture").unwrap();
        let scope = sha256_hex(b"root");
        assert!(!seed.suppresses(&format!("{DOC}.{PAGE}.{original_digest}.{scope}")));
        assert!(seed.suppresses(&format!("{DOC}.{PAGE}.{}.{scope}", sha256_hex(&after))));
        assert!(seed.suppresses(&format!("{DOC}.{SECOND}.{}.{scope}", sha256_hex(&after))));
        let receipt = fs::read_dir(&journal)
            .unwrap()
            .map(Result::unwrap)
            .find(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("installed-")
            })
            .unwrap();
        let saved: InstallReceipt = serde_json::from_slice(&fs::read(receipt.path()).unwrap()).unwrap();
        assert_eq!(saved.pages().len(), 2);
        let legacy = serde_json::to_vec(&saved.pages()[0]).unwrap();
        let replayed: InstallReceipt = serde_json::from_slice(&legacy).unwrap();
        assert!(replayed.pages() == &saved.pages()[..1]);
        fs::remove_file(receipt.path()).unwrap();
        fs::remove_file(journal.join(format!(
            "complete-v2-{}-{}",
            migration.base_sha256, migration.observed_sha256
        )))
        .unwrap();
        apply(&active);
        assert!(receipt.path().is_file());
        let admit = |approval: &str| {
            admit_stock_cloud(
                &migration,
                (&editor, &directory(&editor).unwrap()),
                (&stock, &directory(&stock).unwrap()),
                &journal,
                approval,
                active,
            ).unwrap()
        };
        let approval = sha256_hex(b"approved archive and account");
        let admission = admit(&approval);
        assert!(admission.marker().unwrap().is_none());
        let unrelated = stock.join("unarchived");
        fs::write(&unrelated, b"not in the working copy").unwrap();
        assert!(admission.begin().is_err());
        fs::remove_file(&unrelated).unwrap();
        admission.begin().unwrap();
        assert_eq!(admission.marker().unwrap().as_deref(), Some(&b"activating"[..]));
        assert!(!admission.is_online().unwrap());
        fs::write(&unrelated, b"stock wrote while activation was in doubt").unwrap();
        assert!(admit(&approval).begin().is_err());
        fs::remove_file(&unrelated).unwrap();
        admission.online().unwrap();
        let resumed = admit(&approval);
        assert!(resumed.is_online().unwrap());
        assert!(resumed.begin().is_ok());
        fs::write(&installed, b"newer stock head").unwrap();
        apply(&active);
        assert_eq!(fs::read(installed).unwrap(), b"newer stock head");
    }
}
