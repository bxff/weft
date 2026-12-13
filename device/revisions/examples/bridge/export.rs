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

type Index = HashMap<String, Vec<(Route, u64, usize)>>;

// An account can have more than one library. Find the directory first,
// then open only its notebooks. Never extract an archive path.
fn index(file: &File) -> io::Result<Index> {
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
    if about.path_bytes() != b"about.json".as_slice()
        || json(about)?["format"] != "weft-notebooks-v1"
    {
        return Err(invalid());
    }
    let documents = next()?;
    if documents.path_bytes() != b"documents.json".as_slice()
        || json(documents)?["documents"] != serde_json::json!([])
    {
        return Err(invalid());
    }
    for n in 0usize.. {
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
            .push((route, data.raw_file_position(), data.size() as usize));
    }
    Ok(map)
}

fn export_files(log: &Journal, scope: &str, doc: &str, root: &Path) -> io::Result<()> {
    let tip = log.history().live_head(scope).ok_or_else(invalid)?;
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

pub fn recover(relay: &str, key: &[u8], cache: &Path, path: &str) -> io::Result<PathBuf> {
    let key = parse_recovery_key(key, relay).map_err(|_| invalid())?;
    let file = File::open(path)?;
    let mut index = index(&file)?;
    let dest = tempfile::Builder::new()
        .prefix("weft-")
        .permissions(Permissions::from_mode(0o700))
        .tempdir_in(cache)?;
    let history = dest.path().join("history");
    fs::create_dir(&history)?;
    let files = dest.path().join("files");
    fs::create_dir(&files)?;
    let mut open = |scope: &str, secret: &str, pin: Option<&str>| {
        let vault = Vault::from_hex(scope, secret).map_err(io::Error::other)?;
        let dir = history.join(scope);
        fs::create_dir(&dir)?;
        let mut log = Journal::open(&dir, vault)?;
        for (route, offset, len) in index.remove(scope).ok_or_else(invalid)? {
            let mut packet = vec![0; len];
            file.read_exact_at(&mut packet, offset)?;
            log.receive(&route.id, &packet, &route.branch, &route.parent)?;
        }
        if pin.is_some_and(|id| !log.history().live_contains(scope, id)) {
            return Err(invalid());
        }
        log.compact()?;
        Ok(log)
    };
    let root = open(&key.library, &key.key, key.revision.as_deref())?;
    if key.document.is_empty() {
        let head = root
            .history()
            .directory_head(key.revision.as_deref().ok_or_else(invalid)?)
            .ok_or_else(invalid)?;
        let entries = key.directory(&head, |at| root.read(at, "directory"))?;
        drop(root);
        for entry in entries {
            if let Some(b) = entry.book {
                let log = open(&b.library, &b.key, Some(&b.revision))?;
                if !log.history().covers_key(&key)
                    || entry
                        .indexed
                        .is_some_and(|id| !log.history().live_range(&b.library, &b.revision, &id))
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
    } else {
        export_files(&root, &key.library, &key.document, dest.path())?;
    }
    Ok(dest.keep())
}
