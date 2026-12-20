---
title: Rust SDK
description: List notebooks, read native reMarkable pages, inspect the files in each save and sync an edit with weft-revisions.
---

Use [`weft-revisions`](https://github.com/bxff/weft/tree/main/device/revisions) to work with a synced notebook from Rust. The library opens an encrypted journal on your computer. You can read a page at a particular save or queue a change and send it when you reconnect.

The examples use macOS or Linux. The native relay client needs Unix and the crate’s default `relay` feature. For a script in another language, try the [local HTTP API](/docs/api). For a single `.rm` file, see the [page codec](/docs/tools#read-and-write-a-rm-page).

## Set up a project

Install Rust and Git. Create a small crate alongside a local copy of Weft.

```sh
git clone https://github.com/bxff/weft.git
cargo new --lib weft-notes
cd weft-notes
cargo add weft-revisions --path ../weft/device/revisions
cargo add tokio@1 --features macros,rt
cargo add serde_json@1
mkdir examples
```

In [Settings → Devices and API keys](/settings#devices), name your app, choose **Create API key**, then **Save as file**. Anyone with this file can read and edit your library. Your app uses the key to decrypt notes locally and sends the relay only the authorization token.

The example uses hosted Weft. For [self-hosting](/docs/self-hosting), set `WEFT_RELAY` to your own relay’s HTTPS origin. The SDK checks that the key belongs to that address before connecting. Keep the file outside your project and use the same private journal directory each time.

```sh
export WEFT_RELAY=https://api.weft.page
export WEFT_API_KEY_FILE="$HOME/Downloads/weft-api-key"
export WEFT_CACHE="$HOME/.weft-notes"
chmod 600 "$WEFT_API_KEY_FILE"
mkdir -p -m 700 "$WEFT_CACHE"
```

Replace `src/lib.rs` with this helper. All three examples call it.

```rust
use std::{env, fs, path::Path};
use weft_revisions::relay::Library;

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub async fn library() -> Result<Library> {
    let relay = env::var("WEFT_RELAY")?;
    let key = fs::read_to_string(env::var("WEFT_API_KEY_FILE")?)?;
    let cache = env::var("WEFT_CACHE")?;
    let dir = Path::new(&cache);
    Ok(Library::from_api_key(&relay, key.trim_end(), dir).await?)
}
```

## Find a notebook and read its pages

Save this as `examples/pages.rs`. With no arguments it prints the IDs and names of visible files and folders. Give it a notebook ID to see each page’s number, ID and native file size.

```rust
use std::env;
use weft_notes::{library, Result};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let library = library().await?;
    let Some(id) = env::args().nth(1) else {
        for (id, metadata) in library.list() {
            let entry: serde_json::Value = serde_json::from_str(metadata)?;
            println!("{id}  {}", entry["visibleName"]);
        }
        return Ok(());
    };

    let book = library.open(&id).await?;
    let head = book.head();
    for (index, page) in book.pages(&head)?.iter().enumerate() {
        let ink = book.read(&head, &format!("{page}/ink"))?;
        let size = ink.as_ref().map_or(0, Vec::len);
        println!("{}  {page}  {size} bytes", index + 1);
    }
    Ok(())
}
```

Run the first command, then replace `NOTEBOOK_UUID` with the ID of a synced notebook.

```sh
cargo run --example pages
export DOC_ID=NOTEBOOK_UUID
cargo run --example pages -- "$DOC_ID"
```

The script uses one revision for the page order and all the reads. A page can exist before anyone writes on it. If it has no ink file, `read` returns `Ok(None)` and the script prints zero bytes. A failed read returns an error.

## Inspect earlier saves

Save this as `examples/changes.rs` and run `cargo run --example changes`. Each line identifies a save and the files it touched. The changed list includes removals.

```rust
use std::env;
use weft_notes::{library, Result};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let book = library().await?.open(&env::var("DOC_ID")?).await?;
    let log = book.history();
    for id in log.versions() {
        let changed = log.changed(&id)?;
        let removed = log.removed(&id)?;
        println!("{id}  changed {changed:?}  removed {removed:?}");
    }
    Ok(())
}
```

Use a save ID from `versions()` with `book.pages(&id)` and `book.read(&id, key)` to inspect what that writer saw, including its edit. A concurrent edit can be missing even if it appears earlier in the list. The current `head()` covers all the saves in the local journal. Read it again after a write or sync.

## Name a page and retry a sync

Pick an unnamed page in a test notebook. This example adds the name **Field notes** in Weft. The handwriting and the tablet’s page files stay the same.

![The app reads R1, queues Field notes as R2 locally and sends R2 after reconnecting.](./figures/revision.svg)

Save this as `examples/name.rs`. Opening a notebook needs a connection. Once it’s open, `queue` can save an edit offline.

```rust
use std::env;
use weft_notes::{library, Result};
use weft_revisions::log::Batch;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let mut book = library().await?.open(&env::var("DOC_ID")?).await?;
    if let Some(page) = env::args().nth(1) {
        let head = book.head();
        if !book.pages(&head)?.contains(&page) {
            return Err("Choose a page from this notebook".into());
        }
        let key = format!("page-{page}/name");
        if book.read(&head, &key)?.is_some() {
            return Err("Choose an unnamed page".into());
        }
        let mut batch = Batch::default();
        batch.put(key, None, Some(b"Field notes".to_vec()))?;
        let save = book.queue(batch)?;
        println!("Queued {save}");
    }
    book.sync().await?;
    println!("Synced {}", book.head());
    Ok(())
}
```

Replace `PAGE_UUID` with a page ID from the first example. Run the command once, then open the notebook’s page menu in Weft to check the name.

```sh
cargo run --example name -- PAGE_UUID
```

If the connection drops after **Queued**, keep the journal. Run `cargo run --example name` without the page ID to retry just the sync. Queuing another batch would create another save.

## API reference

[Library and Notebook](https://github.com/bxff/weft/blob/main/device/revisions/src/relay/sdk.rs) handle the relay connection and local storage.

| Method | What you get |
| --- | --- |
| `Library::from_api_key(relay, secret, cache).await` | A verified directory snapshot. Open it again to refresh the listing. |
| `library.list()` | Pairs of document ID and native metadata JSON. The list excludes Trash and files excluded from sync. |
| `library.open(document).await` | A notebook with its own journal under the cache directory. Folders have no notebook. For a tablet-only file, [request sync](/docs/library#free-sync) first. |
| `book.document()` and `book.library()` | The native document ID and the notebook’s encrypted stream ID, respectively. Use the document ID to reopen it. |
| `book.head()` | A revision for the local state. Read related files before changing that state. |
| `book.pages(revision)` | Live page IDs in reading order at that revision. |
| `book.read(revision, key)` | Optional file bytes. Use `content` for the catalogue, `pdf` for a PDF source, `{page}/ink` for a native page and `{page}/overlay` for browser shapes. |
| `book.history()` | The [local log](https://github.com/bxff/weft/blob/main/device/revisions/src/log.rs). Use `versions()` for individual save IDs, `changed(id)` and `removed(id)` for file names. |
| `book.queue(batch)` | A new local save ID. Each nonempty batch becomes one save. |
| `book.sync().await` | Exchanges missing saves. Reuse the journal after an interruption. |
| `book.publish(batch).await` | Queues the batch, syncs and checks that the relay confirmed the save. A sync failure can leave the edit queued. |
| `book.verify_peers().await` | Compares results for the same saves. Check `book.disagreement()` for a mismatch. |

Use `Batch::put(key, before, after)` for each file you change. Supply the original bytes from `read` and the complete replacement. Use `None` for an absent file. Equal values leave the batch unchanged, so check `batch.is_empty()` before queuing a conditional edit.

Recovery tools with a separate recovery file and relay token can use `Library::recover` for a directory or `Notebook::recover` for a single notebook. Both check the key file against the relay you specify. For an API key from Settings, use `Library::from_api_key` as in the examples above.

For a copy of your whole library, [download an export](/docs/editing#download-your-notes) and [open it offline](https://github.com/bxff/weft/blob/main/device/revisions/README.md#open-an-account-export-offline) with the matching recovery key.
