# Testing a closed notebook page

The standard Weft install handles tablet sync itself. For development, `paired-window.sh` can exchange an existing handwritten notebook page with a Weft relay on a tablet configured for stock sync. It runs on demand. Delivery from the tablet to reMarkable Cloud still needs verification.

## Run an exchange

Use a test notebook whose tablet and Weft copies have the same document ID, page ID, and native page bytes. Close it to **My files** and leave it closed through the exchange. The supervisor requires the stock editor and sync service to be running and the ordinary Weft daemon to be inactive.

The supervisor runs on the tablet. It expects `paired-window.sh`, the ARM build of `rmsyncd`, and a standalone `weft` executable together under `/home/root/weft/paired`. The relay URL and Weft device token come from `/home/root/weft/cloud.json`. For a Paper Pro, build both executables from the same checkout. The companion build uses Cargo, Zig, and the AArch64 musl Rust target.

```sh
bun build --compile --target=bun-linux-arm64 apps/cli/src/cli.ts --outfile=weft
cargo zigbuild --manifest-path device/Cargo.toml --locked --no-default-features \
  --release --target aarch64-unknown-linux-musl
```

Copy `weft`, `device/target/aarch64-unknown-linux-musl/release/rmsyncd`, and `device/installer/paired-window.sh` to the directory above. On the tablet, register the shared page once:

```sh
cd /home/root/weft/paired
./paired-window.sh --editor-closed DOCUMENT_UUID PAGE_UUID --enroll
```

After an edit, close the notebook and run the same command without `--enroll`. Weft checks the page against the last shared version and pauses the tablet writers for the exchange. An `exchanged` receipt means the native page file and the relay returned identical bytes. The supervisor then restarts the stock services. reMarkable Cloud delivery requires a separate read from an official client.

## When edits disagree

The exchange supports ordinary pen strokes on existing layers. An erase, a missing stroke, or two incompatible edits to the same layer can require review. A missing or trashed page, a changed catalogue, or a page with companion image files also stops the exchange.

To export retained versions into a new directory:

```sh
./weft sync-closed-page --document DOCUMENT_UUID --page PAGE_UUID \
  --export-conflicts /home/root/weft/conflict-export
```

`versions.json` identifies the shared base, the tablet and relay versions, and any interrupted exchange. Each hash names a corresponding `.rm` file. After reconciling the copies, enroll again when their bytes match. If writer restoration was interrupted, run `./paired-window.sh recover` and check the tablet.

The [native capture tools](native-capture.md) also retain pages and their image files from sealed copies. Migrating a live library from the standard install and automatically scheduling exchanges remain outside this developer command.
