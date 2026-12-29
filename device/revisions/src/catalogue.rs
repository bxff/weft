//! The tablet and browser must agree which pages a v2 notebook contains.
mod create;
pub use create::*;
#[cfg(unix)]
mod legacy;
#[cfg(unix)]
pub use legacy::legacy_blank_layout;

use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const MAX_PAGES: usize = 4096;
pub const MAX_ASSET_BYTES: u64 = 20 * 1024 * 1024;

/// Image asset filenames: tight allow-list, no traversal.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn valid_asset_filename(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    if !matches!(ext, "png" | "jpg" | "jpeg") {
        return false;
    }
    !stem.is_empty()
        && stem.len() <= 64
        && stem
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn valid_image(file: &str, bytes: &[u8]) -> bool {
    let image = if file.ends_with(".png") {
        bytes.len() > 45
            && bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
            && bytes[16..20] != [0; 4]
            && bytes[20..24] != [0; 4]
            && bytes.ends_with(b"\0\0\0\0IEND\xae\x42\x60\x82")
    } else {
        bytes.len() > 16 && bytes.starts_with(&[0xff, 0xd8, 0xff]) && bytes.ends_with(&[0xff, 0xd9])
    };
    valid_asset_filename(file) && bytes.len() as u64 <= MAX_ASSET_BYTES && image
}

/// xochitl keeps the local content format marker next to the document.
/// Older Weft builds captured it as an unknown sibling. Only recognize
/// the exact supported schema. Preserve future fields as opaque evidence.
pub const MAX_LOCAL_METADATA_BYTES: u64 = 4096;

pub fn local_payload(bytes: &[u8]) -> bool {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Local {
        #[serde(rename = "contentFormatVersion")]
        version: u32,
    }
    bytes.len() as u64 <= MAX_LOCAL_METADATA_BYTES
        && bytes.trim_ascii_start().starts_with(b"{")
        && serde_json::from_slice::<Local>(bytes).is_ok_and(|s| s.version <= i32::MAX as u32)
}

// A lock in an old encrypted observation is not an instruction to
// acquire a lock on another device. A live path is always handled as busy.
fn archived_lock(bytes: &[u8]) -> bool {
    if bytes.len() > 128 {
        return false;
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let mut lines = text.split('\n');
    let (Some(pid), Some("xochitl"), Some(host), Some(machine), Some(boot), Some(""), None) = (
        lines.next(),
        lines.next(),
        lines.next(),
        lines.next(),
        lines.next(),
        lines.next(),
        lines.next(),
    ) else {
        return false;
    };
    !pid.starts_with('0')
        && pid.bytes().all(|c| c.is_ascii_digit())
        && pid.parse::<i32>().is_ok_and(|n| n > 0)
        && !host.is_empty()
        && host
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'.'))
        && machine.len() == 32
        && machine.bytes().all(|c| c.is_ascii_hexdigit())
        && uuid(boot)
}

// A derived EPUB layout index, written with QDataStream. Version 2
// inserts a QSizeF before the three scale values. Check both tables
// through EOF. A magic string alone cannot identify a disposable index.
// The entire envelope must fit in an inline file (strictly under 32 KiB).
pub const MAX_EPUB_INDEX_BYTES: u64 = (32 << 10) - 1 - 37 - 46;

pub fn epub_index(bytes: &[u8]) -> bool {
    fn word(input: &mut &[u8]) -> Option<u32> {
        let (head, tail) = input.split_first_chunk()?;
        *input = tail;
        Some(u32::from_be_bytes(*head))
    }
    fn string(input: &mut &[u8]) -> Option<()> {
        let size = word(input)?;
        if size == u32::MAX {
            return Some(()); // Qt null string
        }
        let (text, tail) = input.split_at_checked(size as usize)?;
        let units = text.chunks_exact(2);
        if !units.remainder().is_empty()
            || char::decode_utf16(units.map(|u| u16::from_be_bytes([u[0], u[1]])))
                .any(|ch| ch.is_err())
        {
            return None;
        }
        *input = tail;
        Some(())
    }
    fn parse(mut input: &[u8]) -> Option<()> {
        input = input.strip_prefix(b"\x00\x00\x00\x1a\0r\0M\0 \0e\0p\0u\0b\0 \0i\0n\0d\0e\0x")?;
        let fields = match word(&mut input)? {
            1 => 3,
            2 => 5,
            _ => return None,
        };
        for _ in 0..fields {
            let (number, rest) = input.split_first_chunk()?;
            f64::from_be_bytes(*number).is_finite().then_some(())?;
            input = rest;
        }
        i32::try_from(word(&mut input)?).ok()?;
        string(&mut input)?;
        for _ in 0..word(&mut input)? {
            string(&mut input)?;
            string(&mut input)?;
            input = input.get(8..)?;
        }
        for _ in 0..word(&mut input)? {
            string(&mut input)?;
            input = input.get(16..)?;
        }
        input.is_empty().then_some(())
    }
    bytes.len() as u64 <= MAX_EPUB_INDEX_BYTES && parse(bytes).is_some()
}

pub(crate) fn local_keys(doc: &str) -> [String; 4] {
    ["local", "lock", "dirty", "epubindex"].map(|ext| {
        format!(
            "native/{}",
            crate::Vault::id(format!("{doc}.{ext}").as_bytes())
        )
    })
}

/// Verify the path, document, payload and original envelope. Signed
/// assignments stay intact even when the marker is local to one tablet.
pub fn local_metadata(key: &str, bytes: &[u8], doc: &str, has_epub: bool) -> bool {
    use sha2::{Digest, Sha256};
    let Some((header, rest)) = bytes.split_first_chunk::<37>() else {
        return false;
    };
    let length = u32::from_le_bytes(header[1..5].try_into().unwrap()) as usize;
    if header[0] != 1 || !matches!(length, 41 | 42 | 46) || !uuid(doc) {
        return false;
    }
    let Some((path, payload)) = rest.split_at_checked(length) else {
        return false;
    };
    let recognized = match path.strip_prefix(doc.as_bytes()) {
        Some(b".local") => local_payload(payload),
        Some(b".lock") => archived_lock(payload),
        Some(b".dirty") => payload.is_empty(),
        Some(b".epubindex") => has_epub && epub_index(payload),
        _ => false,
    };
    recognized
        && key
            .strip_prefix("native/")
            .is_some_and(|id| id == crate::Vault::id(path))
        && header[5..] == Sha256::digest(payload)[..]
}

// A native photo marker is evidence about one page, never a deletion
// request. The caller must still prove its owner and the absence of a photo.
pub(crate) fn photo_marker<'a>(
    key: &str,
    bytes: &'a [u8],
    doc: &str,
) -> Option<(&'a str, &'a str)> {
    use sha2::{Digest, Sha256};
    // Both spellings occur in signed tablet histories. Neither authorizes
    // removing an image or ignoring a marker with a payload.
    const BASE: usize = 3 * 36 + 2 + ".png".len();
    let (header, path) = bytes.split_first_chunk::<37>()?;
    if header[0] != 1
        || path.len() > BASE + ".tombstone".len()
        || header[1..5] != (path.len() as u32).to_le_bytes()
        || header[5..] != Sha256::digest([])[..]
        || key.strip_prefix("native/")? != crate::Vault::id(path)
    {
        return None;
    }
    let (owner, tail) = std::str::from_utf8(path).ok()?.split_once('/')?;
    let (page, name) = tail
        .strip_suffix(".tombstone")
        .or_else(|| tail.strip_suffix(".deleted"))?
        .split_once('/')?;
    (owner == doc && uuid(owner) && uuid(page) && uuid(name.strip_suffix(".png")?))
        .then_some((page, name))
}

pub(crate) fn unreferenced_photo(page: &str, name: &str, content: &[u8], scene: &[u8]) -> bool {
    document_pages(content).is_ok_and(|pages| pages.iter().any(|p| p == page))
        && crate::ink::framed(scene)
        && crate::ink::images(scene)
            .is_some_and(|images| images.iter().all(|image| !image.eq_ignore_ascii_case(name)))
}

pub(crate) fn local_markers<'a>(
    key: &str,
    doc: &str,
    has_epub: bool,
    entries: impl Iterator<Item = Option<&'a [u8]>>,
) -> bool {
    let mut entries = entries.peekable();
    entries.peek().is_some()
        && entries.all(|bytes| bytes.is_some_and(|b| local_metadata(key, b, doc, has_epub)))
}

pub fn uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

// A page name belongs to the browser's catalogue. Give it a separate
// journal group so restoring ink won't rewind it or block a concurrent rename.
pub fn named_page(key: &str) -> Option<&str> {
    key.strip_prefix("page-")?
        .strip_suffix("/name")
        .filter(|id| uuid(id))
}

// Keep page names, browser shapes and script receipts in the encrypted journal.
// Only native files appear in either tablet library.
pub fn private_file(key: &str) -> bool {
    matches!(key, "origin/point" | "api/text" | "api/pdf")
        || named_page(key).is_some()
        || key.strip_suffix("/overlay").is_some_and(uuid)
}

pub fn position(page: &Value) -> Option<&str> {
    page.pointer("/idx/value")?.as_str().filter(|key| {
        (2..=64).contains(&key.len()) && key.bytes().all(|byte| byte.is_ascii_lowercase())
    })
}

pub fn deleted(page: &Value) -> Option<bool> {
    match page.pointer("/deleted/value").and_then(Value::as_u64) {
        None if page.get("deleted").is_none() => Some(false),
        Some(0) => Some(false),
        Some(1) => Some(true),
        _ => None,
    }
}

// Some old tablet catalogues omit the notebook type or write it as "".
// Never infer it from a source page map. complete() also checks the actual
// backing files and every listed page before a tablet can register the book.
pub fn document_kind(content: &Value) -> Option<&str> {
    match content.as_object()?.get("fileType") {
        Some(value) if value != "" => match value.as_str()? {
            kind @ ("notebook" | "pdf" | "epub") => Some(kind),
            _ => None,
        },
        _ => {
            let cp = &content["cPages"];
            if content
                .get("originalPageCount")
                .is_some_and(|n| n != 0 && n != -1)
                || content.get("redirectionPageMap").is_some_and(|map| {
                    !map.is_null()
                        && map
                            .as_array()
                            .is_none_or(|rows| rows.iter().any(|i| i != -1))
                })
                || cp
                    .get("original")
                    .is_some_and(|r| r["value"] != -1 && r["value"] != 0)
                || cp["pages"].as_array().is_some_and(|rows| {
                    rows.iter()
                        .any(|p| p.get("redir").is_some_and(|r| r["value"] != -1))
                })
            {
                return None;
            }
            Some("notebook")
        }
    }
}

/// Native position registers determine notebook order.
pub fn ordered_pages(content: &Value) -> Option<impl Iterator<Item = (&str, &Value)>> {
    if document_kind(content)? != "notebook" {
        return None;
    }
    positioned(content)
}

fn positioned(content: &Value) -> Option<impl Iterator<Item = (&str, &Value)>> {
    if content["formatVersion"].as_u64() != Some(2) {
        return None;
    }
    let pages = content.pointer("/cPages/pages")?.as_array()?;
    if pages.len() > MAX_PAGES {
        return None;
    }
    let mut seen = HashSet::new();
    let mut order = Vec::new();
    for page in pages {
        let id = page["id"]
            .as_str()
            .filter(|id| uuid(id) && seen.insert(id.to_ascii_lowercase()))?;
        if !deleted(page)? {
            order.push((position(page)?, id, page));
        }
    }
    // Some tablets write equal positions. Keep both pages in their native
    // array order. A source document also needs an unambiguous page map.
    order.sort_by_key(|entry| entry.0);
    if order.is_empty()
        || document_kind(content)? != "notebook"
            && order.windows(2).any(|pair| pair[0].0 == pair[1].0)
    {
        return None;
    }
    Some(order.into_iter().map(|(_, id, page)| (id, page)))
}

pub fn live_order(content: &Value) -> Option<Vec<String>> {
    Some(
        ordered_pages(content)?
            .map(|(id, _)| id.to_owned())
            .collect(),
    )
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn notebook_pages(content: &[u8]) -> Result<Vec<String>, &'static str> {
    serde_json::from_slice(content)
        .ok()
        .and_then(|value| live_order(&value))
        .ok_or("Unsupported notebook catalogue")
}

/// During first pairing only, an old stock catalogue can describe the same
/// sheets using a different encoding. This is not a general merge predicate.
/// The caller must also prove equal native payloads and archive the original.
#[cfg(unix)]
pub fn same_stock_sheets(editor: &[u8], stock: &[u8]) -> bool {
    let parse = |bytes: &[u8]| serde_json::from_slice::<Value>(bytes).ok();
    let Some((live, old)) = parse(editor).zip(parse(stock)) else {
        return false;
    };
    let Some((a, b)) = layout(&live).zip(layout(&old)) else {
        return false;
    };
    if live["formatVersion"] != 2
        || document_kind(&live) != document_kind(&old)
        || a != b
        || live["coverPageNumber"] != old["coverPageNumber"]
    {
        return false;
    }
    if old["formatVersion"] == 2 {
        // A visually identical sheet may carry unseen tombstones or newer
        // template clocks. Use the same directed proof as normal installation.
        return check_catalogue(stock, editor)
            .is_some_and(|change| change.added.is_empty() && change.retired.is_empty())
            || retains_stock_pages(live, old).is_some();
    }
    let Some(count) = old["originalPageCount"].as_i64() else {
        return false;
    };
    if document_kind(&live) != Some("pdf")
        || live["cPages"]["original"]["value"] != count
        || a.iter().any(|(_, n)| !(0..count).contains(n))
        || !positioned(&live).is_some_and(|mut pages| {
            pages.all(|(_, p)| p.get("template").is_none_or(|t| t["value"] == "Blank"))
        })
    {
        return false;
    }
    // A newer PDF reader can populate an empty document metadata object.
    // Never replace a nonempty stock object with a different one.
    let empty = old
        .get("documentMetadata")
        .is_none_or(|v| v.as_object().is_some_and(|m| m.is_empty()));
    let normalized = |v: Value| -> Option<Value> {
        let (mut data, _) = structure(v, true)?;
        let root = data.as_object_mut()?;
        for name in [
            "formatVersion",
            "pages",
            "cPages",
            "originalPageCount",
            "redirectionPageMap",
            "lastOpenedPage",
        ] {
            root.remove(name);
        }
        if empty && root.get("documentMetadata").is_some_and(Value::is_object) {
            root.remove("documentMetadata");
        }
        Some(data)
    };
    normalized(live)
        .zip(normalized(old))
        .is_some_and(|(a, b)| a == b)
}

