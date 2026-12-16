# Encrypted notebook preview

Use a disposable notebook. This preview runs from a source checkout only. The npm packages don’t include it. The companion in this checkout requires an encrypted profile. To keep earlier uploads, [import your library](../../tools/migrate/README.md).

Update the companion, browser client and any scripts together. Older clients can miss branch saves, read only part of a large file or stop at the first import of an independently edited page. Current clients can read earlier revisions.

## Try it locally

Install Bun and [Rust](https://rustup.rs/), then run the integration test from the repository root. It starts a local relay and two companion profiles, edits a copy of a notebook and checks the files after a restart. No tablet is required.

```sh
bun install --frozen-lockfile
sh device/revisions/build.sh
(cd device && cargo build --release --locked -p rmsyncd)
cargo build --manifest-path device/Cargo.toml --locked -p weft-revisions --example bridge
HOST=127.0.0.1 bun --no-env-file test device/revisions/*.test.ts
```

The site builds the WebAssembly client automatically. Leave `PUBLIC_CLOUD_URL`, `PUBLIC_CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY` empty. Export `WEFT_PASSWORD` in the relay shell.

```sh
bun run --cwd apps/web build
WEFT_BACKUP_DIR= HOST=127.0.0.1 bun --no-env-file apps/cloud/src/server.ts \
  --static-dir apps/web/build --db "$(mktemp -d)/encrypted.db"
```

Use a new database for `--db`. The relay remembers to accept only encrypted revisions after a restart or backup restore. Older builds can’t open this database.

If you serve the web app separately, set `PUBLIC_CLOUD_URL` to the relay before building. For hosted sign-in use `PUBLIC_CLERK_PUBLISHABLE_KEY` in the web build and `CLERK_SECRET_KEY` in place of `WEFT_PASSWORD` on the relay. Account exports contain encrypted revisions. Keep the recovery key separately.

[Sign in](http://127.0.0.1:8080/login) with that password. Create your library with a separate Weft password. Save it in your password manager and get a recovery code in Settings.

Choose **Settings → Add tablet** and save the profile. It syncs the **whole tablet library**. Use a copy of your test files. Keep the recovery code and the profile outside the checkout and notebook directory. The profile contains your key and a device token. Set its permissions to `0600`.

### Install on a test tablet

Back up the tablet first. Use a library you can replace. With [Developer Mode and USB access](https://weft.page/install), build for the Paper Pro from this checkout. You’ll need Zig and cargo-zigbuild.

```sh
rustup target add aarch64-unknown-linux-musl
(cd device && cargo zigbuild --locked --release --target aarch64-unknown-linux-musl)
bun apps/cli/src/cli.ts setup --profile /path/to/tablet.json --no-auto-reinstall
```

After setup or a key change, stay online until `bun apps/cli/src/cli.ts doctor` reports that offline history is ready. The profile stays on the tablet with its local history. To update the companion, rebuild and run the same command without `--profile`. A new download from **Add tablet** creates a different writer. Keep the original profile for this tablet.

To change keys, follow the [recovery key instructions](https://weft.page/docs/self-hosting#change-your-recovery-key). After a key change or reconnection, use the newly downloaded `updated-tablet.json` as the profile path for that same tablet. Setup keeps the tablet’s original pairing. It checks the profile locally before stopping sync. If Weft detects incompatible firmware, encrypted sync pauses. A firmware update can still restore reMarkable’s own sync service. Check the tablet’s cloud settings after updating.

### Try paired sync on Paper Pro

This opt-in sends a second copy to reMarkable Cloud. Weft’s encryption covers the Weft relay. The tablet’s signed-in reMarkable service can sync the whole account, including notebooks you haven’t opened.

Use a disposable account and an encrypted directory from **Add tablet**. If you already have a paired test profile, use its `account_sha256` for the same reMarkable account. This is the SHA-256 digest of the reMarkable user ID. Keep the original libraries and backups.

On the tablet, set `editor` and `stock` to separate, frozen copies of the two libraries. Set `archive` and `working` to new paths outside the libraries and the Weft installation. Choose a new UUID for `migration_id`. Create only the archive directory.

```sh
mkdir -m 700 "$archive"
/home/root/weft/rmsyncd --prepare-paired-migration "$archive" \
  --editor-snapshot "$editor" --stock-snapshot "$stock" \
  --migration-id "$migration_id" --stock-working "$working" \
  --paired-account-sha256 "$account_sha256" > paired.json
```

Keep `paired.json` on your computer for upgrades. From the checkout, run `bun apps/cli/src/cli.ts setup --paired-profile paired.json`. Setup verifies the snapshots, installed companion, firmware and encrypted directory before switching. A failed check restarts the previous service if it was running.

Run `bun apps/cli/src/cli.ts doctor` to check for pending edits and unreadable files. Weft can’t save edits to a PDF or EPUB larger than 128 MiB. Back up the original and its annotations separately. Other notebooks still sync with Weft.

An unreadable or oversized file in the reMarkable copy can pause the entire reMarkable Cloud sync. Check the reMarkable app to confirm delivery.

The editor keeps its usual files. reMarkable sync uses the working copy. The companion records edits from each in the same encrypted history. It waits for reMarkable sync to finish a pass before updating that copy.

Run `bun apps/cli/src/cli.ts setup --weft-only` to stop sending changes to reMarkable Cloud. Both local copies stay on the tablet. Switch to Weft alone before updating the companion, reconnecting a tablet or changing its key. Once the update finishes, reuse the original `paired.json` to resume paired sync.

### Run on a local copy

To run the companion on a local copy, set `TEST_LIBRARY` to the directory containing the notebook’s `.metadata`, `.content` and page folder. Save the profile in its own directory and set `PROFILE` to its path. The companion stores encrypted history beside it.

A tablet save can span several uploads. A native page can be up to 32 MiB. The companion backs up PDFs and EPUBs up to 128 MiB, splitting large files into 16 MiB pieces before encryption. Other devices keep showing the previous version until the last part arrives and the save is confirmed. A new notebook first appears after its whole first save arrives.

Each save records the bytes that changed. For instance, adding your first stroke can change both the author list at the top of a file and the ink at the end. Weft can reuse the bytes in between. It compresses the change before encryption when that saves space.

The companion and Rust SDK can store 32 encrypted revisions in one file when each fits in 4 KiB. They verify every revision before saving the group. You can still open each version. Earlier preview builds may not read these files.

A tablet token (`che_`) works only on encrypted sync routes. If it expires, choose **Settings → Advanced recovery → Reconnect tablet** and select the last profile installed on that device. Save the new file and install it on the same tablet with `setup --profile`. This keeps the tablet’s writer ID and offline history. Revoke unused tokens in **Settings → Devices and API keys**.

Keep the profile and its `history-*` directories together. This build refuses ordinary Weft sync in a directory with encrypted history. Older releases and installations in a different directory may upload the same native files in plaintext.

```sh
device/target/release/rmsyncd --no-dbus --port 0 \
  --xochitl-dir "$TEST_LIBRARY" --cloud-config "$PROFILE"
```

Open [Library](http://127.0.0.1:8080/library). This browser remembers your library after sign-in. On another computer, sign in and enter your Weft password. A saved passkey, a recovery code or **Settings → Link another browser** also works. To open a standalone notebook key, choose **Settings → Advanced recovery → Recover from a file**.

Select a notebook to draw, type or edit layers. Use the page menu to insert a blank page or remove the current page. The browser saves your edits locally, even offline. To reopen a cached notebook offline, use the same signed-in browser. Drop or paste a PNG or JPEG up to 20 MiB. The photo and its position save together.

**Undo** and **Redo** follow your edits on the open page. **History** shows saved versions, including the ones you made offline. A single save can contain several strokes. **Restore** brings back the selected page and its photos. Later edits stay in history.

While the notebook is open, Weft sends saved edits and checks for updates. A change from another device appears when you finish drawing or typing. Choose **Sync** to check immediately.

Each device remembers the last revision it received from each writer. After a restart it sends those IDs to the relay and asks for what it missed. If two tablets both edited yesterday’s page offline, the order they reconnect doesn’t tell Weft which edits they saw. Each save records its starting revision. A merge links to both versions.

The relay can group encrypted saves by branch and see their sizes and upload times. The clients decrypt the changes and check their history. If the relay no longer recognizes one of those IDs, sync stops and keeps the local copy.

The tablet and browser use the same Rust code to combine handwriting, text, layers, images and browser shapes. Either one can finish a merge after the other uploads its edits and goes offline. If one writer removes a layer while another draws on it, Weft keeps the layer and the new ink. An erase of an older stroke still applies.

A page that can’t be safely combined stays on its writer’s branch. For example, if an older pen save turns up after a restore, you can still read the earlier revision with the SDK. It won’t undo the restore.

If sync stalls, check the companion’s terminal. `Encrypted enrollment pending` means the second tablet hasn’t verified its starting copy. Check its connection and compare the local pages and images with the version you paired.

## Open an account export offline

Before downloading an export, choose **Settings → Advanced recovery → Save recovery key**. The file records the directory, notebook and draft revisions this client verified. A returning client checks the history it already has. A new client signing in with a password alone can accept a consistent older backup. Keep the matching key file separately for each export.

A sign-in recovery code only works with the relay. On macOS or Linux, set `WEFT_RELAY` to the relay address in your key file. Run this once per library key.

```sh
export WEFT_RELAY=https://your-relay.example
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

```sh
export WEFT_RELAY=https://your-relay.example
export WEFT_API_KEY_FILE=/path/to/weft-api-key
chmod 600 "$WEFT_API_KEY_FILE"
```

The bridge and HTTP adapter also accept the key from a secret manager through `WEFT_API_KEY`, or from a pipe with `WEFT_API_KEY_FILE=-`. Use one source. After a library key change, revoke the old API key and create another.

### Local HTTP

The [HTTP guide](../../apps/web/src/lib/docs/content/api.md) shows how to list notebooks, edit text and restore a page with curl or Python. Run the adapter on the same computer as your script.

### Rust

On macOS or Linux, use the bridge with your API key. The first command after setup lists notebook and folder names. Set `DOC_ID` to a notebook’s `document` value for the second command.

```sh
export WEFT_CACHE="$(mktemp -d)"
cargo run --manifest-path device/Cargo.toml -p weft-revisions --example bridge -- --library
cargo run --manifest-path device/Cargo.toml -p weft-revisions --example bridge -- --library "$DOC_ID"
```

The second command prints one JSON line per live revision with the files that changed, including removals.

Keep that directory for the next run. Append `"$LAST_REVISION"` to the second command to resume. Record the revision only after the other app accepts all its changes. Use the revision ID to recognize a replay.

To bring an older library to a new relay, follow the [offline import guide](../../tools/migrate/README.md).

To follow a save across devices, pass `--trace` instead of a cursor. With a library key, use `-- --library "$DOC_ID" --trace`. The bridge syncs first, so it shows confirmed saves. To see edits waiting to upload, iterate over `book.trace()` in the local JavaScript session or call `journal.history().trace(index)` in Rust, starting at zero. The output leaves out filenames and page contents.

Match packets by ID across devices. The ID is the SHA-256 hash of the encrypted bytes. Rows can arrive in a different order. A large save spans several packets. Its closing `Edit` points to the last `Part` as its parent.

For example, you draw a circle offline in save B while the tablet saves an underline in C. A `Merge` with parent C and source B keeps both. If you restore C, the new `Restore` points back to that merge as its parent and to C as its source. You can still reopen the page with both marks.

To build your own integration, open the library with `Library::from_api_key(relay, secret, cache).await?` as in [the bridge](examples/bridge.rs). Add the SDK to your project with Cargo.

```sh
cargo add weft-revisions --path /path/to/weft/device/revisions
```

`book.read(&revision, &file)?` returns the bytes at that revision or `None` for a removed file. A page’s native file is named `<page UUID>/ink`. Use `book.pages(&revision)?` for page order.

To write a page from an async function, use the revision you read as the parent. A single call to `prepare` must fit in 32 MiB including the header and encryption overhead. Here `book` is mutable and `bytes` holds a complete native page.

```rust
use weft_revisions::{Action, Changes};

let mut changes = Changes::new();
changes.put(file.clone(), book.read(&revision, &file)?, Some(bytes))?;
let packet = book.history().prepare(book.library().into(), revision, Action::Edit, String::new(), changes)?;
let saved = book.publish(&packet).await?;
```

Keep the encrypted packet until you have the receipt. If the reply goes missing, retry the same packet. If another writer got there first, call `book.sync().await?` and read the new revision before editing again.

### Bun

Open a library with `Library.fromApiKey(secret, relay, store)` after initializing WebAssembly. Call `await library.refresh()` to check for new entries. Use `library.list()` to see the directory and `library.open(document)` to get the latest notebook. Close both when done.

While online, call `await library.verifiedKeyFile()` to save a new recovery file before exporting your data. Weft reads each notebook in turn and records its confirmed branch heads, including unmerged drafts. Resolve pending edits first. If a restored server or account export is missing a recorded save, opening that notebook fails. Later edits can still be missing, so keep the file that goes with each backup.

The synchronous `library.keyFile` getter preserves the proof you opened. Without one it returns the directory key (version 2). A verified recovery file (version 3) covers every notebook at the saved revision. A key recovered from a tablet profile (version 4) can have an up-to-date directory and older proofs. It keeps each verified checkpoint, even if you added more notebooks later. A listing alone doesn’t prove a notebook has reached the relay.

When you open a saved recovery file, Weft checks its notebook revisions as you read them. To check all of them up front, call `await library.verifyPins()`. With `{ deferUnavailable: true }` it returns the number of notebooks still on the tablet. Their original revision IDs stay in the file and must match when they return. Saving a new verified file still requires every notebook.

If you register the same notebook in two libraries and change keys in one, open the notebook there and pass its new `keyFile` to `otherLibrary.add([keyFile])`. This updates the key and keeps the notebook in its folder. If the key changes again during the update, repeat with the latest file.

On [Free sync](https://weft.page/docs/library#free-sync), an item’s `availability` can be `tablet`, `requested` or `returning`. The local HTTP adapter returns the same values. A read of one of these items fails with `423`. Use `await library.requestSync(item.document)` or `POST /api/documents/{id}/sync` to request a return. After a refresh, an absent `availability` means you can try to open it.

For an interactive editor, call `await library.markOpened(item.document, book)` once the current page is editable. Pass `true` as the third argument when offline. Call `library.resumeEdits(signal)` after reconnecting. Background reads and sync requests leave the 50-day window unchanged.

Each item in `library.list(true)` includes a `listingRevision`. To move one, call `await library.updateItem(item.document, item.listingRevision, { parent: folderId })`. Include `name` or `pinned` to change them in the same save.

A library profile syncs the tablet’s library, except for Trash and items you’ve paused. Use `await library.pairTablet(issueDeviceToken)` to check saved receipts before requesting a token. If you already have a device token, `library.tabletProfile(deviceToken)` packages the same checkpoints without contacting the relay. Save the result as a private profile. The companion checks each notebook against its local journal before installing it. If a notebook is unavailable, other notebooks can sync while it waits. Profiles with checkpoints require an updated companion. Generate a separate profile for each tablet. After the first connection, the companion can record new notebooks offline. They appear on other devices after the first complete upload. Keep the local history directory with the profile.

For the same tablet, use `library.reconnectTablet(profileJson, issueDeviceToken)`. The callback receives the SHA-256 digest of the old device token. Send it as `before` to `POST /api/pair/encrypted` in the signed-in session. Return `null` when the relay replies `{"reuse":true}` to keep an active transfer, or return the new token. The profile and its encryption key stay on the client.

A new tablet downloads the latest confirmed copy of each book. If a notebook is already on the tablet, Weft looks for a matching revision of that document before it syncs. It can pick up new ink, pages, photos, renames and moves. A missing file alone never deletes a notebook. If a PDF differs from every saved copy, that notebook waits so annotations stay on the right pages. Other notebooks can still sync.

A tablet reports a move to Trash in the encrypted directory without publishing the trashed files. Returning the item on that tablet clears its marker. The browser and Rust SDK hide the subtree from the active list while any marker remains. Notebook names and moves appear in the library once the tablet confirms the save.

A folder can move on one tablet while another renames or pins it. Each copy remembers the fields it last synced. If two devices change the same field, the first change the directory accepts stays visible. Weft keeps the other version on its tablet. A move that would put a folder inside itself or one of its children stays out of the directory.

In JavaScript, `library.list(true)` returns the active library. Use `library.list().filter(item => item.trashed && !item.excluded)` to list Trash. Call `library.previewTrash(document)` and use its `tip` as the read-only revision for `book.editorPage(page, tip)`. Close the book when you finish. Only an imported item with a `restoreRevision` can be restored with `library.restoreItem(document, restoreRevision)`. A stale restore returns 409.

In the paired preview, files in reMarkable Cloud’s separate Trash stay off the relay. The companion saves a local history under `trash-<document UUID>` in the tablet’s history directory. Emptying the trash leaves that history on the tablet.

Folder edits stay in `folder-<document UUID>` under the same history directory. To read one, use `Relay::book_writer(replica, library, stock)` as the writer for `Vault::local_copy`. Set `stock` to `true` for the reMarkable copy.

To read a local copy with the Rust SDK, call `Vault::local_copy` on the directory vault with the profile’s `replica` and the document UUID. Open the subdirectory named by the returned branch with `Journal::open` and the returned vault. Each revision’s `files` entry lists the files present at that save. For an earlier key, use the recovery key from that time.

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

To create a notebook in **My files**, call `await library.createItem('notebook', 'Field notes')`. Use `'folder'` to create a folder. The third argument is the parent folder ID. To retry after a lost reply, pass the same document UUID as the fourth argument on each attempt. The relay saves the blank page and library entry together.

To move several items together, pass the selected entries from `library.list(true)` to `await library.moveItems(items, source, destination)`. Use folder IDs or `''` for the root. Each entry carries its listing revision. The relay accepts the entire move or none of it. A batch can include up to 127 files plus the directory, subject to the 1 MiB request limit.

To reorder pages, pass every live page ID to `await book.saveOrder(tip, ids)`. To insert a blank page, include a fresh UUID in the list and pass `{ add: uuid }` as the third argument. The returned revision is ready to edit offline.

To remove a page, leave its ID out of the list and pass `{ retire: uuid }`. Its ink and images stay in history. The notebook must keep at least one page. Call `await book.syncEditor()` to send your changes.

To set up a new tablet with several notebooks, call `Notebook.recover` for each one on the same relay. Pass the open sessions to `restoreTablet(deviceToken, sessions)` and save the returned profile on the new tablet. Use a fresh encrypted tablet token. Each notebook starts at its own verified revision.

To [recover shapes on a tablet duplicate](../../apps/web/src/lib/docs/content/library.md#recover-shapes-on-a-duplicate), call `const match = await library.recoverShapes(originalId, copyId)`. Check `match.pages` and `match.shapes`, then pass `match` as the third argument to copy the shapes. If either notebook changes between calls, check the pages again. If the reply is lost, retry with the same match. Weft checks the saved changes before reporting success.

### Named drafts

A draft starts at a notebook revision and shares the files already there. Its name and changes are encrypted. Anyone with notebook access and its key can read a synced draft. Only the client with its local writer record can keep editing it. Use persistent storage if you’ll close the app before you’re done.

Given a `Changes` object built against `tip`, save a draft and send it to the relay.

```ts
const { book, tip, library: live } = await library.open(documentId)
const draft = await book.createDraft('Margin notes', tip)
const revision = await book.saveDraft(draft.branch, draft.revision, changes)
await book.flushDraft(draft.branch)
```

The tablet still shows the live notebook. Pull changes and review the version you’ll merge into.

```ts
await book.pull()
const parent = book.head(live)!
// Review the page at parent before publishing.
const merge = await book.stageMerge(live, parent, revision)
if (merge) await book.publish(merge)
```

If a publish returns `409`, pull and check the latest version. A new revision, a closed draft or a key change can supersede your proposal. Save any work you need before calling `await book.discardStaged(id)`. If you lost the reply, retry `publish(id)` with the same ID first.

`book.drafts()` lists names, branch IDs and current revisions. To close a draft, call `await book.retireDraft(branch, revision)` with its last confirmed revision, then `await book.flushDraft(branch)`. Retry the flush after a disconnect. Closing a draft keeps earlier revisions in history. A merge that another device prepared before it saw the closure can still go through if the live notebook hasn’t changed.

### What sync transfers

The relay stores encrypted saves in SQLite. Each packet has an ID, a branch and a parent. The relay can see which account sent it, its size and how it connects to earlier saves. Your browser or tablet reconstructs the notebook. The tablet keeps its native files in plaintext.

An edit can reuse unchanged parts of the previous file. Adding a stroke to a PDF usually sends the ink change and any updated page information. The PDF stays where it is. A new file or a rewrite with little in common with the previous version can still take a full upload.

On reconnect, your device sends the last confirmed revision ID for each branch it knows. If it has the first 100 saves and three more arrived on that branch, it gets those three. A new device opening the same notebook needs all 103. The same applies if the browser cleared its local copy.

The relay lists up to 128 missing packets per response. Compatible clients can receive up to 512 KiB of encrypted data with that list. They fetch larger packets separately by ID. Older clients still get JSON with small packets encoded as base64.

Local encrypted checkpoints speed up page reads. The tablet can also pack several verified packets into one file. Both preserve the original revision IDs and history.

Revoking a token stops network access with that token. Anyone who saved the key and encrypted history can still read that copy.

### Earlier page versions

The [offline importer](../../tools/migrate/README.md) reads a copy of the old database and its files. Each retained save gets an encrypted revision. **History** shows a new version when the page changes. Two checkpoints with identical content share a row. To see both IDs, use `book.versions(tip, 'origin')` and read `origin/point` at each revision. That record keeps the old operation number and checkpoint ID.

If an image was replaced under the same filename, the old relay only kept the latest file. Earlier versions of the page will show that image.
