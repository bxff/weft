//! Export changes, inspect the journal or import an offline notebook.

#[cfg(unix)]
#[path = "bridge/export.rs"]
mod export;
#[cfg(unix)]
#[path = "bridge/prepare.rs"]
mod prepare;

#[cfg(not(unix))]
fn main() -> Result<(), &'static str> {
    Err("The bridge requires a Unix filesystem")
}

#[cfg(unix)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::{
        env, fs,
        io::{BufRead, Read},
        path::Path,
    };
    use weft_revisions::relay::{Library, Notebook};

    let relay = env::var("WEFT_RELAY")?;
    let key_file = env::var("WEFT_KEY_FILE")?;
    let cache = env::var("WEFT_CACHE")?;
    let cache = Path::new(&cache);
    let mut args = env::args().skip(1).peekable();
    if args.len() > 1
        && args
            .peek()
            .is_some_and(|s| matches!(s.as_str(), "--prepare-initial" | "--publish-initial"))
    {
        return Err("Unexpected arguments".into());
    }
    let preparing = args.peek().is_some_and(|s| s == "--prepare-initial");
    let mut file = Vec::new();
    if preparing && key_file == "-" {
        // An offline converter can pass a per-book key over the input pipe.
        std::io::stdin()
            .lock()
            .take(4097)
            .read_until(b'\n', &mut file)?;
    } else {
        fs::File::open(key_file)?
            .take(weft_revisions::RECOVERY_LIMIT as u64 + 1)
            .read_to_end(&mut file)?;
    }
    if args.peek().is_some_and(|arg| arg == "--recover-export") {
        let path = args
            .nth(1)
            .filter(|_| args.len() == 0)
            .ok_or("Expected one export path")?;
        println!(
            "{}",
            export::recover(&relay, &file, cache, &path)?.display()
        );
        return Ok(());
    }
    if preparing {
        println!("{}", prepare::journal(&relay, &file, cache)?);
        return Ok(());
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let api = env::var("WEFT_API_KEY")?;
    if args.peek().is_some_and(|s| s == "--publish-initial") {
        let publish = Notebook::publish_initial(&relay, &file, &api, cache);
        println!("{}", runtime.block_on(publish)?);
        return Ok(());
    }
    let book = if args.peek().is_some_and(|arg| arg == "--library") {
        args.next();
        let library = runtime.block_on(Library::recover(&relay, &file, &api, cache))?;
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
    if cursor.as_deref() == Some("--trace") {
        for row in (0..).map_while(|slot| log.trace(slot)) {
            println!("{row}");
        }
        return Ok(());
    }
    for revision in log.revisions_since(&book.head(), cursor)? {
        let files = log.changed_keys(&revision)?;
        println!(
            "{}",
            serde_json::json!({ "revision": revision, "files": files })
        );
    }
    Ok(())
}