/// A previous Weft install could materialize a second native catalogue
/// with the first page as its synthetic author and a new creation time.
/// Reproduce that exact projection, including its defaults, before replacing
/// it. The caller archives both files, checks every payload and installs the
/// metadata first. A retry can then see the exact editor metadata.
#[cfg(unix)]
pub fn generated_stock_copy(
    editor: &[u8],
    stock: &[u8],
    editor_metadata: &[u8],
    stock_metadata: &[u8],
) -> bool {
    let matches = || -> Option<()> {
        let parse = |bytes: &[u8]| serde_json::from_slice::<Value>(bytes).ok();
        let live = parse(editor)?;
        let original = parse(stock)?;
        let meta = parse(editor_metadata)?;
        let observed = parse(stock_metadata)?;
        let created = timestamp(&observed["createdTime"])?;
        let live_created = timestamp(&meta["createdTime"])?;
        let (version, modified) = update(&meta, &meta)?;
        if live["orientation"] != "portrait"
            || live["coverPageNumber"] != -1
            || editor_metadata != stock_metadata && created <= live_created
            || stamps(&observed)?.0 > version
        {
            return None;
        }
        let pages = ordered_pages(&live)?
            .map(|(id, page)| {
                Some(PageEntry {
                    id: id.into(),
                    template: Some(
                        page["template"]["value"]
                            .as_str()
                            .filter(|s| template_name(s))?
                            .into(),
                    ),
                    native_index: Some(position(page)?.into()),
                    file_index: None,
                    last_modified: None,
                })
            })
            .collect::<Option<Vec<_>>>()?;
        let (mut expected, mut projected) = create(
            meta["visibleName"].as_str()?,
            document_parent(&meta)?,
            created,
            modified,
            &pages,
            None,
        )?;
        // A reader may have turned a page on both copies. Never infer
        // equivalence from a page number that points at a different ID.
        let slot = usize::try_from(meta["lastOpenedPage"].as_u64()?).ok()?;
        let opened = &live["cPages"]["lastOpened"];
        if opened["value"] != pages.get(slot)?.id || opened != &original["cPages"]["lastOpened"] {
            return None;
        }
        projected["cPages"]["lastOpened"] = opened.clone();
        if observed["lastOpened"] == meta["lastOpened"] {
            expected["lastOpened"] = meta["lastOpened"].clone();
            expected["lastOpenedPage"] = meta["lastOpenedPage"].clone();
        } else if meta["lastOpened"] != "0" || slot != 0 {
            return None;
        }
        if let Some(value) = observed.get("version") {
            expected["version"] = value.clone();
        }
        if observed != expected || original != projected {
            return None;
        }
        // Verify the post-metadata-write retry too. Listing equality ignores
        // revision fields, even missing or noncanonical modification times.
        expected["createdTime"] = live_created.to_string().into();
        expected["lastOpened"] = timestamp(&meta["lastOpened"])?.to_string().into();
        expected["lastOpenedPage"] = slot.into();
        expected.as_object_mut()?.remove("version");
        if meta.get("version").is_some() {
            expected["version"] = version.into();
        }
        (expected == meta).then_some(())?;
        structure(live, true)?;
        structure(original, true)?;
        Some(())
    };
    matches().is_some()
}

/// Two complete initial copies can have identical native pages but no
/// shared edit clocks. Use the published layout when its edit is at least
/// as recent, retaining later template edits separately. The caller must
/// archive the stopped copy and verify the ink, images and sources first.
#[cfg(unix)]
pub fn paired_layout(
    editor: &[u8],
    stock: &[u8],
    editor_meta: &[u8],
    stock_meta: &[u8],
) -> Option<Vec<u8>> {
    let parse = |b: &[u8]| serde_json::from_slice::<Value>(b).ok();
    let (a, b) = (parse(editor)?, parse(stock)?);
    let (m, n) = (parse(editor_meta)?, parse(stock_meta)?);
    if document_kind(&a)? != "notebook"
        || document_kind(&b)? != "notebook"
        || a["formatVersion"] != 2
        || b["formatVersion"] != 2
        || layout(&a)? != layout(&b)?
        || timestamp(&m["lastModified"])? < timestamp(&n["lastModified"])?
    {
        return None;
    }
    // Matching listings retain their independent metadata. Never replace
    // newer metadata when normalizing legacy defaults.
    if same_listing(&m, &n) != Some(true)
        && (stamps(&n)?.0 > stamps(&m)?.0 || reading(&n)?.0 > reading(&m)?.0)
    {
        return None;
    }
    let listing = |mut meta: Value| {
        update(&meta, &meta)?;
        let fields = meta.as_object_mut()?;
        for k in ["version", "lastModified", "lastOpened", "lastOpenedPage"] {
            fields.remove(k);
        }
        if fields.get("source").is_some_and(|v| v == "") {
            fields.remove("source");
        }
        if fields.get("new").is_some_and(|v| v == false) {
            fields.remove("new");
        }
        Some(meta)
    };
    if listing(m)? != listing(n)? {
        return None;
    }
    let settings = |content: Value| {
        let (mut normalized, _) = structure(content, true)?;
        let root = normalized.as_object_mut()?;
        for name in ["orientation", "customZoomOrientation"] {
            if let Some(v) = root.remove(name) {
                if v != "portrait" && v != "landscape" {
                    return None;
                }
            }
        }
        root.remove("coverPageNumber");
        let rows = root.remove("cPages")?;
        if rows
            .get("original")
            .is_some_and(|v| v["value"] != -1 && v["value"] != 0)
        {
            return None;
        }
        let mut retired = HashSet::new();
        for entry in rows["pages"].as_array()? {
            if deleted(entry)? {
                retired.insert(entry["id"].as_str()?.to_owned());
            }
            if let Some(t) = entry.get("template") {
                template_name(t["value"].as_str()?).then_some(())?;
            }
        }
        Some((normalized, retired))
    };
    let (live, retired) = settings(a.clone())?;
    let (prior, old) = settings(b.clone())?;
    (live == prior && old.is_subset(&retired)).then_some(())?;

    // The cover and orientation have no edit clocks. Neither can tell us
    // whether a page received a newer template, even a second Blank pick.
    let mut result = a.clone();
    let cp = &mut result["cPages"];
    let (_, slots) = authors(cp["uuids"].as_array()?)?;
    let high = clock(cp["pages"].as_array()?, &slots, true)?;
    let incoming = &b["cPages"];
    let (actors, incoming_slots) = authors(incoming["uuids"].as_array()?)?;
    let mut next = high.max(clock(incoming["pages"].as_array()?, &incoming_slots, true)?);
    let owners: HashMap<_, _> = actors.into_iter().map(|(id, slot)| (slot, id)).collect();
    let mut remapped = HashMap::new();
    let mut updates = HashMap::new();
    let mut used = HashSet::new();
    let resolver = std::cell::OnceCell::new();
    // Compare the two picks on the same sheet. A later change to another
    // sheet determines the next free clock, never the winning template.
    for ((id, page), (_, prior)) in ordered_pages(&b)?.zip(ordered_pages(&a)?) {
        let Some(template) = page.get("template") else {
            continue;
        };
        let (owner, version) = revision(template)?;
        if version
            <= prior
                .get("template")
                .map_or(Some(0), |t| Some(revision(t)?.1))?
        {
            continue;
        }
        let actor = owners.get(&owner)?;
        used.insert((owner, version)).then_some(())?;
        let (author, stamp) = if version > high {
            (actor.clone(), version)
        } else {
            // A concurrent pick cannot be replayed at an occupied clock.
            // Record the resolution as a new Weft edit, never as the author.
            use sha2::{Digest, Sha256};
            let actor = resolver.get_or_init(|| {
                let digest = Sha256::new()
                    .chain_update(b"weft/paired-template/1")
                    .chain_update(editor)
                    .chain_update(stock)
                    .finalize();
                crate::ink::uuid_string(digest[..16].try_into().unwrap())
            });
            next += 1;
            (actor.clone(), next)
        };
        let slot = match remapped.entry(author) {
            std::collections::hash_map::Entry::Occupied(e) => *e.get(),
            std::collections::hash_map::Entry::Vacant(e) => {
                let slot = register(cp, e.key())?.0;
                *e.insert(slot)
            }
        };
        updates.insert(
            id,
            json!({"timestamp":format!("{slot}:{stamp}"), "value": template["value"]}),
        );
    }
    if updates.is_empty() {
        return Some(editor.to_vec());
    }
    for page in cp["pages"].as_array_mut()? {
        if let Some(next) = updates.remove(page["id"].as_str()?) {
            page["template"] = next;
        }
    }
    let bytes = serde_json::to_vec(&result).ok()?;
    check_catalogue(editor, &bytes)?;
    Some(bytes)
}

// The live order and source map already match. Compare the remaining
// registers by author UUID so different local slot assignments are harmless.
// Keep every stock row, even retired ones. Extra editor rows must be retired.
#[cfg(unix)]
fn retains_stock_pages(editor: Value, stock: Value) -> Option<()> {
    let (_, slots) = authors(stock["cPages"]["uuids"].as_array()?)?;
    let prior = clock(stock["cPages"]["pages"].as_array()?, &slots, true)?;
    let (mut before, old) = structure(stock, true)?;
    let (mut after, new) = structure(editor, true)?;
    let left = before["cPages"]["pages"].take();
    let right = after["cPages"]["pages"].take();
    if before != after || !old.is_subset(&new) {
        return None;
    }
    let mut rows = left.as_array()?.iter().peekable();
    let mut clocks = HashSet::new();
    for page in right.as_array()? {
        let Some(original) = rows.next_if(|p| p["id"] == page["id"]) else {
            deleted(page)?.then_some(())?;
            continue;
        };
        if page == original {
            continue;
        }
        // A repeated template pick can restamp the same value. A changed
        // value still requires the normal edit proof in check_catalogue.
        let template = &page["template"];
        let stamp = template["timestamp"].as_str()?;
        let (author, counter) = stamp.rsplit_once(':')?;
        if deleted(page)?
            || !new.contains(author)
            || !clocks.insert(stamp)
            || counter.parse::<u64>().ok()? <= prior
            || !template_name(template["value"].as_str()?)
            || original["template"]["value"] != template["value"]
        {
            return None;
        }
        let mut expected = original.clone();
        expected["template"] = template.clone();
        (page == &expected).then_some(())?;
    }
    rows.next().is_none().then_some(())
}

// Source documents and v1 notebooks can be read without granting the
// v2 notebook editor permission to rewrite their page lists.
pub(crate) fn layout(content: &Value) -> Option<Vec<(&str, i64)>> {
    document_kind(content)?;
    let valid = |v: &Value| {
        v.as_i64()
            .is_some_and(|n| (-1..=i32::MAX as i64).contains(&n))
    };
    if content["formatVersion"] == 2 {
        return positioned(content)?
            .map(|(id, page)| {
                if page.get("redir").is_some_and(|r| !valid(&r["value"])) {
                    return None;
                }
                Some((id, page["redir"]["value"].as_i64().unwrap_or(-1)))
            })
            .collect();
    }
    let pages = content["pages"].as_array()?;
    let map = &content["redirectionPageMap"];
    if (!content["formatVersion"].is_null() && content["formatVersion"] != 1)
        || !content["cPages"].is_null()
        || !(1..=MAX_PAGES).contains(&pages.len())
        || !map.is_null()
            && (map.as_array()?.len() != pages.len() || !map.as_array()?.iter().all(valid))
    {
        return None;
    }
    let mut seen = HashSet::new();
    pages
        .iter()
        .enumerate()
        .map(|(n, page)| {
            let id = page.as_str()?;
            (uuid(id) && seen.insert(id.to_ascii_lowercase()))
                .then(|| (id, map[n].as_i64().unwrap_or(n as i64)))
        })
        .collect()
}

pub fn document_order(content: &Value) -> Option<Vec<String>> {
    Some(
        layout(content)?
            .into_iter()
            .map(|(id, _)| id.to_owned())
            .collect(),
    )
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn page_index(content: &[u8], page: &str) -> Result<i32, &'static str> {
    let doc: Value = serde_json::from_slice(content).map_err(|_| crate::INVALID)?;
    if document_kind(&doc) == Some("notebook") && doc["formatVersion"] != 2 {
        return Err("Unsupported notebook catalogue");
    }
    layout(&doc)
        .ok_or("Unsupported document catalogue")?
        .into_iter()
        .find(|&(id, _)| id == page)
        .map(|(_, index)| index as i32)
        .ok_or("Page is no longer in this notebook")
}

pub(crate) fn same_background<'a>(
    before: &[u8],
    after: &[u8],
    pages: impl Iterator<Item = &'a str>,
) -> Result<(), &'static str> {
    let parse =
        |bytes: &[u8]| serde_json::from_slice::<Value>(bytes).map_err(|_| crate::legacy::OVERLAP);
    let old = parse(before)?;
    let new = parse(after)?;
    let a = layout(&old)
        .ok_or(crate::legacy::OVERLAP)?
        .into_iter()
        .collect::<HashMap<_, _>>();
    let b = layout(&new)
        .ok_or(crate::legacy::OVERLAP)?
        .into_iter()
        .collect::<HashMap<_, _>>();
    let (prior, current) = (document_kind(&old), document_kind(&new));
    for id in pages {
        let Some(index) = b.get(id) else {
            return Err(crate::legacy::RETIRED);
        };
        if !a.contains_key(id)
            || prior != current
            || (current != Some("notebook") && a.get(id) != Some(index))
        {
            return Err(crate::legacy::OVERLAP);
        }
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn document_pages(content: &[u8]) -> Result<Vec<String>, &'static str> {
    serde_json::from_slice(content)
        .ok()
        .and_then(|value| document_order(&value))
        .ok_or("Unsupported document catalogue")
}

fn authors(registry: &[Value]) -> Option<(HashMap<String, u64>, HashSet<u64>)> {
    let mut authors = HashMap::new();
    let mut slots = HashSet::new();
    for entry in registry {
        let id = entry["first"].as_str().filter(|id| uuid(id))?;
        let slot = entry["second"]
            .as_u64()
            .filter(|slot| (1..=u16::MAX.into()).contains(slot))?;
        if !slots.insert(slot) || authors.insert(id.to_owned(), slot).is_some() {
            return None;
        }
    }
    Some((authors, slots))
}

fn next_position(position: &str) -> Option<String> {
    let mut bytes = position.as_bytes().to_vec();
    if let Some(index) = bytes.iter().rposition(|byte| *byte != b'z') {
        bytes[index] += 1;
        bytes[index + 1..].fill(b'a');
    } else if bytes.len() < 64 {
        bytes.push(b'm');
    } else {
        return None;
    }
    String::from_utf8(bytes).ok()
}

// Inserting a page should allocate one position. Shifting the suffix
// turns every independent addition into a competing edit of a shared page.
fn between(left: &str, right: &str) -> Option<String> {
    if left >= right {
        return None;
    }
    if let Some(next) = next_position(left).filter(|key| key.as_str() < right) {
        return Some(next);
    }
    // Adjacent positions (ba, bb) have room below the left prefix (bam).
    // Repeated inserts at the same boundary may need a longer prefix.
    let mut key = left.to_owned();
    while key.len() < 64 {
        key.push('m');
        if key.as_str() < right {
            return Some(key);
        }
        key.pop();
        key.push('a');
        if key.as_str() >= right {
            return None;
        }
    }
    None
}

fn revision(register: &Value) -> Option<(u64, u64)> {
    let (author, counter) = register["timestamp"].as_str()?.split_once(':')?;
    Some((author.parse().ok()?, counter.parse().ok()?))
}

