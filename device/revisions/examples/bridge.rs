//! Print one JSON record per live revision after the optional cursor.

#[cfg(not(unix))]
fn main() -> Result<(), &'static str> {
    Err("The bridge requires a Unix filesystem")
}

#[cfg(unix)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::{env, fs, path::Path};
    use weft_revisions::relay::Notebook;

    let book = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(Notebook::recover(
            &env::var("WEFT_RELAY")?,
            &fs::read(env::var("WEFT_KEY_FILE")?)?,
            &env::var("WEFT_API_KEY")?,
            Path::new(&env::var("WEFT_CACHE")?),
        ))?;
    let log = book.history();
    for revision in log.revisions_since(&book.head(), env::args().nth(1))? {
        let files = log.changed_keys(&revision)?;
        println!(
            "{}",
            serde_json::json!({ "revision": revision, "files": files })
        );
    }
    Ok(())
}
