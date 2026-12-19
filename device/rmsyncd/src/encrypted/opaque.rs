//! Preserve native data we cannot interpret. A digest is the logical key,
//! never a name to install. Every original relative path stays encrypted
//! with its content. The enclosing save provides provenance and the basis.
use super::*;
use crate::native_capture::{directory, optional_directory};
use crate::store::sha256_hex;
use sha2::{Digest, Sha256};

const PREFIX: &str = "native/";
const MAX_DEPTH: usize = 16;
const MAX_NAME: usize = 4096;
// Version, name length, content digest, UTF-8 relative name, original bytes.
const HEADER: usize = 1 + 4 + 32;

pub(super) fn key(name: &str) -> String {
    format!("{PREFIX}{}", sha256_hex(name.as_bytes()))
}

pub(super) fn opaque(key: &str) -> bool {
    key.starts_with(PREFIX)
}

// Only the shared codec can interpret a legacy or future page. A version
// header is sufficient to capture it verbatim, never to install it.
pub(super) fn versioned_page(bytes: &[u8]) -> bool {
    weft_revisions::codec::page_version(bytes).is_some_and(|version| version != 6)
}

fn valid(name: &str, doc: &str) -> bool {
    name.len() <= MAX_NAME
        && uuid(doc)
        && name
            .strip_prefix(doc)
            .is_some_and(|tail| tail.starts_with('/') || tail.starts_with('.') && tail.len() > 1)
        && name.split('/').count() <= MAX_DEPTH
        && name.split('/').all(|part| {
            !matches!(part, "" | "." | "..")
                && !part.contains(['\0', '\\'])
                && !part.starts_with(".weft-")
        })
}

fn name<'a>(root: &Path, path: &'a Path) -> io::Result<&'a str> {
    path.strip_prefix(root)
        .ok()
        .and_then(Path::to_str)
        .ok_or_else(invalid)
}

// Keep the name in the directory cache. Its payload can change in place
// without changing the directory generation.
pub(super) fn local_metadata(
    root: &Path,
    doc: &str,
    path: &Path,
    has_epub: bool,
) -> io::Result<bool> {
    use weft_revisions::catalogue::{
        epub_index, local_payload, MAX_EPUB_INDEX_BYTES, MAX_LOCAL_METADATA_BYTES,
    };
    if !uuid(doc) {
        return Ok(false);
    }
    let (limit, recognized): (_, fn(&[u8]) -> bool) = match name(root, path)?.strip_prefix(doc) {
        Some(".local") => (MAX_LOCAL_METADATA_BYTES, local_payload),
        Some(".epubindex") if has_epub => (MAX_EPUB_INDEX_BYTES, epub_index),
        _ => return Ok(false),
    };
    let meta = path.symlink_metadata()?;
    if !meta.is_file() || meta.len() > limit {
        return Ok(false);
    }
    let stamp = FileStamp::from_metadata(&meta).ok_or_else(invalid)?;
    let file = regular_file(
        &directory(root)?,
        path.file_name().ok_or_else(invalid)?,
        limit,
    )?;
    Ok(recognized(&crate::store::read_stable(
        &file,
        limit,
        Some(&stamp),
    )?))
}

pub(super) fn include(files: &mut Files, root: &Path, doc: &str, path: PathBuf) -> io::Result<()> {
    let relative = name(root, &path)?;
    if !valid(relative, doc) {
        return Err(invalid());
    }
    let stat = path.symlink_metadata()?;
    if stat.is_dir() {
        for child in fs::read_dir(path)? {
            include(files, root, doc, child?.path())?;
        }
        return Ok(());
    }
    if !stat.is_file() {
        return Err(invalid());
    }
    if stat.len() > MAX_PAGE_BYTES.saturating_sub((HEADER + relative.len()) as u64) {
        return Err(io::ErrorKind::FileTooLarge.into());
    }
    let native = key(relative);
    if files.contains_key(&native) {
        return Err(invalid());
    }
    add(files, native, path)
}

pub(super) fn read(root: &Path, id: &str, path: &Path, stamp: &FileStamp) -> io::Result<Vec<u8>> {
    let relative = name(root, path)?;
    if key(relative) != id {
        return Err(invalid());
    }
    // Walk the previously inventoried name from a trusted directory fd.
    // A link substituted at any depth must not expose another document.
    let mut dir = directory(root)?;
    let mut parts = relative.split('/').peekable();
    while let Some(part) = parts.next() {
        if parts.peek().is_some() {
            dir = optional_directory(&dir, part.as_ref())?.ok_or_else(invalid)?;
            continue;
        }
        let file = regular_file(&dir, part.as_ref(), MAX_PAGE_BYTES)?;
        let bytes = crate::store::read_stable(&file, MAX_PAGE_BYTES, Some(stamp))?;
        let mut value = Vec::with_capacity(HEADER + relative.len() + bytes.len());
        value.push(1);
        value.extend((relative.len() as u32).to_le_bytes());
        value.extend(Sha256::digest(&bytes));
        value.extend(relative.as_bytes());
        value.extend(bytes);
        return Ok(value);
    }
    Err(invalid())
}

pub(super) fn validate<'a>(id: &str, doc: &str, value: &'a [u8]) -> io::Result<&'a [u8]> {
    let (header, rest) = value.split_first_chunk::<HEADER>().ok_or_else(invalid)?;
    let length = u32::from_le_bytes(header[1..5].try_into().unwrap()) as usize;
    let (name, payload) = rest.split_at_checked(length).ok_or_else(invalid)?;
    let relative = std::str::from_utf8(name).map_err(|_| invalid())?;
    if header[0] != 1
        || value.len() as u64 > MAX_PAGE_BYTES
        || !valid(relative, doc)
        || key(relative) != id
        || header[5..] != Sha256::digest(payload)[..]
    {
        return Err(invalid());
    }
    Ok(payload)
}

// A combined notebook has no native page filenames. Only its complete,
// ordered catalogue can bind the indexed v5 pages to document page IDs.
// Never fill gaps in a partly converted book from an older .lines file.
pub(super) fn combined(
    root: &Path,
    doc: &str,
    files: &Files,
    content: &serde_json::Value,
) -> io::Result<BTreeMap<String, Vec<u8>>> {
    use weft_revisions::{catalogue, codec};
    let mut pages = BTreeMap::new();
    let id = key(&format!("{doc}.lines"));
    let Some((path, stamp)) = files.get(&id) else {
        return Ok(pages);
    };
    if catalogue::document_kind(content) != Some("notebook")
        || files.keys().any(|k| k.ends_with("/ink"))
    {
        return Ok(pages);
    }
    let order = catalogue::document_order(content).ok_or_else(invalid)?;
    let value = read(root, &id, path, stamp)?;
    let originals = codec::split_lines(validate(&id, doc, &value)?).map_err(io::Error::other)?;
    if originals.len() != order.len() || order.is_empty() {
        return Err(invalid());
    }
    for (page, bytes) in order.into_iter().zip(originals) {
        if !uuid(&page)
            || codec::page_version(&bytes) != Some(5)
            || bytes.len() as u64 > MAX_PAGE_BYTES
            || pages.insert(format!("{page}/ink"), bytes).is_some()
        {
            return Err(invalid());
        }
    }
    Ok(pages)
}

#[cfg(test)]
mod tests;