fn clock(pages: &[Value], slots: &HashSet<u64>, strict: bool) -> Option<u64> {
    let mut counter = 0;
    for page in pages {
        if strict
            && (page.get("idx").is_some() && position(page).is_none()
                || page
                    .get("template")
                    .is_some_and(|t| !t["value"].is_string()))
        {
            return None;
        }
        for field in ["idx", "deleted", "template"] {
            if let Some(stamp) = page.get(field) {
                let (owner, version) = revision(stamp)?;
                if (owner != 0 && !slots.contains(&owner))
                    || (strict && stamp["timestamp"] != format!("{owner}:{version}"))
                {
                    return None;
                }
                counter = counter.max(version);
            }
        }
    }
    (!strict || counter < 1 << 48).then_some(counter)
}

// Only a known v2 catalogue with system-owned registers can omit every
// author. Establish that before assigning slot one to the first editor.
fn initialize_authors(doc: &mut Value) -> Option<()> {
    if doc["cPages"].get("uuids").is_none() {
        structure(doc.clone(), false)?;
        doc["cPages"]["uuids"] = json!([]);
    }
    Some(())
}

fn register(cp: &mut Value, actor: &str) -> Option<(u64, HashSet<u64>)> {
    let registry = cp.get_mut("uuids")?.as_array_mut()?;
    let (authors, slots) = authors(registry)?;
    let slot = if let Some(slot) = authors.get(actor) {
        *slot
    } else {
        let slot = slots.iter().copied().max().unwrap_or(0) + 1;
        if slot > u16::MAX.into() {
            return None;
        }
        registry.push(json!({ "first": actor, "second": slot }));
        slot
    };
    Some((slot, slots))
}

pub fn template_name(name: &str) -> bool {
    !name.trim().is_empty()
        && name.len() <= 255
        && !name.starts_with('.')
        && !name.contains(['/', '\\'])
        && !name.chars().any(char::is_control)
}

// A pick touches only the native register and, for a new editor, its slot.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn set_template(
    content: &[u8],
    id: &str,
    name: &str,
    actor: &str,
) -> Result<Vec<u8>, &'static str> {
    let invalid = "Cannot change this template";
    let mut doc: Value = serde_json::from_slice(content).map_err(|_| invalid)?;
    if !uuid(actor)
        || !template_name(name)
        || !ordered_pages(&doc)
            .ok_or(invalid)?
            .any(|(page, _)| page == id)
    {
        return Err(invalid);
    }
    initialize_authors(&mut doc).ok_or(invalid)?;
    let cp = &mut doc["cPages"];
    let (owner, slots) = register(cp, actor).ok_or(invalid)?;
    let pages = cp["pages"].as_array_mut().ok_or(invalid)?;
    let version = clock(pages, &slots, true).ok_or(invalid)? + 1;
    let template = &mut pages.iter_mut().find(|p| p["id"] == id).ok_or(invalid)?["template"];
    if template["value"].as_str().unwrap_or("Blank") == name {
        return Ok(content.to_vec());
    }
    template["value"] = name.into();
    template["timestamp"] = format!("{owner}:{version}").into();
    let bytes = serde_json::to_vec(&doc).map_err(|_| invalid)?;
    check_catalogue(content, &bytes).ok_or(invalid)?;
    Ok(bytes)
}

/// Build a native catalogue, preserving existing pages and their clocks.
/// Only explicitly retired pages can disappear from the live order.
pub fn revise(
    mut content: Value,
    before: &[String],
    retired: &[String],
    pages: &[(&str, Option<&str>)],
    actor: &str,
) -> Option<Value> {
    if live_order(&content)? != before
        || pages.is_empty()
        || pages.len() > MAX_PAGES
        || !uuid(actor)
    {
        return None;
    }
    let order: HashSet<_> = pages.iter().map(|page| page.0).collect();
    if order.len() != pages.len()
        || order.iter().any(|id| !uuid(id))
        || before
            .iter()
            .any(|id| !order.contains(id.as_str()) && !retired.contains(id))
    {
        return None;
    }
    initialize_authors(&mut content)?;
    let cover = content["coverPageNumber"]
        .as_u64()
        .and_then(|index| before.get(index as usize))
        .and_then(|id| pages.iter().position(|page| page.0 == id));

    if let Some(id) = content["lastOpenedPage"]
        .as_u64()
        .and_then(|i| before.get(usize::try_from(i).ok()?))
    {
        content["lastOpenedPage"] = pages
            .iter()
            .position(|page| page.0 == id)
            .map_or(-1, |i| i as i64)
            .into();
    }
    let cp = content.get_mut("cPages")?;
    let (slot, slots) = register(cp, actor)?;
    let original = std::mem::take(cp.get_mut("pages")?);
    let mut tombstones = Vec::new();
    let mut existing = BTreeMap::new();
    let mut keys = Vec::new();
    // Removing a page changes only its deletion register. Reusing its
    // position for a survivor would also move every following page, and a
    // concurrent decision to keep the removed sheet could reverse them.
    let removal_only = pages.len() < before.len()
        && pages.iter().map(|p| p.0).eq(before
            .iter()
            .filter(|id| order.contains(id.as_str()))
            .map(String::as_str));
    let mut counter = clock(original.as_array()?, &slots, false)?;
    // Removing the current page also writes a new lastOpened register.
    // It must supersede the last turn, which can be newer than every sheet.
    if let Some((_, prior)) = revision(&cp["lastOpened"]) {
        counter = counter.max(prior);
    }
    for page in original.as_array()? {
        let id = page["id"].as_str()?.to_owned();
        if deleted(page)? {
            if order.contains(id.as_str()) {
                return None;
            }
            tombstones.push(page.clone());
        } else {
            if !removal_only || order.contains(id.as_str()) {
                keys.push(position(page)?.to_owned());
            }
            existing.insert(id, page.clone());
        }
    }
    keys.sort_unstable();
    // An insertion keeps the old page clocks. If the neighbours are tied
    // or no key fits, native array order breaks the tie as in positioned().
    let at = pages
        .iter()
        .zip(before)
        .take_while(|(page, id)| page.0 == **id)
        .count();
    if !removal_only && at < before.len() {
        let inserted = pages.len() == before.len() + 1
            && pages[at + 1..]
                .iter()
                .map(|p| p.0)
                .eq(before[at..].iter().map(String::as_str));
        if inserted {
            let left = &keys[at.saturating_sub(1)];
            keys.insert(at, between(left, &keys[at]).unwrap_or_else(|| left.clone()));
        } else {
            keys.dedup();
        }
    }
    while keys.len() < pages.len() {
        keys.push(next_position(keys.last()?)?);
    }
    let mut tick = || {
        counter = counter.checked_add(1)?;
        (counter < 1 << 48).then(|| format!("{slot}:{counter}"))
    };
    let mut next = Vec::new();
    for (page, key) in pages.iter().zip(keys) {
        let mut entry = match existing.remove(page.0) {
            Some(entry) => entry,
            None => {
                json!({ "id": page.0, "template": { "value": page.1.unwrap_or("Blank"), "timestamp": tick()? } })
            }
        };
        if position(&entry) != Some(&key) {
            entry["idx"]["value"] = key.into();
            entry["idx"]["timestamp"] = tick()?.into();
        }
        next.push(entry);
    }
    for mut entry in existing.into_values() {
        entry["deleted"]["value"] = 1.into();
        entry["deleted"]["timestamp"] = tick()?.into();
        tombstones.push(entry);
    }
    if next.len() + tombstones.len() > MAX_PAGES {
        return None;
    }
    if cp["lastOpened"]["value"]
        .as_str()
        .is_some_and(|id| retired.iter().any(|r| r == id))
    {
        cp["lastOpened"]["value"] = "".into();
        cp["lastOpened"]["timestamp"] = tick()?.into();
    }
    next.extend(tombstones);
    cp["pages"] = next.into();
    content["pageCount"] = pages.len().into();
    if content["coverPageNumber"] != -1 {
        content["coverPageNumber"] = cover.unwrap_or(0).into();
    }
    Some(content)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn revise_pages(
    content: &[u8],
    order: Vec<String>,
    actor: &str,
    add: Option<String>,
    retire: Option<String>,
) -> Result<Vec<u8>, &'static str> {
    let invalid = "Invalid page order";
    let mut old: Value = serde_json::from_slice(content).map_err(|_| invalid)?;
    let before = live_order(&old).ok_or(invalid)?;
    let previously: HashSet<_> = before.iter().collect();
    let requested: HashSet<_> = order.iter().collect();
    if (add.is_some() && retire.is_some())
        || requested.len() != order.len()
        || !requested.difference(&previously).copied().eq(add.iter())
        || !previously.difference(&requested).copied().eq(retire.iter())
    {
        return Err(invalid);
    }
    if before == order {
        return Ok(content.to_vec());
    }
    if old.get("coverPageNumber").is_none() {
        old["coverPageNumber"] = 0.into();
    }
    let pages: Vec<_> = order.iter().map(|id| (id.as_str(), None)).collect();
    let next = revise(old, &before, retire.as_slice(), &pages, actor).ok_or(invalid)?;
    let bytes = serde_json::to_vec(&next).map_err(|_| invalid)?;
    check_catalogue(content, &bytes).ok_or(invalid)?;
    Ok(bytes)
}

#[derive(Default)]
pub struct PageChanges {
    pub added: HashSet<String>,
    pub retired: HashSet<String>,
    pub(crate) templates_only: bool,
}

/// Ignore the same pen presets when comparing page backgrounds on the desktop.
#[cfg_attr(
    target_arch = "wasm32",
    wasm_bindgen::prelude::wasm_bindgen(js_name = desktop_pen_setting)
)]
pub fn pen_setting(key: &str) -> bool {
    if matches!(
        key,
        "LastPen" | "SecondaryPen" | "LastActiveTool" | "LastEraserTool"
    ) {
        return true;
    }
    let Some(tool) = key
        .strip_prefix("Last")
        .or_else(|| key.strip_prefix("Secondary"))
    else {
        return false;
    };
    ["Color", "Size", "ColorCode"].iter().any(|suffix| {
        matches!(
            tool.strip_suffix(suffix),
            Some(
                "Ballpoint"
                    | "Ballpointv2"
                    | "Calligraphy"
                    | "EraseSection"
                    | "Eraser"
                    | "Finelinerv2"
                    | "Highlighterv2"
                    | "Markerv2"
                    | "Paintbrushv2"
                    | "Pencil"
                    | "Pencilv2"
                    | "SelectionTool"
                    | "ShadingMarker"
                    | "SharpPencilv2"
            )
        )
    })
}

// Author numbers are local to a catalogue. Compare structural registers by
// author UUID and clock. A scroll position or pen preset can change without
// changing any page. Keep the original bytes in the writer's history.
fn structure(mut doc: Value, canonical: bool) -> Option<(Value, HashSet<String>)> {
    let order = document_order(&doc)?;
    if document_kind(&doc) == Some("notebook") {
        doc["fileType"] = "notebook".into();
    }
    if let Some(cover) = doc.get("coverPageNumber") {
        if !(-1..order.len() as i64).contains(&cover.as_i64()?) {
            return None;
        }
    }
    if doc
        .get("pageCount")
        .is_some_and(|n| n.as_u64() != Some(order.len() as u64))
    {
        return None;
    }
    let root = doc.as_object_mut()?;
    if let Some(size) = root.remove("sizeInBytes") {
        timestamp(&size)?;
    }
    if let Some(extra) = root.get_mut("extraMetadata") {
        extra
            .as_object_mut()?
            .retain(|k, v| !v.is_string() || !pen_setting(k));
        if extra.as_object()?.is_empty() {
            root.remove("extraMetadata");
        }
    }
    if doc["formatVersion"] != 2 {
        return Some((doc, HashSet::new()));
    }
    if let Some(slot) = doc.get("lastOpenedPage") {
        if !(-1..order.len() as i64).contains(&slot.as_i64()?) {
            return None;
        }
        doc.as_object_mut()?.remove("lastOpenedPage");
    }
    let group = doc.get_mut("cPages")?.as_object_mut()?;
    let registry = group.remove("uuids").unwrap_or_else(|| json!([]));
    if group
        .keys()
        .any(|k| !matches!(k.as_str(), "original" | "lastOpened" | "pages"))
    {
        return None;
    }
    let rows = registry.as_array()?;
    if rows
        .iter()
        .any(|r| r.as_object().is_none_or(|m| m.len() != 2))
    {
        return None;
    }
    let (authors, ids) = authors(rows)?;
    let names = authors.keys().cloned().collect();
    let slots: HashMap<_, _> = authors
        .into_iter()
        .map(|(uuid, slot)| (slot, uuid))
        .collect();
    let normalize = |r: &mut Value| {
        let (slot, n) = revision(r)?;
        if r["timestamp"] != format!("{slot}:{n}")
            || n >= 1 << 48
            || r.as_object()?.len() != 2
            || r.get("value").is_none()
        {
            return None;
        }
        if slot != 0 {
            let name = slots.get(&slot)?;
            if canonical {
                r["timestamp"] = format!("{name}:{n}").into();
            }
        }
        Some(())
    };
    if let Some(r) = group.get_mut("original") {
        normalize(r)?;
    }
    if let Some(mut opened) = group.remove("lastOpened") {
        normalize(&mut opened)?;
        let id = opened["value"].as_str()?;
        if !id.is_empty()
            && (!uuid(id) || !group["pages"].as_array()?.iter().any(|p| p["id"] == id))
        {
            return None;
        }
    }
    let pages = group.get_mut("pages")?.as_array_mut()?;
    clock(pages, &ids, true)?;
    for p in &mut *pages {
        let fields = p.as_object_mut()?;
        if fields.keys().any(|k| {
            !matches!(
                k.as_str(),
                "id" | "idx"
                    | "template"
                    | "deleted"
                    | "redir"
                    | "modifed"
                    | "scrollTime"
                    | "verticalScroll"
            )
        }) {
            return None;
        }
        for key in ["idx", "template", "deleted", "redir"] {
            if let Some(r) = fields.get_mut(key) {
                normalize(r)?;
            }
        }
        if let Some(modified) = fields.remove("modifed") {
            timestamp(&modified)?;
        }
        if let Some(mut time) = fields.remove("scrollTime") {
            normalize(&mut time)?;
            time["value"].as_str()?;
        }
        if let Some(mut offset) = fields.remove("verticalScroll") {
            normalize(&mut offset)?;
            offset["value"].as_f64()?;
        }
    }
    // Keep the same tie order as positioned(). Retired entries have no
    // place in the visible sequence, so compare them by ID.
    fn sort_key(page: &Value) -> (bool, Option<&str>) {
        match deleted(page) {
            Some(true) => (false, page["id"].as_str()),
            _ => (true, position(page)),
        }
    }
    if canonical {
        pages.sort_by(|a, b| sort_key(a).cmp(&sort_key(b)));
    } else {
        // Structural edits require the original ordered author table and
        // numeric register clocks. Only validated view state was removed.
        group.insert("uuids".into(), registry);
    }
    Some((doc, names))
}

