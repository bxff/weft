//! Derive a new, sealed pair of working copies from independently retained heads.

use super::*;

mod catalogue;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) mod stock_apply;

const RECEIPT: &str = "reconciliation.json";
const NATIVE_HEADER: &[u8] = b"reMarkable .lines file, version=6          ";

struct Archive {
    root: CaptureDirectory,
    editor: CaptureDirectory,
    stock: CaptureDirectory,
    record: Migration,
    sha256: String,
}

impl Archive {
    fn open(root: &Path, live: &Path, expected: Option<&str>) -> io::Result<Self> {
        Self::verify(CaptureDirectory::open(root)?, live, expected)
    }

    fn verify(root: CaptureDirectory, live: &Path, expected: Option<&str>) -> io::Result<Self> {
        let encoded = read_small(&root.file, OsStr::new(MANIFEST), MANIFEST_LIMIT)?;
        let sha256 = sha256_hex(&encoded);
        if expected.is_some_and(|expected| sha256 != expected) {
            return Err(invalid("migration receipt digest does not match"));
        }
        let editor = retained_side(&root.file, &root.path, "editor")?;
        let stock = retained_side(&root.file, &root.path, "stock")?;
        check_roots(&[&editor, &stock], live)?;
        let record = build(
            scan(&editor, None)?,
            scan(&stock, None)?,
            &editor.path,
            &stock.path,
        )?;
        if serde_json::to_vec(&record)? != encoded {
            return Err(invalid("migration archive does not match its receipt"));
        }
        root.check_path()?;
        Ok(Self {
            root,
            editor,
            stock,
            record,
            sha256,
        })
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum Direction {
    ToEditor,
    ToStock,
}

#[derive(Serialize)]
struct Transfer {
    direction: Direction,
    paths: Vec<PathBuf>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Reconciliation {
    version: u8,
    base_sha256: String,
    observed_sha256: String,
    manifest_sha256: String,
    transfers: BTreeMap<String, Transfer>,
    #[serde(skip_serializing_if = "catalogue::Changes::is_empty")]
    catalogue: catalogue::Changes,
    held: BTreeSet<String>,
}

enum Replacement<'a> {
    Copy(&'a Entry),
    Metadata { bytes: Vec<u8>, entry: Entry },
}

impl Replacement<'_> {
    fn entry(&self) -> &Entry {
        match self {
            Self::Copy(entry) => entry,
            Self::Metadata { entry, .. } => entry,
        }
    }
}

pub(crate) fn reconcile(
    output: &Path,
    base: (&Path, &str),
    observed: (&Path, &str),
    live: &Path,
    id: &str,
) -> io::Result<(PathBuf, Reconciliation)> {
    if !crate::stock_intake::uuid(id) || !is_digest(base.1) || !is_digest(observed.1) {
        return Err(invalid(
            "expected a reconciliation UUID and both migration receipt digests",
        ));
    }
    let output = CaptureDirectory::open(output)?;
    let base = Archive::open(base.0, live, Some(base.1))?;
    let observed = Archive::open(observed.0, live, Some(observed.1))?;
    let verify_roots = || check_roots(&[&output, &base.root, &observed.root], live);
    verify_roots()?;
    require_private(&output.file, "reconciliation storage must be private")?;
    let _lock = InboxLock::take(&output.file)?;
    let name = format!("reconciled-{id}");
    let path = output.path.join(&name);
    let published = optional_directory(&output.file, OsStr::new(&name))?;
    let receipt = published
        .as_ref()
        .map(|file| read_small(file, OsStr::new(RECEIPT), MANIFEST_LIMIT))
        .transpose()?;
    let version = if let Some(receipt) = &receipt {
        match serde_json::from_slice::<serde_json::Value>(receipt)?["version"].as_u64() {
            Some(1) => 1,
            Some(2) => 2,
            _ => return Err(invalid("unsupported reconciliation receipt version")),
        }
    } else {
        2
    };
    let (transfers, mut held) = plan(&base, &observed)?;
    let catalogue = if version == 1 {
        catalogue::Changes::default()
    } else {
        catalogue::plan(&base, &observed)?
    };
    let mut journal = Reconciliation {
        version,
        base_sha256: base.sha256,
        observed_sha256: observed.sha256.clone(),
        manifest_sha256: String::new(),
        transfers,
        catalogue,
        held: BTreeSet::new(),
    };
    let mut expected_editor = BTreeMap::new();
    let mut expected_stock = BTreeMap::new();
    for transfer in journal.transfers.values() {
        let (original, expected) = match transfer.direction {
            Direction::ToEditor => (&observed.record.stock, &mut expected_editor),
            Direction::ToStock => (&observed.record.editor, &mut expected_stock),
        };
        for path in &transfer.paths {
            expected.insert(path.clone(), Replacement::Copy(&original[path]));
        }
    }
    let metadata = if version == 1 {
        Vec::new()
    } else {
        journal.catalogue.render(&observed, &mut held)?
    };
    for ((direction, path), bytes) in metadata {
        let expected = match direction {
            Direction::ToEditor => &mut expected_editor,
            Direction::ToStock => &mut expected_stock,
        };
        let entry = Entry::File {
            bytes: bytes.len() as u64,
            sha256: sha256_hex(&bytes),
        };
        if expected
            .insert(path, Replacement::Metadata { bytes, entry })
            .is_some()
        {
            return Err(invalid("overlapping ink and catalogue replacements"));
        }
    }
    journal.held = held;
    if let Some(file) = published {
        let saved = Archive::verify(
            CaptureDirectory {
                path: path.clone(),
                file,
            },
            live,
            None,
        )?;
        verify_results(
            &saved.record.editor,
            &observed.record.editor,
            &expected_editor,
        )?;
        verify_results(&saved.record.stock, &observed.record.stock, &expected_stock)?;
        journal.manifest_sha256 = saved.sha256;
        let expected = serde_json::to_vec(&journal)?;
        if receipt.as_deref() != Some(expected.as_slice())
            || expected != read_small(&saved.root.file, OsStr::new(RECEIPT), MANIFEST_LIMIT)?
        {
            return Err(invalid("reconciliation receipt or inputs changed"));
        }
        saved.root.file.sync_all()?;
        verify_roots()?;
        saved.root.check_path()?;
        output.file.sync_all()?;
        return Ok((path, journal));
    }
    let draft = Draft::create(&output)?;
    if scan(&observed.editor, Some(&draft.editor.file))? != observed.record.editor
        || scan(&observed.stock, Some(&draft.stock.file))? != observed.record.stock
    {
        return Err(invalid("observed archive changed during copy"));
    }
    for (paths, source, destination) in [
        (&expected_editor, &observed.stock, &draft.editor),
        (&expected_stock, &observed.editor, &draft.stock),
    ] {
        for (path, replacement) in paths {
            match replacement {
                Replacement::Copy(entry) => replace_copy(source, destination, path, entry)?,
                Replacement::Metadata { bytes, .. } => {
                    let name = path
                        .file_name()
                        .ok_or_else(|| invalid("missing metadata name"))?;
                    let mut file =
                        open_at(&destination.file, name, libc::O_WRONLY | libc::O_TRUNC)?;
                    file.write_all(bytes)?;
                    file.sync_all()?;
                    destination.file.sync_all()?;
                }
            }
        }
    }
    let editor = scan(&draft.editor, None)?;
    let stock = scan(&draft.stock, None)?;
    verify_results(&editor, &observed.record.editor, &expected_editor)?;
    verify_results(&stock, &observed.record.stock, &expected_stock)?;
    let record = build(editor, stock, &draft.editor.path, &draft.stock.path)?;
    journal.manifest_sha256 = sha256_hex(&write_migration(&draft.file, &record)?);
    write_manifest(&draft.file, RECEIPT, &serde_json::to_vec(&journal)?)?;
    verify_roots()?;
    draft.publish(&output, &name)?;
    Ok((path, journal))
}

fn verify_results(
    result: &Inventory,
    original: &Inventory,
    edited: &BTreeMap<PathBuf, Replacement<'_>>,
) -> io::Result<()> {
    if result.len() != original.len()
        || original.iter().any(|(path, entry)| {
            result.get(path) != Some(edited.get(path).map_or(entry, Replacement::entry))
        })
    {
        return Err(invalid(
            "reconciled bytes do not match the planned transfers",
        ));
    }
    Ok(())
}

fn plan(
    base: &Archive,
    observed: &Archive,
) -> io::Result<(BTreeMap<String, Transfer>, BTreeSet<String>)> {
    let mut transfers = BTreeMap::new();
    let mut held = BTreeSet::new();
    for (id, heads) in &observed.record.documents {
        if heads.equal_local_bytes.is_some() {
            continue;
        }
        let transfer = base.record.documents.get(id).and_then(|base_heads| {
            let baseline = base_heads.equal_local_bytes.as_ref()?;
            let (editor, stock) = heads.editor.as_ref().zip(heads.stock.as_ref())?;
            if editor.disposition != Disposition::Present
                || stock.disposition != Disposition::Present
                || editor.folder
                || stock.folder
            {
                return None;
            }
            if editor.sha256 == *baseline {
                Some((
                    Direction::ToEditor,
                    &observed.stock,
                    &observed.record.stock,
                    &observed.editor,
                ))
            } else if stock.sha256 == *baseline {
                Some((
                    Direction::ToStock,
                    &observed.editor,
                    &observed.record.editor,
                    &observed.stock,
                ))
            } else {
                None
            }
        });
        let accepted = if let Some((direction, source, files, destination)) = transfer {
            changes(
                id,
                &base.editor,
                &base.record.editor,
                source,
                files,
                destination,
            )?
            .map(|paths| Transfer { direction, paths })
        } else {
            None
        };
        if let Some(accepted) = accepted {
            transfers.insert(id.clone(), accepted);
        } else {
            held.insert(id.clone());
        }
    }
    for id in base.record.documents.keys() {
        if !observed.record.documents.contains_key(id) {
            held.insert(id.clone());
        }
    }
    Ok((transfers, held))
}

pub(super) fn belongs(path: &Path, id: &str) -> bool {
    let first = path
        .iter()
        .next()
        .and_then(OsStr::to_str)
        .unwrap_or_default();
    let (name, suffix) = first.split_once('.').unwrap_or((first, ""));
    name == id && suffix != "thumbnails"
}

fn changes(
    id: &str,
    base_root: &CaptureDirectory,
    base: &Inventory,
    source: &CaptureDirectory,
    files: &Inventory,
    destination: &CaptureDirectory,
) -> io::Result<Option<Vec<PathBuf>>> {
    let paths: BTreeSet<_> = base
        .keys()
        .chain(files.keys())
        .filter(|path| belongs(path, id) && base.get(*path) != files.get(*path))
        .collect();
    let metadata = PathBuf::from(format!("{id}.metadata"));
    let mut pages = 0;
    for path in &paths {
        if *path == &metadata {
            let before = catalogue_file(base, &base_root.file, &metadata)?;
            let after = catalogue_file(files, &source.file, &metadata)?;
            if !before.zip(after).is_some_and(|(a, b)| same_metadata(a, b)) {
                return Ok(None);
            }
            continue;
        }
        let Some(page) = path
            .file_stem()
            .and_then(OsStr::to_str)
            .filter(|id| crate::stock_intake::uuid(id))
        else {
            return Ok(None);
        };
        if path.parent() != Some(Path::new(id))
            || path.extension() != Some(OsStr::new("rm"))
            || !same_page_ancestry(base_root, source, destination, id, page)
            || [base, files].iter().any(|files| {
                files.contains_key(&Path::new(id).join(page))
                    || files.contains_key(&Path::new(id).join(format!("{page}.rm.remote")))
                    || files.contains_key(&Path::new(id).join(format!("{page}.rm.tmp")))
            })
        {
            return Ok(None);
        }
        let (Some(before), Some(after)) = (
            read_page(base_root, base, path)?,
            read_page(source, files, path)?,
        ) else {
            return Ok(None);
        };
        if !retains_page(&before, &after) {
            return Ok(None);
        }
        pages += 1;
    }
    Ok((pages > 0).then(|| paths.into_iter().cloned().collect()))
}

fn same_page_ancestry(
    base: &CaptureDirectory,
    source: &CaptureDirectory,
    destination: &CaptureDirectory,
    id: &str,
    page: &str,
) -> bool {
    use crate::stock_observer::page_ancestry;
    let Some(prior) = page_ancestry(&base.path, id, page) else {
        return false;
    };
    [source, destination]
        .iter()
        .all(|root| page_ancestry(&root.path, id, page).as_ref() == Some(&prior))
}

fn same_metadata(mut before: serde_json::Value, mut after: serde_json::Value) -> bool {
    let (Some(a), Some(b)) = (before.as_object_mut(), after.as_object_mut()) else {
        return false;
    };
    for name in ["lastModified", "lastOpened"] {
        let old = a.remove(name);
        let new = b.remove(name);
        if old == new {
            continue;
        }
        let increasing = match (old, new) {
            (Some(serde_json::Value::String(a)), Some(serde_json::Value::String(b))) => a
                .parse::<u64>()
                .ok()
                .zip(b.parse::<u64>().ok())
                .is_some_and(|(a, b)| a < b),
            (Some(serde_json::Value::Number(a)), Some(serde_json::Value::Number(b))) => {
                a.as_u64().zip(b.as_u64()).is_some_and(|(a, b)| a < b)
            }
            _ => false,
        };
        if !increasing {
            return false;
        }
    }
    a == b
}

fn open_parent(root: &CaptureDirectory, path: &Path) -> io::Result<File> {
    let parent = path
        .parent()
        .ok_or_else(|| invalid("missing document path"))?;
    if parent.as_os_str().is_empty() {
        return root.file.try_clone();
    }
    optional_directory(&root.file, parent.as_os_str())?
        .ok_or_else(|| invalid("missing document directory"))
}

fn read_page(
    root: &CaptureDirectory,
    files: &Inventory,
    path: &Path,
) -> io::Result<Option<Vec<u8>>> {
    let Some(Entry::File { bytes, sha256 }) = files
        .get(path)
        .filter(|entry| matches!(entry, Entry::File { bytes, .. } if *bytes <= MAX_PAGE_BYTES))
    else {
        return Ok(None);
    };
    let name = path
        .file_name()
        .ok_or_else(|| invalid("missing page name"))?;
    let body = read_small(&open_parent(root, path)?, name, *bytes)?;
    if body.len() as u64 != *bytes || sha256_hex(&body) != *sha256 {
        return Err(invalid("retained page changed"));
    }
    Ok(Some(body))
}

fn replace_copy(
    source: &CaptureDirectory,
    destination: &CaptureDirectory,
    path: &Path,
    entry: &Entry,
) -> io::Result<()> {
    let Entry::File { bytes, sha256 } = entry else {
        return Err(invalid("expected a file replacement"));
    };
    let name = path
        .file_name()
        .ok_or_else(|| invalid("missing replacement name"))?;
    let from = open_parent(source, path)?;
    let to = open_parent(destination, path)?;
    let input = regular_file(&from, name, *bytes)?;
    // Only modifies the private unpublished copy. A failed write never
    // replaces either frozen input or any previously published result.
    let mut output = open_at(&to, name, libc::O_WRONLY | libc::O_TRUNC)?;
    if hash_payload(&input, *bytes, false, Some(&mut output))? != *sha256 {
        return Err(invalid("replacement bytes changed during copy"));
    }
    output.sync_all()?;
    to.sync_all()
}

// Only accept new live line records appended to a byte-identical scene. In
// particular this cannot infer that a missing stroke was deliberately erased.
fn retains_page(before: &[u8], after: &[u8]) -> bool {
    use crate::stock_observer::ordinary_discovery_page;
    if !ordinary_discovery_page(before) || !ordinary_discovery_page(after) {
        return false;
    }
    let Some(added) = after.strip_prefix(before).filter(|added| !added.is_empty()) else {
        return false;
    };
    let mut ids = BTreeSet::new();
    let mut frontiers = BTreeMap::new();
    let mut ambiguous = BTreeSet::new();
    let mut authors = BTreeSet::new();
    let baseline = before.strip_prefix(NATIVE_HEADER).unwrap_or_default();
    if !each_block(baseline, |kind, version, mut block| {
        if kind == 4 || kind == 5 {
            let Some((parent, id)) = scene_ids(&mut block) else {
                return false;
            };
            if !ids.insert(id) {
                return false;
            }
            if kind == 5 {
                let previous = frontiers.insert(parent, id).unwrap_or((0, 0));
                if read_id(&mut block, 0x3f) != Some(previous)
                    || read_id(&mut block, 0x4f) != Some((0, 0))
                    || live_line(block, version).is_none()
                {
                    ambiguous.insert(parent);
                }
                authors.insert(id.0);
            } else {
                ambiguous.insert(parent);
            }
        }
        true
    }) {
        return false;
    }
    let mut clock = ids.iter().map(|id| id.1).max().unwrap_or(0);
    each_block(added, |kind, version, mut block| {
        if kind != 5 {
            return false;
        }
        let Some((parent, id)) = scene_ids(&mut block) else {
            return false;
        };
        let Some(left) = read_id(&mut block, 0x3f) else {
            return false;
        };
        let Some(right) = read_id(&mut block, 0x4f) else {
            return false;
        };
        if right != (0, 0)
            || frontiers.get(&parent) != Some(&left)
            || ambiguous.contains(&parent)
            || !authors.contains(&id.0)
            || id.0 == 0
            || id.1 <= clock
            || !ids.insert(id)
            || live_line(block, version) != Some(id)
        {
            return false;
        }
        frontiers.insert(parent, id);
        clock = id.1;
        true
    })
}

fn each_block(mut bytes: &[u8], mut check: impl FnMut(u8, u8, &[u8]) -> bool) -> bool {
    while !bytes.is_empty() {
        let Some(header) = bytes.get(..8) else {
            return false;
        };
        let len = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
        let Some((block, rest)) = bytes[8..].split_at_checked(len) else {
            return false;
        };
        if !check(header[7], header[6], block) {
            return false;
        }
        bytes = rest;
    }
    true
}

fn live_line(block: &[u8], version: u8) -> Option<SceneId> {
    let stroke = block.strip_prefix(&[0x54, 0, 0, 0, 0, 0x6c])?;
    let (size, body) = stroke.split_at_checked(4)?;
    if u32::from_le_bytes(size.try_into().unwrap()) as usize != body.len() {
        return None;
    }
    let (style, points) = body.strip_prefix(&[3])?.split_at_checked(24)?;
    let tool = u32::from_le_bytes(style[1..5].try_into().unwrap());
    let color = u32::from_le_bytes(style[6..10].try_into().unwrap());
    if style[0] != 0x14
        || style[5] != 0x24
        || style[10] != 0x38
        || style[19] != 0x44
        || !matches!(tool, 0..=5 | 7 | 12..=18 | 21 | 23)
        || color > 13
        || !f64::from_le_bytes(style[11..19].try_into().unwrap()).is_finite()
        || !f32::from_le_bytes(style[20..24].try_into().unwrap()).is_finite()
    {
        return None;
    }
    let (size, data) = points.strip_prefix(&[0x5c])?.split_at_checked(4)?;
    let (samples, mut tail) =
        data.split_at_checked(u32::from_le_bytes(size.try_into().unwrap()) as usize)?;
    let (stride, floats) = match version {
        1 => (24, 24),
        2 => (14, 8),
        _ => return None,
    };
    if samples.is_empty()
        || samples.len() % stride != 0
        || !samples.chunks_exact(stride).all(|sample| {
            sample[..floats]
                .chunks_exact(4)
                .all(|value| f32::from_le_bytes(value.try_into().unwrap()).is_finite())
        })
    {
        return None;
    }
    let timestamp = read_id(&mut tail, 0x6f)?;
    tail.is_empty().then_some(timestamp)
}

type SceneId = (u8, u64);

fn scene_ids(block: &mut &[u8]) -> Option<(SceneId, SceneId)> {
    Some((read_id(block, 0x1f)?, read_id(block, 0x2f)?))
}

fn read_id(block: &mut &[u8], tag: u8) -> Option<SceneId> {
    let part1 = *block.get(1)?;
    if block[0] != tag {
        return None;
    }
    *block = &block[2..];
    let mut counter = 0;
    for shift in (0..49).step_by(7) {
        let (byte, rest) = block.split_first()?;
        *block = rest;
        counter |= u64::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return (counter < 1 << 48).then_some((part1, counter));
        }
    }
    None
}
