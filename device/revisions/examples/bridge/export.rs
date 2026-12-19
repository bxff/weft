//! Open an encrypted account export without a token or a running relay.
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    fs::{self, File, Permissions},
    io,
    os::unix::fs::{FileExt, PermissionsExt},
    path::{Path, PathBuf},
};
use weft_revisions::{
    catalogue::{uuid, valid_asset_filename},
    parse_recovery_key, Journal, Vault,
};

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Incomplete or invalid notebook export",
    )
}

#[derive(Deserialize)]
struct Route {
    library: String,
    branch: String,
    parent: String,
    id: String,
}

mod stream;
type Index = HashMap<String, stream::Stream>;

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum State {
    Tablet,
    Returning,
    Initial,
}

#[derive(Deserialize)]
struct Pending {
    root: String,
    library: String,
    anchor: String,
}

#[derive(Deserialize)]
struct Manifest {
    #[serde(rename = "documents")]
    _documents: [serde::de::IgnoredAny; 0],
    #[serde(default)]
    window: Vec<(String, String, String, State)>,
    #[serde(rename = "legacyPending", default)]
    pending: Vec<Pending>,
}

// An account can have more than one library. Find the directory first,
// then open only its notebooks. Never extract an archive path.
fn index(file: &File) -> io::Result<(Index, Manifest)> {
    let mut archive = tar::Archive::new(file);
    let mut entries = archive.entries_with_seek()?.raw(true);
    let mut next = || {
        entries.next().ok_or_else(invalid)?.and_then(|entry| {
            if !entry.header().entry_type().is_file() {
                return Err(invalid());
            }
            Ok(entry)
        })
    };
    let mut map = Index::new();
    let json = |entry: tar::Entry<'_, &File>| -> io::Result<Value> {
        if entry.size() > 4096 {
            return Err(invalid());
        }
        serde_json::from_reader(entry).map_err(|_| invalid())
    };
    let about = next()?;
    if about.path_bytes() != b"about.json".as_slice() {
        return Err(invalid());
    }
    let packs = match json(about)?["format"].as_str() {
        Some("weft-notebooks-v1") => false,
        Some("weft-notebooks-v3") => true,
        _ => return Err(invalid()),
    };
    let documents = next()?;
    if documents.path_bytes() != b"documents.json".as_slice() {
        return Err(invalid());
    }
    // One account export spans every Free sync survey. Read directly from
    // the bounded tar entry, without imposing a single survey’s row limit.
    let manifest = serde_json::from_reader(io::BufReader::new(documents)).map_err(|_| invalid())?;
    let mut n = 0usize;
    loop {
        let header = next()?;
        if header.path_bytes() == b"complete.json".as_slice() {
            let end = header.raw_file_position() + 512;
            if header.size() > 512
                || json(header)?["complete"] != true
                || file.metadata()?.len() != end + 1024
            {
                return Err(invalid());
            }
            let mut footer = [0; 1024];
            file.read_exact_at(&mut footer, end)?;
            if footer != [0; 1024] {
                return Err(invalid());
            }
            break;
        }
        let bytes = header.path_bytes();
        if let Some(path) = bytes.strip_prefix(b"packs/") {
            if !packs {
                return Err(invalid());
            }
            let (scope, name) = std::str::from_utf8(path)
                .ok()
                .and_then(|s| s.split_once('/'))
                .ok_or_else(invalid)?;
            if scope.len() != 32 || !scope.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f')) {
                return Err(invalid());
            }
            map.entry(scope.into()).or_default().pack(
                name,
                header.raw_file_position(),
                header.size(),
            )?;
            continue;
        }
        if header.path_bytes() != format!("encrypted/{n}/revision.json").as_bytes() {
            return Err(invalid());
        }
        let mut route: Route = serde_json::from_value(json(header)?).map_err(|_| invalid())?;
        let data = next()?;
        if data.path_bytes() != format!("encrypted/{n}/content").as_bytes()
            || !(41..=32 << 20).contains(&data.size())
        {
            return Err(invalid());
        }
        map.entry(std::mem::take(&mut route.library))
            .or_default()
            .original(route, data.raw_file_position(), data.size() as usize);
        n += 1;
    }
    Ok((map, manifest))
}