// Unused slots can refer to earlier versions of the document. Keep the
// whole author table. No new slot assignment is needed for a subset.
#[cfg(any(test, unix))]
pub(crate) fn views(left: &[u8], right: &[u8]) -> Result<Option<std::cmp::Ordering>, &'static str> {
    compare_views(left, right, false)
}

fn compare_views(
    left: &[u8],
    right: &[u8],
    allow_cover: bool,
) -> Result<Option<std::cmp::Ordering>, &'static str> {
    let parse = |v| {
        let (mut doc, authors) = structure(serde_json::from_slice(v).ok()?, true)?;
        // A one-sided cover choice can change independently of page order.
        // Concurrent different choices still require a decision.
        if allow_cover {
            doc.as_object_mut()?.remove("coverPageNumber");
        }
        Some((doc, authors))
    };
    let Some(((a, authors), (b, other))) = parse(left).zip(parse(right)) else {
        return Ok(None);
    };
    if !authors.is_subset(&other) && !(a == b && other.is_subset(&authors)) {
        return Err(crate::legacy::OVERLAP);
    }
    Ok((a == b).then(|| authors.len().cmp(&other.len())))
}

#[cfg(any(test, unix))]
pub(crate) fn same_catalogue(left: &[u8], right: &[u8]) -> bool {
    matches!(views(left, right), Ok(Some(_)))
}

// First open in Xochitl can fill in default view fields and stamp a
// generated page with a tablet author. Only accept the same page registers,
// including templates and positions. Keep both versions in the journal.
pub(crate) fn initialized_view(prior: &[u8], incoming: &[u8]) -> Option<()> {
    let mut before: Value = serde_json::from_slice(prior).ok()?;
    let after: Value = serde_json::from_slice(incoming).ok()?;
    let ids = live_order(&after)?;
    if ids != live_order(&before)? || after["pageCount"].as_u64()? != ids.len() as u64 {
        return None;
    }
    if before["pageCount"].as_u64()? < ids.len() as u64 {
        before["pageCount"] = after["pageCount"].clone();
        return (before == after).then_some(());
    }
    let (mut a, old) = structure(before, true)?;
    let (mut b, new) = structure(after, true)?;
    if old.len() != 1 || !old.contains(&ids[0]) || !old.is_subset(&new) {
        return None;
    }
    for (field, empty) in [
        ("fontName", json!("")),
        ("documentMetadata", json!({})),
        ("pageTags", json!([])),
    ] {
        if a.get(field).is_none() && b.get(field) == Some(&empty) {
            b.as_object_mut()?.remove(field);
        }
    }
    for field in [
        "customZoomCenterX",
        "customZoomCenterY",
        "customZoomOrientation",
        "customZoomPageHeight",
        "customZoomPageWidth",
        "customZoomScale",
        "zoomMode",
    ] {
        if a.get(field).is_none() {
            if let Some(value) = b.as_object_mut()?.remove(field) {
                let valid = match field {
                    "customZoomOrientation" => matches!(value.as_str()?, "portrait" | "landscape"),
                    "zoomMode" => value == "bestFit",
                    "customZoomCenterX" | "customZoomCenterY" => value.is_number(),
                    _ => value.as_f64()? > 0.,
                };
                if !valid {
                    return None;
                }
            }
        }
    }
    for doc in [&mut a, &mut b] {
        let pages = doc["cPages"]["pages"].as_array_mut()?;
        if pages.len() != ids.len() {
            return None;
        }
        for page in pages {
            let idx = page["idx"].as_object_mut()?.remove("timestamp")?;
            let template = page["template"].as_object_mut()?.remove("timestamp")?;
            let author = idx.as_str()?.strip_suffix(":2")?;
            if author == "0" || template.as_str()?.strip_suffix(":1")? != author {
                return None;
            }
        }
    }
    (a == b).then_some(())
}

/// Only reading state, cover choice or other validated view settings changed.
pub fn same_page_structure(prior: &[u8], next: &[u8]) -> Result<bool, &'static str> {
    Ok(compare_views(prior, next, true)?.is_some_and(|order| !order.is_gt()))
}

// Page clocks use slots local to one catalogue. Compare the UUIDs behind
// the slots. Both sides must keep every shared page and its order intact.
#[cfg(any(test, unix))]
pub(crate) fn appends(left: &[u8], right: &[u8]) -> Option<[Vec<Value>; 2]> {
    let split = |bytes| {
        let (mut doc, authors) = structure(serde_json::from_slice(bytes).ok()?, true)?;
        if doc["fileType"] != "notebook" || doc["formatVersion"] != 2 {
            return None;
        }
        if doc["coverPageNumber"] != -1 {
            let index = doc["coverPageNumber"].as_u64().unwrap_or_default();
            doc["coverPageNumber"] = live_order(&doc)?.get(index as usize)?.clone().into();
        }
        doc.as_object_mut()?.remove("pageCount");
        let Value::Array(pages) = doc["cPages"]["pages"].take() else {
            return None;
        };
        Some((doc, authors, pages))
    };
    let (a, names, l) = split(left)?;
    let (b, other, r) = split(right)?;
    if a != b {
        return None;
    }
    let partition = |pages: Vec<Value>, other: &[Value]| {
        let ids: HashSet<_> = other.iter().filter_map(|p| p["id"].as_str()).collect();
        pages
            .into_iter()
            .partition::<Vec<_>, _>(|p| ids.contains(p["id"].as_str().unwrap()))
    };
    let (prior, l) = partition(l, &r);
    let (shared, r) = partition(r, &prior);
    if prior != shared {
        return None;
    }
    let count = prior.iter().filter(|p| deleted(p) == Some(false)).count();
    if count == 0
        || l.is_empty() && !names.is_subset(&other)
        || r.is_empty() && !other.is_subset(&names)
    {
        return None;
    }
    let mut clocks = HashSet::new();
    for p in &prior {
        for field in ["idx", "template", "deleted", "redir"] {
            if let Some(stamp) = p[field]["timestamp"].as_str() {
                clocks.insert(stamp);
            }
        }
    }
    for p in l.iter().chain(&r) {
        if p.as_object()?.len() != 3
            || !template_name(p["template"]["value"].as_str()?)
            || position(p).is_none()
        {
            return None;
        }
        // xochitl may stamp a new page's position and template together.
        // A previous page can carry that stamp too. Only an exact, one-way
        // installation can use the new page ID to disambiguate the registers.
        let native = l.is_empty() && p["idx"]["timestamp"] == p["template"]["timestamp"];
        for field in ["idx", "template"] {
            let stamp = p[field]["timestamp"].as_str()?;
            let (owner, time) = stamp.split_once(':')?;
            if !uuid(owner) || time == "0" || !clocks.insert(stamp) && !native {
                return None;
            }
        }
    }
    Some([l, r])
}

// A desktop PDF may stay in v1 until the tablet inserts a note sheet.
// Accept only a forward, journal-proven install. The browser's notebook
// operations still have no authority to edit a PDF's printed page map.
#[cfg(any(test, unix))]
pub(crate) fn installed_pdf_notes(before: &[u8], after: &[u8]) -> Option<PageChanges> {
    let (mut old, authors) = structure(serde_json::from_slice(before).ok()?, true)?;
    let (mut new, next) = structure(serde_json::from_slice(after).ok()?, true)?;
    if old["fileType"] != "pdf"
        || new["fileType"] != "pdf"
        || new["formatVersion"] != 2
        || !authors.is_subset(&next)
        || ["pages", "redirectionPageMap", "originalPageCount"]
            .iter()
            .any(|k| new.get(*k).is_some())
    {
        return None;
    }
    let legacy = old["formatVersion"] == 1;
    let count = new["cPages"]["original"]["value"].as_u64()?;
    if !(1..=MAX_PAGES as u64).contains(&count) {
        return None;
    }
    let cover = |doc: &Value, order: &[(&str, i64)]| {
        if doc["pageCount"].as_u64()? != order.len() as u64 {
            return None;
        }
        match doc["coverPageNumber"].as_i64()? {
            -1 => Some(String::new()),
            n => Some(order.get(n as usize)?.0.to_owned()),
        }
    };
    let prior = layout(&old)?;
    let current = layout(&new)?;
    if cover(&old, &prior)? != cover(&new, &current)?
        || prior
            .iter()
            .any(|&(_, i)| i >= count as i64 || legacy && i < 0)
    {
        return None;
    }
    if legacy {
        if old.get("cPages").is_some() || old["originalPageCount"] != count {
            return None;
        }
    } else if old["formatVersion"] != 2 || old["cPages"]["original"] != new["cPages"]["original"] {
        return None;
    }

    // Retain every original page and its background in the same order.
    // Compare previously assigned registers by author UUID, including
    // retired pages, so an old ID cannot be reused as a new note.
    let mut shared = prior.iter().copied().peekable();
    let mut added = HashSet::new();
    for (id, index) in current {
        if shared.next_if_eq(&(id, index)).is_none() {
            if index != -1 {
                return None;
            }
            added.insert(id.to_owned());
        }
    }
    if shared.next().is_some() || !legacy && added.is_empty() {
        return None;
    }
    let previous = old["cPages"]["pages"].as_array();
    let mut retained = previous.into_iter().flatten();
    for page in new["cPages"]["pages"].as_array()? {
        let id = page["id"].as_str()?;
        if added.contains(id) {
            for key in ["idx", "template"] {
                let (id, clock) = page[key]["timestamp"].as_str()?.split_once(':')?;
                if !uuid(id) || clock == "0" {
                    return None;
                }
            }
            if page.get("deleted").is_some() || !template_name(page["template"]["value"].as_str()?)
            {
                return None;
            }
        } else if legacy {
            if deleted(page)? || page.get("template").is_some_and(|t| t["value"] != "Blank") {
                return None;
            }
        } else if retained.next()? != page {
            return None;
        }
    }
    if retained.next().is_some() {
        return None;
    }
    for doc in [&mut old, &mut new] {
        let root = doc.as_object_mut()?;
        for field in ["formatVersion", "pageCount", "coverPageNumber", "cPages"] {
            root.remove(field);
        }
    }
    if legacy {
        let root = old.as_object_mut()?;
        for field in ["originalPageCount", "pages", "redirectionPageMap"] {
            root.remove(field);
        }
    }
    (old == new).then_some(PageChanges {
        added,
        ..Default::default()
    })
}

// During installation a peer may already own one half of the join. Its
// clocks are unchanged even when its original slot now belongs to a peer.
#[cfg(any(test, unix))]
pub(crate) fn installed_appends(before: &[u8], after: &[u8]) -> Option<PageChanges> {
    let [missing, added] = appends(before, after)?;
    if !missing.is_empty() || added.is_empty() {
        return None;
    }
    Some(PageChanges {
        added: added
            .into_iter()
            .map(|p| p["id"].as_str().unwrap().to_owned())
            .collect(),
        ..Default::default()
    })
}

// Compare by page ID. Several edits can arrive together after a tablet reconnects.
pub fn check_catalogue(prior: &[u8], next: &[u8]) -> Option<PageChanges> {
    if initialized_view(prior, next).is_some() || same_page_structure(prior, next).ok()? {
        return Some(PageChanges::default());
    }
    let mut old: Value = serde_json::from_slice(prior).ok()?;
    let mut new: Value = serde_json::from_slice(next).ok()?;
    // A native save can open the new page, update the file size, or scroll
    // at the same time. Do not waive any difference on an unknown layout.
    if let (Some((a, _)), Some((b, _))) =
        (structure(old.clone(), false), structure(new.clone(), false))
    {
        (old, new) = (a, b);
    }
    let cover = |v: &Value| {
        let ids = live_order(v)?;
        if v.get("pageCount")
            .is_some_and(|n| n.as_u64() != Some(ids.len() as u64))
        {
            return None;
        }
        if v["coverPageNumber"] == -1 {
            return Some(String::new());
        }
        let index = v.get("coverPageNumber").map_or(Some(0), Value::as_u64)?;
        ids.get(usize::try_from(index).ok()?).cloned()
    };
    let old_cover = cover(&old)?;
    // Once the old cover is retired a subsequent reorder can move its successor.
    if cover(&new)? != old_cover && (old_cover.is_empty() || live_order(&new)?.contains(&old_cover))
    {
        return None;
    }
    let (_, prior_slots) = authors(old["cPages"]["uuids"].as_array()?)?;
    let counter = clock(old["cPages"]["pages"].as_array()?, &prior_slots, true)?;
    let registry = new["cPages"]["uuids"].as_array()?;
    let (_, slots) = authors(registry)?;
    let added = registry.strip_prefix(old["cPages"]["uuids"].as_array()?.as_slice())?;
    let max = prior_slots.into_iter().max().unwrap_or(0);
    for (author, slot) in added.iter().zip(max + 1..) {
        if author.as_object()?.len() != 2 || author["second"] != slot {
            return None;
        }
    }
    for field in ["coverPageNumber", "pageCount"] {
        if let Some(v) = new.get(field) {
            old[field] = v.clone();
        }
    }
    old["cPages"]["uuids"] = new["cPages"]["uuids"].clone();
    let mut before = HashMap::new();
    let Value::Array(original) = old["cPages"]["pages"].take() else {
        return None;
    };
    for page in original {
        before.insert(page["id"].as_str()?.to_owned(), page);
    }
    let after = new["cPages"]["pages"].take();
    let mut changes = PageChanges {
        templates_only: true,
        ..Default::default()
    };
    let mut clocks = HashSet::new();
    for page in after.as_array()? {
        let id = page["id"].as_str()?;
        let mut prior = match before.remove(id) {
            Some(p) if p == *page => continue,
            Some(p) if !deleted(&p)? => p,
            Some(_) => return None,
            None => {
                if !page["template"]["value"].is_string() || position(page).is_none() {
                    return None;
                }
                changes.added.insert(id.to_owned());
                json!({"id":id})
            }
        };
        for field in ["idx", "deleted", "template"] {
            if prior.get(field) == page.get(field) {
                continue;
            }
            changes.templates_only &= field == "template";
            let register = &page[field];
            let (owner, version) = revision(register)?;
            if !slots.contains(&owner)
                || register["timestamp"] != format!("{owner}:{version}")
                || !(counter + 1..1 << 48).contains(&version)
                || !clocks.insert((owner, version))
            {
                return None;
            }
            match field {
                "deleted" if deleted(page)? => {
                    changes.retired.insert(id.to_owned());
                }
                "idx" if position(page).is_some() => {}
                "template"
                    if changes.added.contains(id)
                        || register["value"].as_str().is_some_and(template_name) => {}
                _ => return None,
            }
            prior[field]["timestamp"] = register["timestamp"].clone();
            prior[field]["value"] = register["value"].clone();
        }
        if prior != *page {
            return None;
        }
    }
    (old == new && before.is_empty() && !clocks.is_empty()).then_some(changes)
}

