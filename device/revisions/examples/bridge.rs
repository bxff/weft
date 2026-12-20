//! Export changes, inspect the journal or recover an offline export.

#[cfg(unix)]
#[path = "bridge/export.rs"]
mod export;

#[cfg(not(unix))]
fn main() -> Result<(), &'static str> {
    Err("The bridge requires a Unix filesystem")
}

#[cfg(unix)]
fn script_key() -> Result<String, Box<dyn std::error::Error>> {
    use std::{
        env, fs,
        io::{IsTerminal, Read},
        os::unix::fs::MetadataExt,
    };
    let Some(path) = env::var_os("WEFT_API_KEY_FILE") else {
        return env::var("WEFT_API_KEY")
            .map_err(|_| "Set WEFT_API_KEY or WEFT_API_KEY_FILE".into());
    };
    if env::var_os("WEFT_API_KEY").is_some() {
        return Err("Choose one API key source".into());
    }
    let reader: Box<dyn Read> = if path == "-" {
        if std::io::stdin().is_terminal() {
            return Err("Pipe the API key over stdin".into());
        }
        Box::new(std::io::stdin())
    } else {
        let meta = fs::symlink_metadata(&path)?;
        if !meta.is_file() || meta.mode() & 0o077 != 0 {
            return Err("Use a private API key file".into());
        }
        let file = fs::File::open(path)?;
        let current = file.metadata()?;
        if meta.dev() != current.dev() || meta.ino() != current.ino() {
            return Err("API key file changed".into());
        }
        Box::new(file)
    };
    let mut key = String::new();
    reader
        .take(weft_revisions::access::LIMIT as u64 + 3)
        .read_to_string(&mut key)?;
    if key.ends_with('\n') {
        key.pop();
        if key.ends_with('\r') {
            key.pop();
        }
    }
    Ok(key)
}

#[cfg(unix)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::{env, fs, io::Read, path::Path};
    use weft_revisions::relay::{Library, Notebook};

    let relay = env::var("WEFT_RELAY")?;
    let args: Vec<_> = env::args().skip(1).collect();
    let key_file = env::var_os("WEFT_KEY_FILE");
    let single = key_file.is_none();
    if args.iter().any(|arg| {
        arg.starts_with('-')
            && !matches!(
                arg.as_str(),
                "--library" | "--trace" | "--recover-hosted-export" | "--recover-export"
            )
    }) {
        return Err("Unexpected option".into());
    }
    let mut args = args.into_iter().peekable();
    if !single && env::var_os("WEFT_API_KEY_FILE").is_some() {
        return Err("Choose one API key source".into());
    }
    let temporary;
    let cache_path = env::var_os("WEFT_CACHE");
    let cache = match cache_path.as_deref() {
        Some(dir) => Path::new(dir),
        None if single => {
            temporary = tempfile::tempdir()?;
            temporary.path()
        }
        _ => return Err("Set WEFT_CACHE".into()),
    };
    let mut file = Vec::new();
    if single {
        if args
            .peek()
            .is_some_and(|arg| arg.starts_with('-') && arg != "--library")
        {
            return Err("Choose --library with a Settings API key".into());
        }
    } else {
        fs::File::open(key_file.unwrap())?
            .take(weft_revisions::RECOVERY_LIMIT as u64 + 1)
            .read_to_end(&mut file)?;
    }
    let hosted = args
        .peek()
        .is_some_and(|arg| arg == "--recover-hosted-export");
    if hosted || args.peek().is_some_and(|arg| arg == "--recover-export") {
        let path = args
            .nth(1)
            .filter(|_| args.len() == 0)
            .ok_or("Expected one export path")?;
        println!(
            "{}",
            export::recover(&relay, &file, cache, &path, hosted)?.display()
        );
        return Ok(());
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let api = script_key()?;
    let listing = args.next_if(|arg| arg == "--library").is_some();
    let book = if single || listing {
        let library = if single {
            runtime.block_on(Library::from_api_key(&relay, &api, cache))?
        } else {
            runtime.block_on(Library::recover(&relay, &file, &api, cache))?
        };
        let Some(document) = args.next() else {
            for (id, metadata) in library.list() {
                let value: serde_json::Value = serde_json::from_str(metadata)?;
                println!(
                    "{}",
                    serde_json::json!({ "document": id, "name": value["visibleName"] })
                );
            }
            return Ok(());
        };
        runtime.block_on(library.open(&document))?
    } else {
        runtime.block_on(Notebook::recover(&relay, &file, &api, cache))?
    };
    let log = book.history();
    let cursor = args.next();
    if args.next().is_some() {
        return Err("Choose a revision or --trace".into());
    }
    let trace = cursor.as_deref() == Some("--trace");
    let prior = match cursor {
        Some(version) if !trace => log.selection(&version)?,
        _ => vec![],
    };
    for revision in log.versions() {
        let (writer, seq) = log.signed_position(&revision).ok_or("Missing save")?;
        if weft_revisions::log::includes(&prior, writer, seq) {
            continue;
        }
        let row = if trace {
            serde_json::json!({"revision":revision,"writer":writer,"seq":seq,"kind":log.kind(&revision)})
        } else {
            serde_json::json!({"revision":revision,"files":log.changed(&revision)?})
        };
        println!("{row}");
    }
    Ok(())
}