fn export_files(log: &Journal, scope: &str, doc: &str, root: &Path) -> io::Result<()> {
    let tip = log.live_head(scope).ok_or_else(invalid)?;
    if log.read(&tip, "document")?.as_deref() != Some(doc.as_bytes()) {
        return Err(invalid());
    }
    let files = root.join("files");
    let mut extra = Vec::new();
    for key in log.keys(&tip) {
        let path = match key {
            "document" => continue,
            "content" | "metadata" | "pagedata" | "pdf" | "epub" => {
                files.join(format!("{doc}.{key}"))
            }
            _ => match key.split_once('/') {
                Some((page, "ink")) if uuid(page) => files.join(doc).join(format!("{page}.rm")),
                Some((page, name)) if uuid(page) && valid_asset_filename(name) => {
                    files.join(doc).join(page).join(name)
                }
                _ => {
                    extra.push(key);
                    root.join("extra")
                        .join(doc)
                        .join((extra.len() - 1).to_string())
                }
            },
        };
        fs::create_dir_all(path.parent().ok_or_else(invalid)?)?;
        if !log.copy_file(&tip, key, File::create_new(path)?)? {
            return Err(invalid());
        }
    }
    if !extra.is_empty() {
        serde_json::to_writer(
            File::create_new(root.join("extra").join(doc).join("keys.json"))?,
            &extra,
        )?;
    }
    Ok(())
}