/// Identify a directory member while its ink may still be downloading.
/// This validates the catalogue and source, never permission to publish a save.
pub fn inventory_kind(
    content: &Value,
    has: impl Fn(&str) -> bool,
) -> Result<(&str, Vec<String>), &'static str> {
    let pages = document_order(content).ok_or(crate::INVALID)?;
    let (pdf, epub) = (has("pdf"), has("epub"));
    let actual = document_kind(content).ok_or(crate::INVALID)?;
    let ready = match actual {
        "notebook" => {
            !pdf && !epub
                && content
                    .get("pageCount")
                    .is_none_or(|n| n.as_u64().is_some_and(|n| n <= pages.len() as u64))
        }
        "pdf" => pdf && !epub,
        "epub" => epub,
        _ => false,
    };
    ready.then_some((actual, pages)).ok_or(crate::INVALID)
}

// A PDF or EPUB can have pages with no annotations.
pub fn complete(
    content: &Value,
    kind: Option<&str>,
    has: impl Fn(&str) -> bool,
) -> Result<(), &'static str> {
    let (actual, pages) = inventory_kind(content, &has)?;
    if kind.is_some_and(|k| k != actual)
        || actual == "notebook" && pages.iter().any(|id| !has(&format!("{id}/ink")))
    {
        return Err(crate::INVALID);
    }
    Ok(())
}

pub fn document_parent(value: &Value) -> Option<&str> {
    if value["type"] != "DocumentType" || value.get("deleted").is_some_and(|v| v != false) {
        return None;
    }
    value["parent"].as_str().filter(|p| p.is_empty() || uuid(p))
}

fn timestamp(raw: &Value) -> Option<u64> {
    let s = raw.as_str()?;
    s.bytes().all(|b| b.is_ascii_digit()).then_some(())?;
    s.parse().ok()
}

// A reading location belongs to its open time. Firmware uses -1 for a
// document without a selected page.
fn reading(m: &Value) -> Option<(Option<u64>, Option<i64>)> {
    // Older imports can be missing either field.
    let time = match m.get("lastOpened") {
        Some(t) => Some(timestamp(t)?),
        None => None,
    };
    let page = match m.get("lastOpenedPage") {
        Some(p) => Some(
            p.as_i64()
                .filter(|&i| (-1..=i32::MAX as i64).contains(&i))?,
        ),
        None => None,
    };
    Some((time, page))
}

fn stamps(m: &Value) -> Option<(u64, u64)> {
    let version = m.get("version").map_or(Some(1), Value::as_u64)?;
    let modified = m.get("lastModified").map_or(Some(0), timestamp)?;
    (version < u64::MAX).then_some((version, modified))
}

// Delivery and reconciliation must agree on the fields a move may change.
fn update(base: &Value, after: &Value) -> Option<(u64, u64)> {
    document_parent(base)?;
    document_parent(after)?;
    if after["visibleName"].as_str()?.is_empty() {
        return None;
    }
    let (old, time) = stamps(base)?;
    let (new, modified) = stamps(after)?;
    let changed = base["visibleName"] != after["visibleName"] || base["parent"] != after["parent"];
    // A native rename or move can advance just lastModified. If a version
    // is present, require one clock to advance and neither to go back.
    let versioned = base.get("version").is_some() || after.get("version").is_some();
    reading(after)?;
    if new < old
        || modified < time
        || (changed && versioned && new == old && modified == time)
        || ["pinned", "new"]
            .iter()
            .any(|k| after.get(k).is_some_and(|v| !v.is_boolean()))
    {
        return None;
    }
    let mut value = base.clone();
    for key in [
        "parent",
        "visibleName",
        "version",
        "lastModified",
        "lastOpened",
        "lastOpenedPage",
        "pinned",
        "new",
    ] {
        if let Some(v) = after.get(key) {
            value[key] = v.clone();
        }
    }
    (value == *after).then_some((new, modified))
}

pub fn metadata_parent(prior: &[u8], next: &[u8]) -> Option<String> {
    let before = serde_json::from_slice(prior).ok()?;
    let after = serde_json::from_slice(next).ok()?;
    update(&before, &after)?;
    if reading(&after)?.0 < reading(&before)?.0 {
        return None;
    }
    Some(document_parent(&after)?.to_owned())
}

// An enrollment or cloud sidecar carries a complete file. Only reading
// clocks may differ without evidence of the original rename or move.
#[cfg(any(test, unix))]
fn same_document(left: &Value, right: &Value) -> Option<()> {
    same_listing(left, right)?.then_some(())
}

pub(crate) const LISTING: [&str; 4] = ["parent", "visibleName", "pinned", "new"];

// Validate both documents even when their clocks move independently.
// A different listing is a valid competing copy. Other changes need
// their own proof before either registration or private capture.
#[cfg(any(test, unix))]
fn same_listing(left: &Value, right: &Value) -> Option<bool> {
    let identity = |m: &Value| {
        update(m, m)?;
        let mut identity = m.as_object()?.clone();
        for k in ["lastOpened", "lastOpenedPage", "version", "lastModified"]
            .into_iter()
            .chain(LISTING)
        {
            identity.remove(k);
        }
        Some(identity)
    };
    (identity(left)? == identity(right)?)
        .then(|| LISTING.iter().all(|k| left.get(*k) == right.get(*k)))
}

#[cfg(unix)]
pub(crate) fn matching_listing(prior: &[u8], incoming: &[u8]) -> Option<bool> {
    same_listing(
        &serde_json::from_slice(prior).ok()?,
        &serde_json::from_slice(incoming).ok()?,
    )
}

// Remember which fields changed between two identical-looking listings.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn changed_fields(before: &[u8], after: &[u8]) -> Result<u8, &'static str> {
    let parse = |bytes| serde_json::from_slice::<Value>(bytes).map_err(|_| "Invalid listing");
    let (a, b) = (parse(before)?, parse(after)?);
    let mut changed = 0;
    for (i, key) in LISTING.iter().enumerate() {
        if a[key] != b[key] {
            changed |= 1 << i;
        }
    }
    Ok(changed)
}

