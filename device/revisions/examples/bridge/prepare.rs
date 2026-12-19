//! A trusted local converter supplies one save per line. Only the caller
//! can select a source file. The input stream never names a filesystem path.
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    env, fs,
    io::{self, BufRead},
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::Path,
};
use weft_revisions::{catalogue, parse_recovery_key, source_files, Journal, Vault};

fn regular(path: &Path) -> io::Result<fs::File> {
    let before = fs::symlink_metadata(path)?;
    let file = if before.is_file() {
        fs::File::open(path)?
    } else {
        return Err(io::Error::other("Invalid source"));
    };
    let opened = file.metadata()?;
    if (before.dev(), before.ino()) != (opened.dev(), opened.ino()) {
        return Err(io::Error::other("Source changed"));
    }
    Ok(file)
}

pub fn journal(relay: &str, file: &[u8], dir: &Path) -> Result<String, Box<dyn std::error::Error>> {
    let key = parse_recovery_key(file, &weft_revisions::relay::origin(relay)?)?;
    if key.revision.is_some() || key.document.is_empty() {
        return Err("Expected a new notebook key".into());
    }
    fs::DirBuilder::new().mode(0o700).create(dir)?;
    let open = || {
        Journal::open(
            dir,
            Vault::from_hex(&key.library, &key.key).map_err(io::Error::other)?,
        )
    };
    let mut log = open()?;
    let mut source = env::var_os("WEFT_SOURCE");
    let mut rendered = env::var_os("WEFT_RENDERED_PDF");
    if rendered.is_some() && source.is_none() {
        return Err("Missing original EPUB".into());
    }
    let mut lines = io::stdin().lock().lines();
    loop {
        let row = lines.next().ok_or("Incomplete import")??;
        let save: Vec<(String, String)> =
            serde_json::from_str(&row).map_err(|_| "Invalid import record")?;
        if save.is_empty() {
            if lines.next().is_some() {
                return Err("Data after end of import".into());
            }
            break;
        }
        let mut files = Vec::new();
        let first = log.ids().len() == 0;
        if first {
            files.push(("document".to_owned(), key.document.as_bytes().to_vec()));
        }
        for (name, encoded) in save {
            let bytes = STANDARD
                .decode(encoded)
                .map_err(|_| "Invalid file encoding")?;
            let valid = match name.as_str() {
                "content" | "metadata" => first,
                "pagedata" | "origin/point" => true,
                _ if catalogue::named_page(&name).is_some() => std::str::from_utf8(&bytes)
                    .is_ok_and(|v| !v.is_empty() && v.encode_utf16().count() <= 256),
                _ => name.split_once('/').is_some_and(|(page, item)| {
                    catalogue::uuid(page)
                        && match item {
                            "ink" => weft_revisions::ink::framed(&bytes),
                            "overlay" => serde_json::from_slice::<serde_json::Value>(&bytes)
                                .is_ok_and(|v| v["shapes"].is_array()),
                            _ => catalogue::valid_image(item, &bytes),
                        }
                }),
            };
            if !valid {
                return Err("Invalid notebook file".into());
            }
            files.push((name, bytes));
        }
        let mut sources = Vec::new();
        if let Some(path) = source.take() {
            let (_, content) = files
                .iter()
                .find(|(key, _)| key == "content")
                .ok_or("Missing catalogue")?;
            let value: serde_json::Value = serde_json::from_slice(content)?;
            let kind = value["fileType"].as_str().ok_or("Missing file type")?;
            sources.push(source_files(kind, regular(Path::new(&path))?)?);
            if let Some(pdf) = rendered.take() {
                if kind != "epub" {
                    return Err("Unexpected PDF".into());
                }
                sources.push(source_files("pdf", regular(Path::new(&pdf))?)?);
            }
        }
        let input = files
            .into_iter()
            .map(Ok)
            .chain(sources.into_iter().flatten());
        log.import_snapshot(input)?;
    }
    let pin = log.ids().last().cloned().ok_or("Empty import")?;
    let read = |name| -> Result<serde_json::Value, Box<dyn std::error::Error>> {
        Ok(serde_json::from_slice(
            &log.read(&pin, name)?.ok_or("Missing catalogue")?,
        )?)
    };
    let meta = read("metadata")?;
    if meta["type"] != "DocumentType"
        || !meta["visibleName"].as_str().is_some_and(|s| !s.is_empty())
        || meta.get("deleted").is_some_and(|v| !v.is_boolean())
        || !meta["parent"].as_str().is_some_and(|id| {
            matches!(id, "" | "trash")
                || (catalogue::uuid(id) && !id.eq_ignore_ascii_case(&key.document))
        })
    {
        return Err("Invalid notebook metadata".into());
    }
    let content = read("content")?;
    drop(log);
    let log = open()?;
    if log.ids().last() != Some(&pin) || log.log().selection(&pin)? != log.log().have() {
        return Err("Import changed on disk".into());
    }
    let keys = log.keys(&pin);
    catalogue::complete(&content, None, |name| keys.contains(name))?;
    Ok(pin)
}

/// Seal the listing only after every child has a verified durable anchor.
/// The key and contents stay on stdin, outside command lines and process logs.
pub fn library(relay: &str, file: &[u8], dir: &Path) -> Result<String, Box<dyn std::error::Error>> {
    use std::io::Read;
    use weft_revisions::{directory, log::Batch};
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Key {
        relay: String,
        library: String,
        key: String,
    }
    let key: Key = serde_json::from_slice(file).map_err(|_| "Invalid directory key")?;
    if key.relay != weft_revisions::relay::origin(relay)? {
        return Err("Wrong relay".into());
    }
    let vault = Vault::from_hex(&key.library, &key.key)?;
    let mut data = Vec::new();
    io::stdin().lock().take(64 << 20).read_to_end(&mut data)?;
    let rows: Vec<(String, String)> =
        serde_json::from_slice(&data).map_err(|_| "Invalid library record")?;
    let mut changes = Batch::default();
    let mut files = vec![];
    for (name, encoded) in rows {
        let bytes = STANDARD
            .decode(encoded)
            .map_err(|_| "Invalid directory encoding")?;
        match name.as_str() {
            "directory" if !directory::decode(&bytes, &key.library)?.is_empty() => (),
            "templates" if bytes.len() <= directory::TEMPLATE_LIMIT => {
                directory::templates::Templates::open("", &bytes)?;
            }
            _ => return Err("Invalid directory entry".into()),
        }
        changes.put(name.clone(), None, Some(bytes.clone()))?;
        files.push((name, bytes));
    }
    if !files.iter().any(|(k, _)| k == "directory") {
        return Err("Missing directory".into());
    }
    fs::DirBuilder::new().mode(0o700).create(dir)?;
    let mut log = Journal::open(dir, vault.clone())?;
    let pin = log.publish("directory", changes)?;
    drop(log);
    let log = Journal::open(dir, vault)?;
    for (name, bytes) in files {
        if !log.verify_entry(&pin, &name, &bytes)? {
            return Err("Directory verification failed".into());
        }
    }
    Ok(pin)
}
