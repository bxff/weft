//! Export live changes after a cursor, or inspect all branches with --trace.

#[cfg(not(unix))]
fn main() -> Result<(), &'static str> {
    Err("The bridge requires a Unix filesystem")
}

#[cfg(unix)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::{env, fs, path::Path};
    use weft_revisions::relay::{Library, Notebook};

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let relay = env::var("WEFT_RELAY")?;
    let api = env::var("WEFT_API_KEY")?;
    let file = fs::read(env::var("WEFT_KEY_FILE")?)?;
    let cache = env::var("WEFT_CACHE")?;
    let mut args = env::args().skip(1).peekable();
    if args.peek().is_some_and(|arg| arg == "--publish-initial") {
        if args.len() != 1 {
            return Err("Unexpected arguments".into());
        }
        println!(
            "{}",
            runtime.block_on(Notebook::publish_initial(
                &relay,
                &file,
                &api,
                Path::new(&cache)
            ))?
        );
        return Ok(());
    }
    let book = if args.peek().is_some_and(|arg| arg == "--library") {
        args.next();
        let library = runtime.block_on(Library::recover(&relay, &file, &api, Path::new(&cache)))?;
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
        runtime.block_on(Notebook::recover(&relay, &file, &api, Path::new(&cache)))?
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