#[cfg(all(test, unix))]
#[test]
fn stock_alignment_never_rewinds_a_template_or_drops_a_tombstone() {
    let [page, retired, actor] = [1, 2, 3].map(|n| format!("{n:08}-1111-4111-8111-111111111111"));
    let mut doc = json!({"fileType":"notebook","formatVersion":2,"pageCount":1,
        "cPages":{"uuids":[{"first":actor,"second":1}],"pages":[{"id":page,
            "idx":{"timestamp":"1:2","value":"aa"},"template":{"timestamp":"1:1","value":"Blank"}}]}});
    let blank = doc.to_string().into_bytes();
    let grid = set_template(&blank, &page, "Grid", &actor).unwrap();
    assert!(same_stock_sheets(&grid, &blank));
    assert!(!same_stock_sheets(&blank, &grid));
    let listing = br#"{"type":"DocumentType","parent":"","visibleName":"Book","lastModified":"5"}"#;
    assert_eq!(
        paired_layout(&blank, &grid, listing, listing).as_ref(),
        Some(&grid)
    );
    let blank_again = set_template(&grid, &page, "Blank", &actor).unwrap();
    assert!(!same_stock_sheets(&blank, &blank_again));
    for picked in [&grid, &blank_again] {
        let mut rotated: Value = serde_json::from_slice(picked).unwrap();
        rotated["orientation"] = "landscape".into();
        rotated["coverPageNumber"] = 0.into();
        // Same author, different local slot.
        rotated["cPages"]["uuids"][0]["second"] = 3.into();
        let row = &mut rotated["cPages"]["pages"][0];
        for field in ["idx", "template"] {
            let (_, n) = revision(&row[field]).unwrap();
            row[field]["timestamp"] = format!("3:{n}").into();
        }
        assert_eq!(
            paired_layout(&blank, rotated.to_string().as_bytes(), listing, listing).as_ref(),
            Some(picked)
        );
    }

    doc["cPages"]["pages"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":retired,"deleted":{"timestamp":"1:3","value":1}}));
    let stock = doc.to_string().into_bytes();
    assert_eq!(notebook_pages(&stock), notebook_pages(&blank));
    assert!(!same_stock_sheets(&blank, &stock));
    assert!(same_stock_sheets(&stock, &blank));
}

#[cfg(all(test, unix))]
#[test]
fn stock_slots_are_local_but_author_and_clock_are_not() {
    let [page, a, b] = [1, 2, 3].map(|n| format!("{n:08}-1111-4111-8111-111111111111"));
    let doc = |first: &str, second: &str, position: &str, template: &str, name: &str| {
        json!({"fileType":"notebook","formatVersion":2,"pageCount":1,
            "cPages":{"uuids":[{"first":first,"second":1},{"first":second,"second":2}],
                "pages":[{"id":page,"idx":{"timestamp":position,"value":"aa"},
                    "template":{"timestamp":template,"value":name}}]}})
        .to_string()
        .into_bytes()
    };
    let stock = doc(&a, &b, "1:1", "2:1", "Blank");
    let live = doc(&b, &a, "2:1", "2:3", "Blank");
    assert!(same_stock_sheets(&live, &stock));
    assert!(!same_stock_sheets(&stock, &live));
    for other in [
        doc(&b, &a, "1:1", "2:3", "Blank"),
        doc(&b, &a, "2:1", "2:1", "Blank"),
        doc(&b, &a, "2:1", "2:3", "Grid"),
        doc(&a, &b, "1:1", "2:1", "Grid"),
    ] {
        assert!(!same_stock_sheets(&other, &stock));
    }
}

#[cfg(all(test, unix))]
#[test]
fn stock_template_picks_need_unique_registered_clocks() {
    let [one, two, a, b] = [1, 2, 3, 4].map(|n| format!("{n:08}-1111-4111-8111-111111111111"));
    let doc = |first: &str, second: &str| {
        json!({"fileType":"notebook","formatVersion":2,"pageCount":2,
        "cPages":{"uuids":[{"first":a,"second":1},{"first":b,"second":2}],
            "pages":[
                {"id":one,"idx":{"timestamp":"1:1","value":"aa"},
                    "template":{"timestamp":first,"value":"Blank"}},
                {"id":two,"idx":{"timestamp":"1:3","value":"bb"},
                    "template":{"timestamp":second,"value":"Blank"}}
            ]}})
        .to_string()
        .into_bytes()
    };
    // Reordering the author table requires the UUID-based comparison.
    let mut old: Value = serde_json::from_slice(&doc("1:2", "1:4")).unwrap();
    old["cPages"]["uuids"].as_array_mut().unwrap().reverse();
    let stock = old.to_string().into_bytes();
    assert!(!same_stock_sheets(&doc("1:5", "1:5"), &stock));
    assert!(!same_stock_sheets(&doc("0:5", "1:6"), &stock));
    assert!(same_stock_sheets(&doc("1:5", "2:5"), &stock));
}

#[cfg(all(test, unix))]
#[test]
fn layout_ties_are_broken_only_for_the_same_archived_notebook() {
    let pages = [1, 2].map(|n| PageEntry {
        id: format!("{n:08}-1111-4111-8111-111111111111"),
        last_modified: None,
        template: Some("Blank".into()),
        native_index: None,
        file_index: None,
    });
    let (meta, live) = create("Book", "", 10, 15, &pages, None).unwrap();
    let accepts = |b: &Value, n: &Value| {
        paired_layout(
            live.to_string().as_bytes(),
            b.to_string().as_bytes(),
            meta.to_string().as_bytes(),
            n.to_string().as_bytes(),
        )
        .is_some()
    };
    let base = live.to_string();
    let actor = "33333333-1111-4111-8111-111111111111";
    let one = set_template(base.as_bytes(), &pages[0].id, "Grid", &pages[0].id).unwrap();
    let two = set_template(base.as_bytes(), &pages[1].id, "Lines", actor).unwrap();
    let two = set_template(&two, &pages[1].id, "Dots", actor).unwrap();
    let metadata = meta.to_string();
    let reconcile =
        |stock| paired_layout(&two, stock, metadata.as_bytes(), metadata.as_bytes()).unwrap();
    let merged = reconcile(&one);
    assert_eq!(merged, reconcile(&merged));
    assert!(check_catalogue(&two, &merged).unwrap().templates_only);
    let agreed: Value = serde_json::from_slice(&merged).unwrap();
    assert_eq!(agreed["cPages"]["pages"][0]["template"]["value"], "Grid");
    assert_eq!(agreed["cPages"]["pages"][1]["template"]["value"], "Dots");
    let mut repositioned = live.clone();
    repositioned["cPages"]["pages"][0]["idx"] = json!({"timestamp":"1:100","value":"aa"});
    assert!(accepts(&repositioned, &meta));
    let mut stock = live.clone();
    stock["orientation"] = "landscape".into();
    stock["coverPageNumber"] = 1.into();
    stock["cPages"]["pages"][1]["template"]["value"] = "Grid".into();
    assert!(accepts(&stock, &meta));
    let mut newer = meta.clone();
    newer["lastModified"] = "16".into();
    assert!(!accepts(&stock, &newer));
    newer["lastModified"] = "12".into();
    assert!(accepts(&stock, &newer));
    newer["visibleName"] = "Moved".into();
    assert!(!accepts(&stock, &newer));
    for (path, value) in [
        ("/tags", json!(["Private"])),
        ("/orientation", json!("other")),
        ("/cPages/pages/0/idx/value", json!("zz")),
        ("/cPages/pages/0/template/timestamp", json!("3:4")),
        (
            "/cPages/pages/0/id",
            json!("55555555-1111-4111-8111-111111111111"),
        ),
    ] {
        let mut b = stock.clone();
        *b.pointer_mut(path).unwrap() = value;
        assert!(!accepts(&b, &meta), "{path}");
    }
    let mut tombstone = stock["cPages"]["pages"][1].clone();
    tombstone["id"] = "55555555-1111-4111-8111-111111111111".into();
    tombstone["deleted"] = json!({"timestamp":"1:4","value":1});
    stock["cPages"]["pages"]
        .as_array_mut()
        .unwrap()
        .push(tombstone);
    assert!(!accepts(&stock, &meta));
}

#[cfg(all(test, unix))]
#[test]
fn generated_stock_requires_the_exact_projection_and_matching_listing() {
    let [one, two, author] = [1, 2, 3].map(|n| format!("{n:08}-1111-4111-8111-111111111111"));
    let pages = [&one, &two].map(|id| PageEntry {
        id: id.clone(),
        last_modified: None,
        template: Some("Grid".into()),
        native_index: None,
        file_index: None,
    });
    let (mut meta, mut editor) = create("Book", "", 1, 5, &pages, None).unwrap();
    let (mut observed, mut stock) = create("Book", "", 10, 5, &pages, None).unwrap();
    editor["coverPageNumber"] = (-1).into();
    editor["cPages"]["uuids"][0]["first"] = author.into();
    meta["lastOpened"] = "0".into();
    let accepts = |a: &Value, b: &Value, m: &Value, n: &Value| {
        generated_stock_copy(
            a.to_string().as_bytes(),
            b.to_string().as_bytes(),
            m.to_string().as_bytes(),
            n.to_string().as_bytes(),
        )
    };
    assert!(accepts(&editor, &stock, &meta, &observed));
    assert!(accepts(&editor, &stock, &meta, &meta));
    assert!(!accepts(&stock, &editor, &observed, &meta));
    assert!(same_listing(&meta, &observed).is_none());
    for (key, value) in [
        ("createdTime", json!("01")),
        ("lastModified", json!("05")),
        ("version", json!(0)),
    ] {
        let mut changed = meta.clone();
        changed[key] = value;
        assert!(!accepts(&editor, &stock, &changed, &observed));
    }
    let mut missing = meta.clone();
    missing.as_object_mut().unwrap().remove("lastModified");
    let mut zero = observed.clone();
    zero["lastModified"] = "0".into();
    assert!(!accepts(&editor, &stock, &missing, &zero));
    for m in [&mut meta, &mut observed] {
        m["lastOpenedPage"] = 1.into();
        m["lastOpened"] = "12".into();
    }
    meta["version"] = 4.into();
    observed["version"] = 2.into();
    for c in [&mut editor, &mut stock] {
        c["cPages"]["lastOpened"]["value"] = two.clone().into();
    }
    assert!(accepts(&editor, &stock, &meta, &observed));
    assert!(accepts(&editor, &stock, &meta, &meta));
    for (path, value) in [
        ("/cPages/pages/0/template/value", json!("Blank")),
        ("/cPages/pages/0/idx/value", json!("az")),
        ("/cPages/pages/1/template/timestamp", json!("1:3")),
        ("/cPages/lastOpened/value", json!(one)),
        ("/coverPageNumber", json!(-1)),
        ("/tags", json!(["Important"])),
    ] {
        let mut changed = stock.clone();
        *changed.pointer_mut(path).unwrap() = value;
        assert!(!accepts(&editor, &changed, &meta, &observed));
        assert!(!accepts(&editor, &changed, &meta, &meta));
    }
    for (key, value) in [
        ("version", json!(5)),
        ("createdTime", json!("0")),
        ("visibleName", json!("New")),
        ("parent", json!(one)),
        ("lastModified", json!("6")),
        ("lastOpened", json!("14")),
        ("lastOpenedPage", json!(0)),
        ("unknown", json!(true)),
    ] {
        let mut changed = observed.clone();
        changed[key] = value;
        assert!(!accepts(&editor, &stock, &meta, &changed));
    }
}

#[cfg(all(test, unix))]
#[test]
fn adding_a_note_sheet_never_moves_existing_annotations_to_other_paper() {
    let [a, b, note, next] = [1, 2, 3, 4].map(|i| format!("{i:08}-1111-4111-8111-111111111111"));
    let v1 = json!({"fileType":"pdf","formatVersion":1,"originalPageCount":2,"pageCount":2,
        "coverPageNumber":1,"pages":[a,b],"redirectionPageMap":[0,1]});
    let mut v2 = json!({"fileType":"pdf","formatVersion":2,"pageCount":2,"coverPageNumber":1,
        "cPages":{"original":{"value":2,"timestamp":"1:1"},"uuids":[{"first":a,"second":1}],
        "pages":[{"id":a,"idx":{"value":"ba","timestamp":"1:2"},"redir":{"value":0,"timestamp":"1:2"}},
                 {"id":b,"idx":{"value":"bc","timestamp":"1:2"},"redir":{"value":1,"timestamp":"1:2"}}]}});
    let place = |old: &Value, new: &Value| {
        let from = old.to_string();
        let to = new.to_string();
        assert!(check_catalogue(from.as_bytes(), to.as_bytes()).is_none());
        installed_pdf_notes(from.as_bytes(), to.as_bytes()).map(|p| p.added)
    };
    assert_eq!(place(&v1, &v2), Some(HashSet::new()));
    let prior = v2.clone();
    v2["pageCount"] = 3.into();
    v2["coverPageNumber"] = 2.into();
    v2["cPages"]["pages"].as_array_mut().unwrap().push(json!({
        "id":note, "idx":{"value":"bb","timestamp":"1:2"},
        "template":{"value":"Blank","timestamp":"1:2"}}));
    for before in [&v1, &prior] {
        assert_eq!(place(before, &v2), Some(HashSet::from([note.clone()])));
        for (path, bad) in [
            ("/cPages/original/value", json!(3)),
            ("/cPages/pages/0/redir/value", json!(1)),
            ("/cPages/pages/0/id", json!(next)),
            ("/cPages/pages/1/idx/value", json!("aa")),
            ("/cPages/pages/2/id", json!(a)),
            ("/cPages/pages/2/idx/value", json!("bc")),
            ("/cPages/pages/2/template/timestamp", json!("2:4")),
            ("/cPages/pages/2/template/timestamp", json!("0:1")),
            ("/cPages/pages/2/idx/timestamp", json!("1:0")),
            ("/coverPageNumber", json!(1)),
            ("/pageCount", json!(2)),
            ("/fileType", json!("epub")),
        ] {
            let mut changed = v2.clone();
            *changed.pointer_mut(path).unwrap() = bad;
            assert!(place(before, &changed).is_none(), "{path}");
        }
        for field in ["redir", "deleted", "unknown"] {
            let mut changed = v2.clone();
            changed["cPages"]["pages"][2][field] = json!({"value":0,"timestamp":"1:3"});
            assert!(place(before, &changed).is_none(), "{field}");
        }
    }
    let mut malformed = prior.clone();
    let mut still_bad = v2.clone();
    for doc in [&mut malformed, &mut still_bad] {
        doc["cPages"]["pages"][1]["redir"]["value"] = 2.into();
    }
    assert!(place(&malformed, &still_bad).is_none());
    let mut more = v2.clone();
    more["pageCount"] = 4.into();
    more["cPages"]["pages"].as_array_mut().unwrap().push(json!({
        "id":next, "idx":{"value":"bd","timestamp":"1:6"},
        "template":{"value":"Blank","timestamp":"1:6"}}));
    assert_eq!(place(&v2, &more), Some(HashSet::from([next])));
    more["cPages"]["pages"][2]["template"]["timestamp"] = json!("1:8");
    assert!(place(&v2, &more).is_none());
}

#[cfg(all(test, unix))]
#[test]
fn stock_pdf_metadata_can_be_filled_but_never_overwritten() {
    let page = "40000000-0000-0000-0000-000000000000";
    let live = json!({"formatVersion":2,"fileType":"pdf","documentMetadata":{"title":"A"},
        "cPages":{"uuids":[],"original":{"value":1,"timestamp":"0:1"},
        "pages":[{"id":page,"idx":{"value":"aa","timestamp":"0:2"},
            "redir":{"value":0,"timestamp":"0:3"}}]}})
    .to_string()
    .into_bytes();
    let mut stock = json!({"formatVersion":1,"fileType":"pdf","pages":[page],
        "originalPageCount":1,"documentMetadata":{}});
    assert!(same_stock_sheets(&live, stock.to_string().as_bytes()));
    stock["documentMetadata"]["title"] = "B".into();
    assert!(!same_stock_sheets(&live, stock.to_string().as_bytes()));
}

#[cfg(all(test, unix))]
#[test]
fn first_open_preserves_page_identity_template_and_clock() -> std::io::Result<()> {
    let page = "40000000-0000-0000-0000-000000000000";
    let author = "50000000-0000-0000-0000-000000000000";
    let mut doc = json!({"fileType":"notebook","formatVersion":2,"pageCount":1,
        "cPages":{"uuids":[{"first":page,"second":1}],"pages":[{"id":page,
            "idx":{"timestamp":"1:2","value":"ba"},"template":{"timestamp":"1:1","value":"Blank"}}]}});
    let old = doc.to_string();
    let accepts = |v: &Value| initialized_view(old.as_bytes(), v.to_string().as_bytes()).is_some();
    doc["cPages"]["uuids"]
        .as_array_mut()
        .unwrap()
        .push(json!({"first":author,"second":2}));
    doc["cPages"]["pages"][0]["idx"]["timestamp"] = "2:2".into();
    doc["cPages"]["pages"][0]["template"]["timestamp"] = "2:1".into();
    doc["zoomMode"] = "bestFit".into();
    doc["pageTags"] = json!([]);
    assert!(accepts(&doc));
    // The same transition must propagate through the journal and install
    // on a second writer, not just pass the first tablet's enrollment.
    let home = tempfile::tempdir()?;
    let mut log =
        crate::Journal::open(home.path(), crate::Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let [live, reader, tablet] = [1, 2, 3].map(|i| format!("{i:02}").repeat(16));
    log.capture(
        &live,
        [Ok(("content".into(), old.as_bytes().to_vec()))],
        || Ok(()),
    )?;
    let base = log.head(&live).unwrap();
    log.confirm(&log.inventory())?;
    log.attach(&reader, crate::Provenance::Editor, Some(&base))?;
    log.attach(&tablet, crate::Provenance::Stock, Some(&base))?;
    let opened = doc.to_string();
    log.capture(
        &tablet,
        [Ok(("content".into(), opened.as_bytes().to_vec()))],
        || Ok(()),
    )?;
    log.confirm(&log.inventory())?;
    let install = log.delivery(&reader, false)?.unwrap();
    assert!(log.matches_entry(&install.source, "content", opened.as_bytes()));
    assert!(log
        .installation_pages(&install, old.as_bytes(), opened.as_bytes())
        .is_some());
    for (path, value) in [
        ("/cPages/pages/0/id", author),
        ("/cPages/pages/0/template/value", "Grid"),
        ("/cPages/pages/0/idx/timestamp", "2:3"),
        ("/cPages/pages/0/idx/value", "bb"),
    ] {
        let mut changed = doc.clone();
        *changed.pointer_mut(path).unwrap() = value.into();
        assert!(!accepts(&changed));
    }
    doc["pageTags"] = json!([{"name":"Important"}]);
    assert!(!accepts(&doc));
    Ok(())
}

#[test]
fn a_partial_notebook_is_not_a_complete_inventory() {
    let id = "40000000-0000-0000-0000-000000000000";
    let retired = "50000000-0000-0000-0000-000000000000";
    let ink = format!("{id}/ink");
    for mut doc in [
        json!({"fileType":"notebook","formatVersion":1,"pages":[id]}),
        json!({"fileType":"notebook","formatVersion":2,"coverPageNumber":-1,
            "cPages":{"pages":[{"id":retired,"deleted":{"value":1}},{"id":id,"idx":{"value":"aa"}}]}}),
    ] {
        let ready = |v: &Value| complete(v, None, |k| k == ink).is_ok();
        assert!(ready(&doc));
        let explicit = doc.clone();
        doc.as_object_mut().unwrap().remove("fileType");
        assert!(ready(&doc));
        assert!(complete(&doc, None, |key| key == ink || key == "epub").is_err());
        doc["fileType"] = json!("");
        assert!(ready(&doc));
        doc["fileType"] = json!("unknown");
        assert!(!ready(&doc));
        doc = explicit;
        doc["pageCount"] = json!(1);
        assert!(ready(&doc));
        doc["pageCount"] = json!(2);
        assert!(!ready(&doc));
    }
    let inserted = json!({"fileType":"notebook", "pageCount":1, "formatVersion":2,
        "cPages":{"pages":[{"id":id,"idx":{"value":"aa"}},{"id":retired,"idx":{"value":"ab"}}]}});
    assert!(complete(&inserted, None, |k| k.ends_with("/ink")).is_ok());
    assert!(complete(&inserted, None, |k| k == ink).is_err());
}

#[test]
fn reading_a_source_does_not_enable_notebook_reordering() {
    let id = "40000000-0000-0000-0000-000000000000";
    let mut legacy = json!({"fileType":"epub","pages":[id],"redirectionPageMap":[0]});
    assert_eq!(document_order(&legacy).unwrap(), [id]);
    assert!(complete(&legacy, None, |k| k == "epub").is_ok());
    assert!(live_order(&legacy).is_none());
    legacy["redirectionPageMap"] = json!([-2]);
    assert!(document_order(&legacy).is_none());
    let mut pdf = json!({"fileType":"pdf","formatVersion":2,
        "cPages":{"pages":[{"id":id,"idx":{"value":"aa"},"redir":{"value":0}}]}});
    assert_eq!(document_order(&pdf).unwrap(), [id]);
    assert!(complete(&pdf, None, |k| k == "pdf").is_ok());
    assert!(live_order(&pdf).is_none());
    pdf["cPages"]["pages"][0]["id"] = json!("../other");
    assert!(document_order(&pdf).is_none());
}

#[test]
fn metadata_stamps_cannot_hide_other_changes() {
    use serde_json::json;
    let start = json!({"type":"DocumentType","parent":"","visibleName":"Notes","lastModified":"4"});
    let accepts = |changes: Value| {
        let mut next = start.clone();
        next.as_object_mut()
            .unwrap()
            .extend(changes.as_object().unwrap().clone());
        metadata_parent(start.to_string().as_bytes(), next.to_string().as_bytes()).is_some()
    };
    assert!(accepts(json!({"lastModified":"5"})));
    assert!(accepts(
        json!({"visibleName":"Renamed","lastOpened":"5","lastOpenedPage":-1})
    ));
    assert!(accepts(json!({"lastOpened":"6"})));
    assert!(!accepts(json!({"lastOpened":"+5"})));
    assert!(accepts(json!({"lastOpenedPage":2})));
    assert!(!accepts(json!({"pinned":1})));
    assert!(!accepts(json!({"lastOpened":"6","lastOpenedPage":-2})));
    assert!(accepts(json!({"version":2,"visibleName":"Renamed"})));
    assert!(!accepts(
        json!({"version":1,"parent":"01b7c47a-d1c2-4c13-848c-95951cfe149b"})
    ));
    assert!(!accepts(json!({"version":2,"parent":"bad"})));
    assert!(!accepts(json!({"version":2,"lastModified":"3"})));
    assert!(!accepts(json!({"version":2,"deleted":true})));
    assert!(!accepts(json!({"version":2,"other":true})));
    assert!(!accepts(json!({"version":u64::MAX})));

    // The desktop app advances lastModified but can leave version unchanged.
    let old =
        br#"{"type":"DocumentType","parent":"","visibleName":"A","version":2,"lastModified":"4"}"#;
    let named =
        br#"{"type":"DocumentType","parent":"","visibleName":"B","version":2,"lastModified":"5"}"#;
    assert_eq!(
        joined_metadata(old, named, old).as_deref(),
        Some(named.as_slice())
    );
    assert!(metadata_parent(named, old).is_none());
}

/// Every writer starts from the same signed base. Delivering in either
/// direction must produce the same native projection, including registers.
#[cfg(test)]
fn joined(base: &[(&str, &[u8])], writers: &[&[(&str, &[u8])]]) -> crate::log::Log {
    use crate::log::{Batch, Log};
    let mut log = Log::new(crate::Vault::new(&[9; 16], &[19; 32]).unwrap());
    let mut initial = Batch::default();
    for &(name, bytes) in base {
        initial
            .put(name.to_string(), None, Some(bytes.to_vec()))
            .unwrap();
    }
    let start = log
        .prepare(
            crate::log::WriteContext::new(&[1; 32], 1, (0, 0), 1, 0),
            "edit",
            initial,
        )
        .unwrap();
    log.receive(&start.save, &start.objects).unwrap();
    let mut saves = Vec::new();
    for (i, &writer) in writers.iter().enumerate() {
        let mut delta = Batch::default();
        for &(name, bytes) in writer {
            let prior = base
                .iter()
                .find(|(k, _)| *k == name)
                .map(|(_, b)| b.to_vec());
            delta
                .put(name.to_string(), prior, Some(bytes.to_vec()))
                .unwrap();
        }
        saves.push(
            log.prepare(
                crate::log::WriteContext::new(&[2 + i as u8; 32], 1, (0, 0), 2 + i as u64, 0),
                "edit",
                delta,
            )
            .unwrap(),
        );
    }
    let mut backwards = log.clone();
    for save in &saves {
        log.receive(&save.save, &save.objects).unwrap();
    }
    for save in saves.iter().rev() {
        backwards.receive(&save.save, &save.objects).unwrap();
    }
    assert_eq!(log.state_hash(), backwards.state_hash());
    log
}

#[cfg(test)]
fn joined_metadata(base: &[u8], a: &[u8], b: &[u8]) -> Option<Vec<u8>> {
    joined(
        &[("metadata", base)],
        &[&[("metadata", a)], &[("metadata", b)]],
    )
    .read("", "metadata", |_| Err("unexpected chunk"))
    .ok()?
}

#[cfg(test)]
fn joined_content(base: &[u8], writers: &[&[u8]]) -> Vec<u8> {
    let edits: Vec<_> = writers.iter().map(|&b| [("content", b)]).collect();
    let inputs: Vec<_> = edits.iter().map(|pair| pair.as_slice()).collect();
    joined(&[("content", base)], &inputs)
        .read("", "content", |_| Err("unexpected chunk"))
        .unwrap()
        .unwrap()
}

#[test]
fn renaming_and_moving_commute() {
    let metadata = |name, parent, version| {
        serde_json::to_vec(&serde_json::json!({
            "type":"DocumentType", "parent":parent, "visibleName":name, "version":version
        }))
        .unwrap()
    };
    let base = metadata("A", "", 1u64);
    let moved = metadata("A", "01b7c47a-d1c2-4c13-848c-95951cfe149b", 3);
    let named = metadata("B", "", 2);
    for (a, b) in [(&moved, &named), (&named, &moved)] {
        assert_eq!(
            joined_metadata(&base, a, b),
            Some(metadata("B", "01b7c47a-d1c2-4c13-848c-95951cfe149b", 4))
        );
    }
    assert_eq!(
        joined_metadata(&base, &named, &metadata("C", "", 2)),
        Some(metadata("C", "", 3))
    );
    assert_eq!(
        joined_metadata(&base, &moved, &metadata("B", "", u64::MAX - 1)),
        None
    );
    let base = br#"{"type":"DocumentType","parent":"","visibleName":"A","lastOpened":"9","lastOpenedPage":8}"#;
    let moved = br#"{"type":"DocumentType","parent":"01b7c47a-d1c2-4c13-848c-95951cfe149b","visibleName":"A","lastOpened":"10","lastOpenedPage":2}"#;
    let named = br#"{"type":"DocumentType","parent":"","visibleName":"B","lastOpened":"9","lastOpenedPage":8,"pinned":true}"#;
    let recent = br#"{"type":"DocumentType","parent":"","visibleName":"A","lastOpened":"11","lastOpenedPage":1}"#;
    assert!(metadata_parent(recent, moved).is_none());
    let older = joined_metadata(recent, moved, named).unwrap();
    let result: Value = serde_json::from_slice(&older).unwrap();
    assert_eq!(result["lastOpened"], "11");
    assert_eq!(result["lastOpenedPage"], 1);
    let turn = br#"{"type":"DocumentType","parent":"","visibleName":"A","lastOpened":"9","lastOpenedPage":1}"#;
    let merged = joined_metadata(base, turn, named).unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&merged).unwrap()["lastOpenedPage"],
        1
    );
    for (a, b) in [
        (moved.as_slice(), named.as_slice()),
        (named.as_slice(), moved.as_slice()),
    ] {
        let merged = joined_metadata(base, a, b).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&merged).unwrap(),
            json!({
                "type":"DocumentType","parent":"01b7c47a-d1c2-4c13-848c-95951cfe149b","visibleName":"B",
                "lastOpened":"10","lastOpenedPage":2,"pinned":true
            })
        );
    }
}

