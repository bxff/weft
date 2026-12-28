# Weft notebook SDK

The tablet, browser and scripts use the same Rust code to read and merge notebooks. The browser runs it as WebAssembly. The [illustrated guide](../../apps/web/src/lib/docs/content/sync.md) follows a save through the encrypted relay.

The [verification guide](../../docs/sync-verification.md) shows how to reproduce an interrupted install, check the signed receipts and follow an edit from a browser to the tablet and back.

## Try it locally

Install Bun, Rust and PostgreSQL 18. From the repository root, run the tests as a regular user. The tests start a disposable database and use copies of notebooks. You don’t need a tablet.

```sh
bun install --frozen-lockfile
sh device/revisions/build.sh
(cd device && cargo build --release --locked -p rmsyncd && cargo build --locked -p weft-revisions --example bridge)
export WEFT_TEST_PG_BIN="$(pg_config --bindir)"
export WEFT_RMSYNCD="$PWD/device/target/release/rmsyncd"
bun --no-env-file test --timeout 180000 device/revisions/*.test.ts
```

To run a server, follow the [hosting guide](../../apps/web/src/lib/docs/content/self-hosting.md). See [backups and recovery](../../docs/relay-recovery.md) for server maintenance.

### Install on a test tablet

Back up the tablet first. Use a library you can replace. With [Developer Mode and USB access](https://weft.page/install), build for the Paper Pro from this checkout. You’ll need Zig and cargo-zigbuild.

```sh
rustup target add aarch64-unknown-linux-musl
(cd device && cargo zigbuild --locked --release --target aarch64-unknown-linux-musl)
bun apps/cli/src/cli.ts setup --connect https://your-domain.example --no-auto-reinstall
```

Use your own site address. Sign in and approve the connection in your browser. If it can’t reach the installer, save a tablet profile and replace `--connect https://your-domain.example` with `--profile ~/Downloads/tablet.json`. The profile gives access to your library.

Keep the tablet online until `bun apps/cli/src/cli.ts doctor` reports that offline history is ready. For an update, rebuild and rerun setup without either option. It keeps the tablet’s keys, writer ID and offline saves. For a new tablet or a reset, run setup with `--connect` again.

To change keys, follow the [recovery key instructions](https://weft.page/docs/self-hosting#change-your-recovery-key). After a key change or reconnection, use the newly downloaded `updated-tablet.json` as the profile path for that same tablet. Setup keeps the tablet’s original pairing. It checks the profile locally before stopping sync. If Weft detects incompatible firmware, encrypted sync pauses. A firmware update can still restore reMarkable’s own sync service. Check the tablet’s cloud settings after updating.

### Try paired sync on Paper Pro

This opt-in sends a second copy to reMarkable Cloud. Weft’s encryption covers the Weft relay. The tablet’s signed-in reMarkable service can sync the whole account, including notebooks you haven’t opened.

Use a disposable account and an encrypted directory from **Add tablet**. If you already have a paired test profile, use its `account_sha256` for the same reMarkable account. This is the SHA-256 digest of the reMarkable user ID. Keep the original libraries and backups.

Keep independent backups of both complete libraries. Choose a private parent on the tablet for the rollback archive and a **separate** new path for the stock working library, on the same filesystem as the editor. Keep both outside the active libraries and the Weft installation. Leave room for the stock working copy, encrypted history and future edits. Never use live files or hard links to the writers for snapshots. Avoid reserved names `migration.json` and `reconciliation.json` for the working directory. If the live directory is missing, use a different parent for the working directory when either name uses non-ASCII characters. This avoids filesystem-dependent aliases.

**If you are taking new snapshots**, set `archive` to a new directory inside the private parent. Create it and its two subdirectories with mode 700. With both sources quiescent, put the entire frozen editor snapshot in `$archive/editor` and the entire frozen stock snapshot in `$archive/stock`. Include hidden files and preserve page-local image links. Verify both against the backups. Empty directories are valid for an empty library, so check that you have the right inputs. Keep these snapshots frozen for rollback.

**Preview a new frozen pair** with this version of the companion. This optional check reads both snapshots twice and reports sizes and document counts. It creates no files and needs no account digest. Run it before creating a manifest or stock working directory.

```sh
/home/root/weft/rmsyncd --prepare-paired-migration "$archive" \
  --use-frozen-archive --stock-working "$working" --dry-run
```

Look at `frozenAdditionalBytes`, `avoidedBytes` and the counts for `held` and `divergent`. Check the [space and recovery notes](../../docs/paired-sync.md#count-the-extra-bytes-before-pairing) before continuing. A preview never authorizes a later operation. Skip it when retrying a sealed archive.

**Prepare the frozen pair** with this version of the companion. It verifies both snapshots again and writes a recovery manifest. It copies stock into the new working directory, leaving its old top-level `.tree` index in the archive for recovery. The official service builds its own index.

```sh
(umask 077; set -C
  /home/root/weft/rmsyncd --prepare-paired-migration "$archive" \
    --use-frozen-archive --stock-working "$working" \
    --paired-account-sha256 "$account_sha256" > paired.json)
```

**If your snapshots already live elsewhere**, keep them there. Use the original command with a new private output directory and UUID. This creates a separate rollback archive and a working copy.

```sh
mkdir -m 700 "$archive"
(umask 077; set -C
  /home/root/weft/rmsyncd --prepare-paired-migration "$archive" \
    --editor-snapshot "$editor" --stock-snapshot "$stock" \
    --migration-id "$migration_id" --stock-working "$working" \
    --paired-account-sha256 "$account_sha256" > paired.json)
```

Choose one preparation method and a fresh output filename. Use the profile only if preparation succeeds. Before activation you can retry with unchanged inputs, the same archive and working paths, and another fresh output filename. A mismatch stops preparation. Keep all versions and investigate the difference. Don’t run preparation again on an active library.

Keep `paired.json` on your computer for upgrades. From the checkout, run `bun apps/cli/src/cli.ts setup --paired-profile paired.json`. Setup verifies the snapshots, installed companion, firmware and encrypted directory before switching. A failed check restarts the previous service if it was running.

Run `bun apps/cli/src/cli.ts doctor` to check for pending edits and unreadable files. Weft can’t save edits to a PDF or EPUB larger than 128 MiB. Back up the original and its annotations separately. Other notebooks still sync with Weft.

An unreadable or oversized file in the reMarkable copy can pause the entire reMarkable Cloud sync. Check the reMarkable app to confirm delivery.

The editor keeps its usual files. reMarkable sync uses the working copy. The companion records edits from each in the same encrypted history. It waits for reMarkable sync to finish a pass before updating that copy.

Run `bun apps/cli/src/cli.ts setup --weft-only` to stop sending changes to reMarkable Cloud. Both local copies stay on the tablet. Switch to Weft alone before updating the companion, reconnecting a tablet or changing its key. Once the update finishes, reuse the original `paired.json` to resume paired sync.

### Run on a local copy

To run the companion on a local copy, set `TEST_LIBRARY` to the directory containing the notebook’s `.metadata`, `.content` and page folder. Save the profile in its own directory and set `PROFILE` to its path. The companion stores encrypted history beside it.

Use a test profile and a copy of the entire notebook, including its PDF or EPUB. Keep the profile and local history together. Start the companion without the tablet’s D-Bus interface.

```sh
device/target/release/rmsyncd --no-dbus --port 0 \
  --xochitl-dir "$TEST_LIBRARY" --cloud-config "$PROFILE"
```

A notebook appears on another device after its first complete save. Later edits can refer to an existing PDF or photo. If the source file differs, check the original before resuming. This keeps annotations on the right pages.

## Open an account export offline

Before downloading an export, choose **Settings → Advanced recovery → Save recovery key**. The file records the directory, notebook and draft revisions this client verified. A returning client checks the history it already has. A new client signing in with a password alone can accept a consistent older backup. Keep the matching key file separately for each export.

A sign-in recovery code only works with the relay. On macOS or Linux, set `WEFT_RELAY` to the exact relay address in your key file. This example uses hosted Weft. For self-hosting, substitute your relay’s HTTPS origin. Replace both example paths with your own files and run once per library key.

```sh
export WEFT_RELAY=https://api.weft.page
export WEFT_KEY_FILE=/path/to/library.weft-key
export WEFT_CACHE="$(mktemp -d)"
cargo run --manifest-path device/Cargo.toml -p weft-revisions --example bridge -- --recover-export /path/to/weft.tar
```

The bridge uses no API token or connection to Weft. It prints the path to a new private folder. `files` contains readable notebooks, images and sources. If a page has browser data, look in `extra`. Its `keys.json` lists the name of each numbered file. `history` keeps the encrypted revisions for this key. Keep the original archive and key.

Check `about.json` for unfinished syncs and tablet-only notebooks. The presence of `complete.json` confirms that the download finished.

By default, recovery stops if any notebook is missing. If a notebook is only on your tablet and you can’t verify the whole library, choose **Save key for hosted files**. This checks the current library key and keeps existing revision checks. It can’t verify the latest edits in every notebook. To recover just the hosted saves, use `--recover-hosted-export` in place of `--recover-export`. Check `coverage.json` against your tablet. It lists omitted titles, unfinished uploads and a count of notebooks that never reached the catalogue. If a first upload stopped partway through, the encrypted parts stay in `history`. Finish syncing and export again to get a readable copy.

Both modes check the revisions named in the directory and recovery key. They stop if any of those saves are missing.

You get the last complete save on each live branch at export time. The key can verify the revisions in the archive. It can’t tell you whether a newer save exists elsewhere.

## Connect another app

In **Settings → Devices and API keys**, name your integration, choose **Create API key**, then **Save as file**. The key lets your app read and edit the library. The SDK uses the decryption key locally and sends only the authorization token to the relay.

Use the relay that issued this key. For self-hosting, replace the hosted address below with your relay’s HTTPS origin. Set the file path to your download.

```sh
export WEFT_RELAY=https://api.weft.page
export WEFT_API_KEY_FILE="$HOME/Downloads/weft-api-key"
chmod 600 "$WEFT_API_KEY_FILE"
```

The bridge and HTTP adapter also accept the key from a secret manager through `WEFT_API_KEY`, or from a pipe with `WEFT_API_KEY_FILE=-`. Use one source. After a library key change, revoke the old API key and create another.

### Local HTTP

The [HTTP guide](../../apps/web/src/lib/docs/content/api.md) shows how to list notebooks, edit text and restore a page with curl or Python. Run the adapter on the same computer as your script.

### Rust

The [Rust SDK guide](https://weft.page/docs/rust) has a method reference and runnable examples for listing notebooks, reading native pages, inspecting changes and naming a page.

On macOS or Linux, use the bridge with your API key. The first command after setup lists notebook and folder names. Set `DOC_ID` to a notebook’s `document` value for the second command.

```sh
export WEFT_CACHE="$(mktemp -d)"
cargo run --manifest-path device/Cargo.toml -p weft-revisions --example bridge -- --library
cargo run --manifest-path device/Cargo.toml -p weft-revisions --example bridge -- --library "$DOC_ID"
```

The second command prints one JSON line per live revision with the files that changed, including removals.
Append a revision ID to skip the saves it covers. A concurrent save can appear again, so match results by `revision`. Append `--trace` instead to see the writer, number and kind of each save without file names.

For a Rust integration, add the local crate with `cargo add weft-revisions --path /path/to/weft/device/revisions`. This example writes a complete native page prepared from the revision you opened. Supply a callback that edits the original page bytes.

```rust
use std::{io, path::Path};
use weft_revisions::{log::Batch, relay::Library};

async fn edit_page(
    relay: &str, secret: &str, cache: &Path, document: &str, page: &str,
    edit: impl FnOnce(Option<&[u8]>) -> io::Result<Vec<u8>>,
) -> io::Result<String> {
    let library = Library::from_api_key(relay, secret, cache).await?;
    let mut book = library.open(document).await?;
    let file = format!("{page}/ink");
    let before = book.read(&book.head(), &file)?;
    let after = edit(before.as_deref())?;
    let mut batch = Batch::default();
    batch.put(file, before, Some(after)).map_err(io::Error::other)?;
    let save = book.queue(batch)?;
    book.sync().await?;
    Ok(save)
}
```

`queue` writes the save to the local journal. If the connection drops, retry `sync` on the same journal. Running the edit again would create a second save. Call `book.verify_peers().await?` and inspect `book.disagreement()` to compare results for the same set of saves.

### Bun

Save this script in the repository root. Set `DOC_ID` and `PAGE_ID` to the notebook and page UUIDs.

```ts
import { init, Library, MemoryStorage } from './device/revisions/client'

const wasm = Bun.file('device/target/revisions/weft_revisions_bg.wasm')
await init({ module_or_path: await wasm.arrayBuffer() })
const secret = (await Bun.file(process.env.WEFT_API_KEY_FILE!).text()).trimEnd()
const library = await Library.fromApiKey(secret, process.env.WEFT_RELAY!, new MemoryStorage())
try {
    const { book, tip } = await library.open(process.env.DOC_ID!)
    try {
        const page = await book.read(tip, process.env.PAGE_ID + '/ink')
        console.log(page?.byteLength ?? 0)
    } finally {
        book.close()
    }
} finally {
    library.close()
}
```

Use a persistent store for offline edits. `MemoryStorage` lasts only for this process. To refresh the directory, call `await library.refresh()` and read `library.list(true)`. Use the item’s `listingRevision` when you rename, pin or move it.

For the newest 30 raw saves the relay lists for a notebook, call `const page = await library.recentSaves(item.document)`. It authenticates encrypted headers without opening the notebook, downloading save bodies or recording a visit. Read `page.saves` in hybrid clock order, newest first. The `time` field gives the device’s recorded time in milliseconds. Call `await page.earlier?.()` for the preceding batch from the same inventory. Start a new query to include late arrivals.

This list can include imports, archived edits and administrative saves. It excludes unsent work. Each header identifies a single save. Page history and restore need the opened notebook to check which saves changed that page. Header reads cannot prove that the relay supplied the whole history or that a backup is complete.

If `availability` is `tablet`, call `await library.requestSync(item.document)`. Wait until a refresh clears the field. For an interactive editor, call `await library.markOpened(item.document, book)` once the page is editable. Background reads leave the [Free window](../../apps/web/src/lib/docs/content/library.md#free-sync) alone.

Call `await library.verifyPins()` to check the saves in a recovery file. Before an export, sync pending edits and save the result of `await library.verifiedKeyFile()` separately.

### Named drafts

Import `Branches` from [branches.ts](branches.ts). With an open notebook, `create` starts a branch at the selected save and switches to it.

```ts
const branches = new Branches(await book.branchLog())
const draft = await branches.create('Margin notes', tip)
await branches.switch()          // Main
await branches.switch(draft.id)  // Margin notes
```

Call `await branches.review('update')` to bring in changes from Main or `await branches.review('merge')` to send changes back. Show the before and after pages with `preview` and `result`. Pass the review, the user’s choices and confirmed backgrounds to `apply`. If either side changed, show a fresh review.

See [Branches and links](../../apps/web/src/lib/docs/content/editing.md#branches-and-links) before calling `share('view')` or `share('edit')`. Treat the entire URL as a key.

### What sync transfers

A writer numbers its saves within a stream. The receiver compares [ranges of numbers](../../apps/web/src/lib/docs/content/sync.md#which-saves-are-missing) and asks for the gaps. The relay can put many sealed saves in a row and still return just one. A checkpoint speeds up replay. Deleting it leaves the individual saves intact.

### Earlier page versions

Use [the local HTTP adapter](../../apps/web/src/lib/docs/content/api.md) to list, preview and restore a page. A restore adds a save. It leaves the notebook key and the earlier versions in place.