pub fn recover(
    relay: &str,
    key: &[u8],
    cache: &Path,
    path: &str,
    hosted: bool,
) -> io::Result<PathBuf> {
    let key = parse_recovery_key(key, relay).map_err(|_| invalid())?;
    let file = File::open(path)?;
    let (mut index, manifest) = index(&file)?;
    let mut prefixes = HashMap::new();
    for Pending {
        root,
        library,
        anchor,
    } in manifest.pending
    {
        let mut prefix = None;
        if let Some(stream) = index.get_mut(&library) {
            prefix = stream.take_prefix();
            if stream.empty() {
                index.remove(&library);
            }
        }
        if prefixes.insert(library, (root, anchor, prefix)).is_some() {
            return Err(invalid());
        }
    }
    let mut window = HashMap::new();
    for (root, scope, anchor, mut state) in manifest.window {
        let rows = index.get(&scope);
        if state == State::Initial
            && rows
                .map(|r| r.contains(&file, &anchor))
                .transpose()?
                .unwrap_or(false)
        {
            state = State::Returning;
        }
        if state == State::Tablet && rows.is_some()
            || window
                .insert(scope, (root, anchor, state, rows.is_some()))
                .is_some()
        {
            return Err(invalid());
        }
    }
    let dest = tempfile::Builder::new()
        .prefix("weft-")
        .permissions(Permissions::from_mode(0o700))
        .tempdir_in(cache)?;
    let history = dest.path().join("history");
    fs::create_dir(&history)?;
    let files = dest.path().join("files");
    fs::create_dir(&files)?;
    let open = |index: &mut Index, scope: &str, secret: &str, pin: Option<&str>| {
        let vault = Vault::from_hex(scope, secret).map_err(io::Error::other)?;
        let dir = history.join(scope);
        fs::create_dir(&dir)?;
        let stream = index.remove(scope).ok_or_else(invalid)?;
        let log = stream.open(&file, &dir, vault)?;
        if pin.is_some_and(|id| !log.is_confirmed(id)) {
            return Err(invalid());
        }
        Ok(log)
    };
    let root = open(&mut index, &key.library, &key.key, key.revision.as_deref())?;
    if key.document.is_empty() {
        let head = root
            .directory_head(key.revision.as_deref().ok_or_else(invalid)?)
            .ok_or_else(invalid)?;
        let entries = key.directory(&head, |at| root.read(at, "directory"))?;
        drop(root);
        let mut missing = Vec::new();
        let mut returning = Vec::new();
        let mut partial = Vec::new();
        for entry in entries {
            if let Some(b) = entry.book {
                // The retained archive may stop in the middle of the old
                // multipart upload even after the same tablet finishes a
                // complete v3 return. Authenticate it separately.
                let mut old_anchor = None;
                if let Some((root, anchor, prefix)) = prefixes.remove(&b.library) {
                    if root == key.library {
                        old_anchor = Some(anchor)
                    }
                    if let Some(prefix) = prefix {
                        let dir = history.join(format!("{}.legacy", b.library));
                        fs::create_dir(&dir)?;
                        let vault =
                            Vault::from_hex(&b.library, &b.key).map_err(io::Error::other)?;
                        prefix.prefix(&file, &dir, vault)?;
                    }
                }
                let mut returning_anchor = None;
                if let Some((root, anchor, state, started)) = window.remove(&b.library) {
                    // Another library can register this same notebook at a later
                    // revision. Its return applies here too, never its omissions.
                    if state != State::Returning
                        && (root != key.library
                            || anchor != b.revision && old_anchor.as_ref() != Some(&b.revision))
                    {
                        return Err(invalid());
                    }
                    if state == State::Returning && root == key.library {
                        returning_anchor = Some(anchor)
                    }
                    let meta: Value = serde_json::from_str(&entry.metadata)?;
                    let title = meta["visibleName"].clone();
                    if state == State::Returning {
                        returning.push(title);
                    } else {
                        if !hosted
                            || entry.indexed.is_some()
                            || key.pinned_tips(&b.library).is_some()
                        {
                            return Err(invalid());
                        }
                        if state == State::Tablet {
                            missing.push(title);
                        } else {
                            // An interrupted first save can contain authenticated
                            // Parts but must never hide a complete revision.
                            if started {
                                let dir = history.join(&b.library);
                                fs::create_dir(&dir)?;
                                let vault = Vault::from_hex(&b.library, &b.key)
                                    .map_err(io::Error::other)?;
                                index
                                    .remove(&b.library)
                                    .ok_or_else(invalid)?
                                    .prefix(&file, &dir, vault)?;
                            }
                            partial.push(title);
                        }
                        continue;
                    }
                }
                let log = open(&mut index, &b.library, &b.key, Some(&b.revision))?;
                if returning_anchor.as_ref().is_some_and(|anchor| {
                    anchor != &b.revision && log.commitment(&b.revision) != Some(anchor.as_str())
                }) || !log.covers_key(&key)
                    || entry
                        .indexed
                        .is_some_and(|id| !log.live_range(&b.library, &b.revision, &id))
                {
                    return Err(invalid());
                }
                export_files(&log, &b.library, &entry.document, dest.path())?;
            } else {
                fs::write(
                    files.join(format!("{}.metadata", entry.document)),
                    entry.metadata,
                )?;
            }
        }
        // A tablet may stop after deferring a first save, before publishing
        // its directory entry. Every listed, indexed or pinned book was checked above.
        window.retain(|_, (root, ..)| *root == key.library);
        for (scope, (_, anchor, state, started)) in &window {
            if !hosted
                || *started
                || *state == State::Returning
                || scope.len() != 32
                || anchor.len() != 64
                || !scope
                    .bytes()
                    .chain(anchor.bytes())
                    .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            {
                return Err(invalid());
            }
        }
        let unlisted = window.len();
        if unlisted > 0 || !missing.is_empty() || !returning.is_empty() || !partial.is_empty() {
            eprintln!("Partial recovery. The relay reports {} tablet-only notebooks, {} incomplete first uploads, {} still syncing and {unlisted} unlisted. Check coverage.json against your tablet.", missing.len(), partial.len(), returning.len());
            serde_json::to_writer_pretty(
                File::create_new(dest.path().join("coverage.json"))?,
                &serde_json::json!({"reportedTabletOnly": missing, "stillSyncing": returning, "incompleteFirstUpload": partial, "unlisted": unlisted}),
            )?;
        }
    } else {
        export_files(&root, &key.library, &key.document, dest.path())?;
    }
    Ok(dest.keep())
}