#[test]
fn retiring_pages_leaves_surviving_positions_and_clocks_untouched() {
    let [a, b, c, d, actor] =
        [1, 2, 3, 4, 5].map(|n| format!("{n:08}-1111-4111-8111-111111111111"));
    let original = json!({"fileType":"notebook","formatVersion":2,"coverPageNumber":2,
    "cPages":{"uuids":[], "pages":[
        {"id":a,"idx":{"value":"ba","timestamp":"0:1"}},
        {"id":b,"idx":{"value":"bb","timestamp":"0:2"}},
        {"id":c,"idx":{"value":"bc","timestamp":"0:3"}},
        {"id":d,"idx":{"value":"bd","timestamp":"0:4"}}
    ]}});
    let remove = |doc: &Value, id: &str| {
        let order = live_order(doc)
            .unwrap()
            .into_iter()
            .filter(|key| key != id)
            .collect();
        let bytes = revise_pages(
            doc.to_string().as_bytes(),
            order,
            &actor,
            None,
            Some(id.into()),
        )
        .unwrap();
        serde_json::from_slice::<Value>(&bytes).unwrap()
    };
    let first = remove(&original, &a);
    let separate = remove(&original, &b);
    let both = remove(&first, &b);
    assert_eq!(first["coverPageNumber"], 1);
    assert_eq!(both["coverPageNumber"], 0);
    for doc in [&first, &separate, &both] {
        for row in doc["cPages"]["pages"].as_array().unwrap() {
            let source = original["cPages"]["pages"]
                .as_array()
                .unwrap()
                .iter()
                .find(|old| old["id"] == row["id"])
                .unwrap();
            assert_eq!(source["idx"], row["idx"]);
        }
    }
    let moved = revise_pages(
        first.to_string().as_bytes(),
        vec![d.clone(), b.clone(), c.clone()],
        &actor,
        None,
        None,
    )
    .unwrap();
    assert_eq!(document_pages(&moved).unwrap(), [d, b.clone(), c.clone()]);
    let mut restored = first;
    restored["cPages"]["pages"][3]["deleted"]["value"] = 0.into();
    assert_eq!(live_order(&restored), live_order(&original));
    let mut tied = original;
    tied["cPages"]["pages"][2]["idx"]["value"] = "bb".into();
    let remaining = remove(&tied, &a);
    assert_eq!(remaining["cPages"]["pages"][1], tied["cPages"]["pages"][2]);
    assert_eq!(live_order(&remaining).unwrap()[..2], [b, c]);
}

#[test]
fn reorder_preserves_cover_and_retired_pages_across_offline_moves() {
    let reorder_pages =
        |content: &[u8], order, actor: &str| revise_pages(content, order, actor, None, None);
    let [a, b, c, actor] = [1, 2, 3, 4].map(|n| format!("{n:08}-1111-4111-8111-111111111111"));
    let initial = json!({"fileType":"notebook","formatVersion":2,
    "cPages":{"uuids":[], "pages":[
        {"id":a,"idx":{"value":"aa","timestamp":"0:1"}},
        {"id":b,"idx":{"value":"bb","timestamp":"0:2"}},
        {"id":c,"deleted":{"value":1,"timestamp":"0:9"}}
    ]}});
    let original = initial.to_string().into_bytes();
    let mut tied = initial.clone();
    tied["cPages"]["pages"][1]["idx"]["value"] = "aa".into();
    tied["cPages"]["pages"].as_array_mut().unwrap().swap(0, 1);
    assert_eq!(live_order(&tied).unwrap(), [b.clone(), a.clone()]);
    let source = tied.to_string();
    tied["cPages"]["pages"].as_array_mut().unwrap().swap(0, 1);
    assert!(!same_catalogue(
        source.as_bytes(),
        tied.to_string().as_bytes()
    ));
    let fixed = reorder_pages(source.as_bytes(), vec![a.clone(), b.clone()], &actor).unwrap();
    assert_eq!(notebook_pages(&fixed).unwrap(), [a.clone(), b.clone()]);
    let fixed: Value = serde_json::from_slice(&fixed).unwrap();
    assert_eq!(position(&fixed["cPages"]["pages"][1]), Some("ab"));
    for invalid in [
        vec![a.clone()],
        vec![a.clone(), a.clone()],
        vec![c, b.clone()],
    ] {
        assert!(reorder_pages(&original, invalid, &actor).is_err());
    }
    let mut bad = initial.clone();
    bad["cPages"]["pages"][0]["template"] = json!({"timestamp":"0:3"});
    assert!(reorder_pages(
        bad.to_string().as_bytes(),
        vec![b.clone(), a.clone()],
        &actor
    )
    .is_err());
    let mut last = initial.clone();
    last["coverPageNumber"] = json!(-1);
    let chosen = last.to_string();
    assert!(check_catalogue(&original, chosen.as_bytes()).is_some());
    assert!(!same_catalogue(&original, chosen.as_bytes()));
    let order = vec![b.clone(), a.clone()];
    let dynamic = reorder_pages(last.to_string().as_bytes(), order.clone(), &actor).unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&dynamic).unwrap()["coverPageNumber"],
        -1
    );
    let swapped = reorder_pages(&original, order, &actor).unwrap();
    let back = reorder_pages(&swapped, vec![a, b], &actor).unwrap();
    assert!(check_catalogue(&original, &back).is_some());
    let next: Value = serde_json::from_slice(&swapped).unwrap();
    assert_eq!(next["coverPageNumber"], 1);
    assert_eq!(next["cPages"]["pages"][2], initial["cPages"]["pages"][2]);
    let mut view = next.clone();
    view["extraMetadata"] = json!({"LastPen":"marker"});
    assert!(same_catalogue(&swapped, view.to_string().as_bytes()));
    view["extraMetadata"] = json!({"LastCustomIdentity":"other"});
    assert!(!same_catalogue(&swapped, view.to_string().as_bytes()));
    let mut extra = next.clone();
    extra["cPages"]["uuids"]
        .as_array_mut()
        .unwrap()
        .push(json!({"first":initial["cPages"]["pages"][0]["id"],"second":65535}));
    assert!(check_catalogue(&original, extra.to_string().as_bytes()).is_none());
    let wider = extra.to_string();
    assert!(check_catalogue(&swapped, wider.as_bytes()).is_some());
    assert!(check_catalogue(wider.as_bytes(), &swapped).is_none());
    extra["cPages"]["uuids"][1]["first"] = json!(initial["cPages"]["pages"][1]["id"]);
    assert!(views(wider.as_bytes(), extra.to_string().as_bytes()).is_err());
    for (path, value) in [
        ("/coverPageNumber", json!(0)),
        ("/cPages/uuids/0/second", json!(2)),
        ("/cPages/pages/0/idx/timestamp", json!("1:9")),
        ("/cPages/pages/0/idx/timestamp", json!("+1:10")),
        ("/cPages/pages/1/idx/timestamp", json!("1:10")),
        ("/cPages/pages/2/deleted/timestamp", json!("0:10")),
    ] {
        let mut changed = next.clone();
        *changed.pointer_mut(path).unwrap() = value;
        assert!(
            check_catalogue(&original, changed.to_string().as_bytes()).is_none(),
            "{path}"
        );
    }
}

#[cfg(all(test, unix))]
#[test]
fn tablet_adds_a_page_with_one_stamp_for_multiple_registers() -> std::io::Result<()> {
    let [a, b, author] = [1, 2, 3].map(|i| format!("{i:08}-1111-4111-8111-111111111111"));
    let mut doc = json!({"fileType":"notebook","formatVersion":2,"coverPageNumber":-1,
        "pageCount":1,"sizeInBytes":"10","cPages":{"uuids":[{"first":author,"second":1}],
        "lastOpened":{"timestamp":"1:1","value":a},"pages":[{"id":a,
          "idx":{"timestamp":"1:2","value":"aa"},"modifed":"9",
          "scrollTime":{"timestamp":"1:1","value":"10"},
          "verticalScroll":{"timestamp":"1:1","value":12}}]}});
    let before = serde_json::to_vec(&doc)?;
    doc["pageCount"] = 2.into();
    doc["sizeInBytes"] = "23".into();
    doc["cPages"]["lastOpened"] = json!({"timestamp":"1:2","value":b});
    doc["cPages"]["pages"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":b,
        "idx":{"timestamp":"1:2","value":"bb"},"modifed":"12",
        "template":{"timestamp":"1:2","value":"Blank"}}));
    let after = serde_json::to_vec(&doc)?;
    // Authoring and native installation have different proof requirements.
    assert!(check_catalogue(&before, &after).is_none());
    assert_eq!(
        installed_appends(&before, &after).unwrap().added,
        HashSet::from([b.clone()])
    );
    assert!(installed_appends(&after, &before).is_none());
    for (path, bad) in [
        ("/cPages/pages/0/idx/value", json!("ac")),
        ("/cPages/pages/1/id", json!(a)),
        ("/cPages/pages/1/idx/timestamp", json!("1:0")),
        ("/cPages/pages/1/template/timestamp", json!("2:2")),
        ("/cPages/pages/1/template/timestamp", json!("0:2")),
        ("/cPages/pages/1/template/value", json!("../Blank")),
        ("/cPages/uuids/0/first", json!(b)),
        ("/pageCount", json!(1)),
    ] {
        let mut invalid = doc.clone();
        *invalid.pointer_mut(path).unwrap() = bad;
        assert!(
            installed_appends(&before, &serde_json::to_vec(&invalid)?).is_none(),
            "{path}"
        );
    }
    let mut unknown = doc.clone();
    unknown["cPages"]["pages"][1]["future"] = true.into();
    assert!(installed_appends(&before, &serde_json::to_vec(&unknown)?).is_none());

    doc["sizeInBytes"] = "24".into();
    let changed = serde_json::to_vec(&doc)?;
    assert!(installed_appends(&before, &changed).is_some());

    let [scope, stock, editor] = [1, 2, 3].map(|i| format!("{i:02}").repeat(16));
    let key = format!("{b}/ink");
    for (writer, reader) in [(&editor, &stock), (&stock, &editor)] {
        let home = tempfile::tempdir()?;
        let open =
            || crate::Journal::open(home.path(), crate::Vault::new(&[1; 16], &[2; 32]).unwrap());
        let mut log = open()?;
        log.capture(
            &scope,
            [
                Ok(("content".into(), before.clone())),
                Ok((format!("{a}/ink"), crate::ink::empty_page(&a).unwrap())),
            ],
            || Ok(()),
        )?;
        let head = log.head(&scope).unwrap();
        log.confirm(&log.inventory())?;
        log.attach(&editor, crate::Provenance::Editor, Some(&head))?;
        log.attach(&stock, crate::Provenance::Stock, Some(&head))?;
        log.capture(
            writer,
            [
                Ok(("content".into(), after.clone())),
                Ok((key.clone(), crate::ink::empty_page(&b).unwrap())),
            ],
            || Ok(()),
        )?;
        log.confirm(&log.inventory())?;
        let delivery = log.delivery(reader, false)?.unwrap();
        assert!(delivery.keys.contains(&key));
        let added = log.installation_pages(&delivery, &before, &after).unwrap();
        assert_eq!(added.added, HashSet::from([b.clone()]));
        assert!(log
            .installation_pages(&delivery, &before, &changed)
            .is_none());
        log.stage_delivery(&delivery)?;
        drop(log);
        let mut log = open()?;
        let resumed = log.delivery(reader, true)?.unwrap();
        assert!(log.installation_pages(&resumed, &before, &after).is_some());
        log.finish_delivery(&resumed, || Ok(()))?;
        assert!(log.delivery(reader, false)?.is_none());
    }
    Ok(())
}

#[test]
fn concurrent_appends_preserve_both_authors_and_order() {
    let [a, b, c, d] = [1, 2, 3, 4].map(|i| format!("{i:08}-1111-4111-8111-111111111111"));
    let doc = json!({"fileType":"notebook", "formatVersion":2, "coverPageNumber":0, "pageCount":1, "cPages":{"uuids":[], "pages":[{"id":a,"idx":{"timestamp":"0:1","value":"aa"}}]}});
    let base = doc.to_string().into_bytes();
    let append = |id: &String, actor: &str| {
        revise_pages(
            &base,
            vec![a.clone(), id.clone()],
            actor,
            Some(id.clone()),
            None,
        )
        .unwrap()
    };
    let (left, right) = (append(&b, &b), append(&c, &c));
    assert!(appends(&left, &append(&c, &b)).is_none());
    let one = joined_content(&base, &[&left, &right]);
    let two = joined_content(&base, &[&right, &left]);
    assert!(same_catalogue(&one, &two));
    // Both additions were originally at slot 1 with author 1.
    let mut turn: Value = serde_json::from_slice(&right).unwrap();
    turn["cPages"]["lastOpened"] = json!({"timestamp":"1:9","value":c});
    let newest = br#"{"lastOpened":"12","lastOpenedPage":1}"#;
    let combined = joined(
        &[
            ("content", &base),
            ("metadata", br#"{"lastOpened":"10","lastOpenedPage":0}"#),
        ],
        &[
            &[
                ("content", &left),
                ("metadata", br#"{"lastOpened":"11","lastOpenedPage":1}"#),
            ],
            &[
                ("content", turn.to_string().as_bytes()),
                ("metadata", newest),
            ],
        ],
    );
    let metadata = combined
        .read("", "metadata", |_| Err("unexpected chunk"))
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&metadata).unwrap()["lastOpenedPage"],
        2
    );
    let read = combined
        .read("", "content", |_| Err("unexpected chunk"))
        .unwrap()
        .unwrap();
    let read: Value = serde_json::from_slice(&read).unwrap();
    assert_eq!(
        read["cPages"]["lastOpened"],
        json!({"timestamp":"2:9","value":c})
    );
    let mut order = vec![a, b, c];
    assert_eq!(document_pages(&one).unwrap(), order);
    order.push(d.clone());
    let later = revise_pages(&one, order, &d, Some(d.clone()), None).unwrap();
    for local in [&left, &right] {
        assert_eq!(installed_appends(local, &later).unwrap().added.len(), 2);
        assert!(installed_appends(&later, local).is_none());
    }
}

#[test]
fn reconstruct_large_pdf_order_without_native_positions() {
    let pages: Vec<_> = (0..851)
        .map(|i| {
            json!({
                "id": format!("{i:08}-1111-4111-8111-111111111111"), "fileIndex": 850-i
            })
        })
        .collect();
    let spec = json!({"name":"A","parent":"","createdTime":1,"pdfPages":851,"pages":pages});
    let bytes = new_catalogue(spec.to_string().as_bytes()).unwrap();
    let (_, doc): (Value, Value) = serde_json::from_slice(&bytes).unwrap();
    let ids = document_order(&doc).unwrap();
    assert_eq!(ids.len(), pages.len());
    for (i, page) in pages.iter().enumerate() {
        assert_eq!(page["id"], ids[i]);
        assert_eq!(
            page["fileIndex"],
            doc["cPages"]["pages"][i]["redir"]["value"]
        );
    }
}

#[test]
fn a_native_page_addition_can_include_the_new_reading_position() {
    let [a, b] = [1, 2].map(|i| format!("{i:08}-1111-4111-8111-111111111111"));
    let files = new_catalogue(
        json!({"name":"A","parent":"","createdTime":1,"pages":[{"id":a}]})
            .to_string()
            .as_bytes(),
    )
    .unwrap();
    let (_, doc): (Value, Value) = serde_json::from_slice(&files).unwrap();
    let old = doc.to_string();
    let added = revise_pages(
        old.as_bytes(),
        vec![a.clone(), b.clone()],
        &a,
        Some(b.clone()),
        None,
    )
    .unwrap();
    let mut next: Value = serde_json::from_slice(&added).unwrap();
    next["cPages"]["lastOpened"] = json!({"timestamp":"1:9","value":b});
    next["sizeInBytes"] = json!("1000");
    next["cPages"]["pages"][1]["verticalScroll"] = json!({"timestamp":"1:10","value":42});
    let validate = |v: &Value| check_catalogue(old.as_bytes(), v.to_string().as_bytes());
    let retired = revise_pages(&added, vec![a.clone()], &a, None, Some(b.clone())).unwrap();
    let merged = joined_content(&added, &[&retired, next.to_string().as_bytes()]);
    let merged: Value = serde_json::from_slice(&merged).unwrap();
    assert_ne!(merged["cPages"]["lastOpened"]["value"], b);
    assert_eq!(validate(&next).unwrap().added, HashSet::from([b]));
    for (path, bad) in [
        (
            "/cPages/lastOpened/value",
            json!("20000000-0000-4000-8000-000000000000"),
        ),
        ("/cPages/lastOpened/timestamp", json!("7:9")),
        ("/cPages/pages/1/verticalScroll/value", json!("bad")),
        ("/cPages/pages/1/idx/timestamp", json!("1:1")),
        ("/cPages/pages/0/template/value", json!("Grid")),
        ("/sizeInBytes", json!("-1")),
    ] {
        let mut invalid = next.clone();
        *invalid.pointer_mut(path).unwrap() = bad;
        assert!(validate(&invalid).is_none(), "{path}");
    }
}

#[test]
fn tied_additions_preserve_order_for_three_writers() {
    let [a, b, c, d, x, y] =
        [9, 2, 4, 8, 5, 1].map(|i| format!("{i:08}-1111-4111-8111-111111111111"));
    let base = serde_json::to_vec(&json!({
        "fileType":"notebook", "formatVersion":2, "coverPageNumber":1, "pageCount":2,
        "cPages":{"uuids":[], "pages":[
            {"id":a,"idx":{"timestamp":"0:1","value":"aa"}},
            {"id":d,"idx":{"timestamp":"0:2","value":"aa"}}
        ]}
    }))
    .unwrap();
    let insert = |doc: &[u8], id: &String, actor: &str| {
        let mut pages = document_pages(doc).unwrap();
        pages.insert(pages.len() - 1, id.clone());
        revise_pages(doc, pages, actor, Some(id.clone()), None).unwrap()
    };
    // One writer placed 5 before 1. A third writer's 4 belongs after 2
    // even when 2 and [5, 1] were joined before 4 arrived.
    let pair = insert(&insert(&base, &x, &x), &y, &x);
    let second = insert(&base, &b, &b);
    let third = insert(&base, &c, &c);
    let expected = vec![a, b, c, x, y, d];
    for (left, right, last) in [
        (&pair, &second, &third),
        (&third, &pair, &second),
        (&second, &third, &pair),
    ] {
        for (first, next) in [(left, right), (right, left)] {
            let all = joined_content(&base, &[first, next, last]);
            assert_eq!(
                serde_json::from_slice::<Value>(&all).unwrap()["coverPageNumber"],
                5
            );
            assert_eq!(document_pages(&all).unwrap(), expected);
        }
    }
}

#[test]
fn photo_marker_requires_the_exact_native_envelope() {
    for suffix in ["tombstone", "deleted"] {
        check_photo_envelope(suffix);
    }
}

#[cfg(test)]
fn check_photo_envelope(suffix: &str) {
    use sha2::{Digest, Sha256};
    let doc = "11111111-1111-4111-8111-111111111111";
    let page = "22222222-2222-4222-8222-222222222222";
    let name = "33333333-3333-4333-8333-333333333333.png";
    let path = format!("{doc}/{page}/{name}.{suffix}");
    let make = |path: &str| {
        let mut value = vec![1];
        value.extend((path.len() as u32).to_le_bytes());
        value.extend(Sha256::digest([]));
        value.extend(path.as_bytes());
        (
            format!("native/{}", crate::Vault::id(path.as_bytes())),
            value,
        )
    };
    let (key, mut value) = make(&path);
    assert_eq!(photo_marker(&key, &value, doc), Some((page, name)));
    assert_eq!(photo_marker(&key, &value, page), None);
    assert_eq!(photo_marker("native/wrong", &value, doc), None);
    for offset in [0, 1, 5, 37, 74, value.len() - 1] {
        value[offset] ^= 1;
        assert_eq!(photo_marker(&key, &value, doc), None);
        value[offset] ^= 1;
    }
    for path in [
        path.replace("2", "g"),
        path.replace("3", "_"),
        path.replace(".png", ".jpg"),
        path.replace(suffix, &suffix.to_uppercase()),
        path.replace(suffix, "deleted.bak"),
        path.replace(suffix, "removed"),
        path.replace(suffix, "tombstone.deleted"),
        path.replace('/', "/../"),
    ] {
        let (key, value) = make(&path);
        assert_eq!(photo_marker(&key, &value, doc), None);
    }
}

#[test]
fn local_format_marker_must_match_the_original_name_and_payload() {
    use sha2::{Digest, Sha256};
    let doc = "ab5326fc-9649-42c4-91e4-8b54fa1ba135";
    let path = format!("{doc}.local");
    let key = format!("native/{}", crate::Vault::id(path.as_bytes()));
    let payload = b"{\n    \"contentFormatVersion\": 2\n}\n";
    assert_eq!(payload.len(), 34);
    let mut envelope = vec![1];
    envelope.extend((path.len() as u32).to_le_bytes());
    envelope.extend(Sha256::digest(payload));
    envelope.extend(path.as_bytes());
    envelope.extend(payload);
    assert!(local_metadata(&key, &envelope, doc, false));
    let marker = Some(envelope.as_slice());
    let classify = |rows: &[Option<&[u8]>]| local_markers(&key, doc, false, rows.iter().copied());
    assert!(classify(&[marker, marker]));
    assert!(!classify(&[]));
    assert!(!classify(&[None, marker]));
    let payload = br#"{"contentFormatVersion":2,"more":true}"#;
    let mut extra = envelope[..37 + path.len()].to_vec();
    extra[5..37].copy_from_slice(&Sha256::digest(payload));
    extra.extend(payload);
    let unknown = Some(extra.as_slice());
    assert!(!classify(&[unknown, marker]));
    assert!(!classify(&[marker, unknown]));
    assert!(!local_metadata(
        &key,
        &envelope,
        "bb5326fc-9649-42c4-91e4-8b54fa1ba135",
        false
    ));
    assert!(!local_metadata(
        "native/not-the-path",
        &envelope,
        doc,
        false
    ));
    for offset in [0, 1, 5, 37, 80] {
        envelope[offset] ^= 1;
        assert!(!local_metadata(&key, &envelope, doc, false));
        envelope[offset] ^= 1;
    }
    for bad in [
        r#"{"contentFormatVersion":1,"future":true}"#,
        r#"{"contentFormatVersion":1,"contentFormatVersion":2}"#,
        r#"{"contentFormatVersion":-1}"#,
        r#"{"contentFormatVersion":"1"}"#,
        r#"[1]"#,
        r#"{}"#,
    ] {
        assert!(!local_payload(bad.as_bytes()));
    }
}

#[test]
fn archived_lock_is_scoped_to_the_tablet_process_and_document() {
    use sha2::{Digest, Sha256};
    let doc = "ab5326fc-9649-42c4-91e4-8b54fa1ba135";
    let body = "123\nxochitl\ntablet\n0123456789abcdef0123456789abcdef\n76543210-1234-4321-a123-0123456789ab\n";
    let classify = |path: &str, payload: &str| {
        let key = format!("native/{}", crate::Vault::id(path.as_bytes()));
        let mut envelope = vec![1];
        envelope.extend((path.len() as u32).to_le_bytes());
        envelope.extend(Sha256::digest(payload.as_bytes()));
        envelope.extend(path.as_bytes());
        envelope.extend(payload.as_bytes());
        local_metadata(&key, &envelope, doc, false)
    };
    let dirty = format!("{doc}.dirty");
    assert!(classify(&dirty, ""));
    assert!(!classify(&dirty, "pending"));
    assert!(!classify(&format!("{doc}/{dirty}"), ""));
    assert!(!classify(&dirty.replace("ab53", "ab54"), ""));
    let name = format!("{doc}.lock");
    assert!(classify(&name, body));
    for path in [
        format!("{doc}.local"),
        format!("{doc}/.lock"),
        format!("{doc}.content.lock"),
        name.replace("ab53", "ab54"),
    ] {
        assert!(!classify(&path, body));
    }
    for payload in [
        body.replace("xochitl", "editor"),
        body.replace("123\n", "0\n"),
        body.replace("tablet", ""),
        body.replace("789abcdef", "789abcdeg"),
        body.replace("76543210-", "7654-3210-"),
        format!("{body}\n"),
        body.trim_end().to_string(),
    ] {
        assert!(!classify(&name, &payload));
    }
}

#[test]
fn epub_index_checks_both_qt_layouts_and_the_owning_book() {
    use sha2::{Digest, Sha256};
    let doc = "ab5326fc-9649-42c4-91e4-8b54fa1ba135";
    let name = format!("{doc}.epubindex");
    let key = format!("native/{}", crate::Vault::id(name.as_bytes()));
    for version in [1_u32, 2] {
        let mut body = 26_u32.to_be_bytes().to_vec();
        body.extend("rM epub index".encode_utf16().flat_map(u16::to_be_bytes));
        body.extend(version.to_be_bytes());
        for _ in 0..if version == 1 { 3 } else { 5 } {
            body.extend(1_f64.to_be_bytes());
        }
        // Page count, layout name, one fragment and one outline item.
        for word in [1u32, u32::MAX, 1, 0, 0, 0, 1, 1, 0, 0, 1, 2, 3] {
            body.extend(word.to_be_bytes());
        }
        let mut raw = vec![1];
        raw.extend((name.len() as u32).to_le_bytes());
        raw.extend(Sha256::digest(&body));
        raw.extend(name.as_bytes());
        raw.extend(&body);
        assert!(local_metadata(&key, &raw, doc, true));
        assert!(!local_metadata(&key, &raw, doc, false));
        for end in 0..body.len() {
            assert!(!epub_index(&body[..end]));
        }
        body.push(0);
        assert!(!epub_index(&body));
        body.pop();
        body[33] = 3;
        assert!(!epub_index(&body));
    }
}
