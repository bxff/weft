# Weft developer tools for private tablet testing

`weft-tablet` is an optional command for screen capture, gestures and PDF export. You can use it without installing the Weft sync service. Weft setup, updates, automatic firmware repair and `weft uninstall` leave this tool alone.

## Install over Wi-Fi

Use a tablet you control. You need an awake tablet on a trusted network, a working root SSH key and a verified tablet host key. On Paper Pro you also need Developer Mode. **Enabling Developer Mode erases a Paper Pro.** Follow the [backup and setup guide](https://weft.page/install) first if it’s off.

On a Mac or Linux computer with stable Rust, rustup, Zig, `cargo-zigbuild` and OpenSSH, run this from the checkout. Substitute the tablet’s Wi-Fi address or an SSH alias.

```sh
export WEFT_TABLET_HOST=root@192.0.2.11
./tools/weft-tablet/install.sh
weft-tablet doctor
```

The script builds the Paper Pro helper locally, installs the host command in Cargo’s bin directory and sends the helper over SSH. To set the address for a single install, use `--host root@ADDRESS`. Add `--rm2` for the experimental reMarkable 2 target. The host must be explicit so a missing address can’t select a relay alias by accident.

Direct Wi-Fi needs no Weft account, companion or server. The first build can fetch a Rust target and crates. After a successful build, `./tools/weft-tablet/install.sh --offline` reuses installed tools and cached crates. A missing dependency stops the build before upload. SSH still needs a path to the tablet. No service starts at boot. Run the script again to update.

### Manual build

1. Open the `tools/weft-tablet` directory of your Weft checkout. Build and install the command on this computer.

   ```sh
   cargo install --locked --path .
   weft-tablet version
   ```

2. Replace `192.0.2.11` below with your tablet’s Wi-Fi address. You can also use an existing SSH alias. The default alias is `weft-tablet`. Put `--host root@ADDRESS` before the command to override it once.

   ```sh
   export WEFT_TABLET_HOST=root@192.0.2.11
   weft-tablet status
   weft-tablet doctor
   ```

   Look for `"reachable":true`. That checks SSH. The last line of `doctor` reports the installed helper version or `missing`. The tool requires noninteractive authentication and strict host-key checking. It refuses the USB address `10.11.99.1`. If the check fails, verify the Wi-Fi address, SSH key and host fingerprint before continuing.

3. Build the helper for the tablet and upload it. For a Paper Pro use these commands.

   ```sh
   rustup target add aarch64-unknown-linux-musl
   cargo zigbuild --locked --release --target aarch64-unknown-linux-musl
   weft-tablet install target/aarch64-unknown-linux-musl/release/weft-tablet
   weft-tablet doctor
   weft-tablet orientation
   weft-tablet screenshot tablet.png
   ```

   For an experimental reMarkable 2 build replace `aarch64-unknown-linux-musl` in all three places with `armv7-unknown-linux-musleabihf`. See [Build](#build) for the tested hardware and firmware.

The upload runs a model check before replacing `/home/root/.local/bin/weft-tablet`. Only install a binary you trust. This command installs no background service. A direct Wi-Fi connection needs no VPS. Check the screenshot before sending input. A tap can trigger a real action and a pen gesture can edit a notebook.

## Examples

```sh
weft-tablet wake
weft-tablet wake --ssh-only
weft-tablet sleep
weft-tablet display-state
weft-tablet power-log
weft-tablet ssh
weft-tablet screenshot tablet.png
weft-tablet tap 0.12 0.08
weft-tablet hold 0.45 0.24
weft-tablet swipe 0.8 0.5 0.2 0.5
weft-tablet pen 0.25 0.4 0.6 0.45
weft-tablet zoom in
weft-tablet zoom out 0.55 0.45
```

Coordinates are fractions of the PNG measured from the top left. On Paper Pro, captures and gestures follow Xochitl’s active orientation by default. Refresh the screenshot after rotating the tablet. Use the same explicit `--rotate 0|90|180|270` for capture and input if you need a fixed angle. Tap, hold, swipe and zoom generate native touchscreen events. Zoom sends a two-finger pinch and works where Xochitl supports pinch-to-zoom, such as the notebook canvas. A pen command emits a real pen gesture and can draw ink if the current notebook tool accepts it. The original Xochitl binary and service run normally throughout. The capture helper reads the display buffer from Xochitl with a read-only file descriptor. It refuses an unsupported or ambiguous framebuffer layout. Gestures go to the existing Linux input device. Firmware and display mode can affect coordinate calibration.

`screenshot -` writes the PNG to stdout. To capture directly on the tablet, run `~/.local/bin/weft-tablet capture > screenshot.png` in a tablet shell. Screenshot files can contain private notebook content.

## Use from a script

```sh
set -eu
weft-tablet wake --ssh-only >/dev/null
weft-tablet status
weft-tablet orientation
weft-tablet screenshot - > current-view.png
# Read current-view.png to choose the coordinates for the next gesture.
```

`status` checks authenticated SSH once and writes one JSON object to stdout. Its exit status is nonzero when SSH is unavailable. `orientation` prints the clockwise rotation of the native portrait frame. A capture sent to stdout contains only PNG bytes. SSH errors and wake progress go to stderr. Take a fresh capture after navigation or a physical rotation so the coordinates refer to the current view.


## Experimental native Qt UI controls

For agent-driven testing on a Paper Pro, the optional
[paperpro-qemu semantic inspector](https://github.com/bxff/paperpro-qemu/tree/5150ed77b4d7d8cf25676c0555c83f915a012cf3/ui-inspector)
can expose actual native Qt labels, roles, enabled state and control IDs.
Use a locally reviewed checkout (Python 3) and a deliberately enabled
loopback-only Qt debug endpoint on the awake test tablet. Developer Mode by
itself does not enable Qt debugging; do not enable it automatically or expose
the privileged Qt endpoint over a network.

Establish the authenticated loopback forward to the **same** verified SSH
alias used for input, in a separate terminal. Example with an explicitly
configured test-only Qt listener on tablet port 3768:

```sh
ssh -a -x -NT -o BatchMode=yes -o StrictHostKeyChecking=yes \\
  -o ExitOnForwardFailure=yes -L 127.0.0.1:3768:127.0.0.1:3768 weft-tablet
```

Then use the native inspector through the host command:

```sh
INSPECTOR=/absolute/path/to/paperpro-qemu/ui-inspector/weft_backend.py
weft-tablet --host weft-tablet ui "$INSPECTOR" 3768 snapshot --text --save snapshot.json
weft-tablet --host weft-tablet ui "$INSPECTOR" 3768 click --snapshot snapshot.json --id ID
weft-tablet --host weft-tablet ui "$INSPECTOR" 3768 actions --spec actions.json --artifacts new-run
weft-tablet --host weft-tablet ui "$INSPECTOR" 3768 interactive --artifacts new-session
```

Use IDs from the actual snapshot and refresh after every action. The adapter
rejects stale targets and input on a sleeping or rotated display. This is an
experimental host integration, not a firmware modification or a new tablet
service. It does not enable Developer Mode, set up a debugger, wake the screen,
download or install code. Close the forward and remove any temporary debug
profile when done. Physical-device calibration and opt-in debug lifecycle
remain to be validated. Semantic snapshots and screenshots can contain
private notebook data; keep them local.

## Build

From this directory with stable Rust and the same `cargo-zigbuild` toolchain used for Weft's tablet daemon:

```sh
mkdir -p dist
cargo build --locked --release
cp target/release/weft-tablet dist/weft-tablet
rustup target add aarch64-unknown-linux-musl armv7-unknown-linux-musleabihf x86_64-unknown-linux-musl
cargo zigbuild --locked --release --target aarch64-unknown-linux-musl
cargo zigbuild --locked --release --target armv7-unknown-linux-musleabihf
cargo zigbuild --locked --release --target x86_64-unknown-linux-musl
cp target/aarch64-unknown-linux-musl/release/weft-tablet dist/weft-tablet-paper-pro
cp target/armv7-unknown-linux-musleabihf/release/weft-tablet dist/weft-tablet-rm2
cp target/x86_64-unknown-linux-musl/release/weft-tablet dist/weft-tablet-relay
cargo test --locked
```

The Linux ARM binaries are the tablet helpers. Use the one for your model. The Paper Pro provisioner targets Ferrari and requires Dropbear 2024.84 or later for batch mode and strict host-key checking. It was exercised on firmware 3.29.1.0 with Dropbear 2025.89. Firmware outside the tested Paper Pro configuration or a new reMarkable 2 build needs hardware validation. The helper rejects unknown models and unrecognized framebuffer layouts.

Once the VPS route is up, `weft-tablet install dist/weft-tablet-paper-pro` updates the tablet helper through it. The build above strips debug symbols to reduce the upload size. The installer allows 90 seconds and checks the uploaded executable on the tablet before replacing the current helper.

## Update or remove the helper

To update, repeat the host and tablet install steps from the newer checkout. A failed model check leaves the old copy in place. The helper lives under `/home/root` and may survive a firmware update. Run `weft-tablet doctor` and check a screenshot before using gestures again. Weft never reinstalls or enables it automatically. Firmware can replace the separate VPS service files.

Let timed wake locks expire or release each one with `weft-tablet allow-suspend ID`. If you provisioned the optional VPS services, [remove those services first](#remove-the-vps-services) from an independent Wi-Fi connection.

Run these commands on your computer, with the same `WEFT_TABLET_HOST` or SSH alias you used to install.

```sh
weft-tablet uninstall
weft-tablet doctor
cargo uninstall weft-tablet
```

The first command removes only the tablet helper. It refuses unfamiliar files, symbolic links and private service installations. Check for `Screen and input helper: missing` before removing the host command. The sync daemon, notebooks and SSH keys stay in place.

## VPS setup

The Paper Pro opens an outbound SSH tunnel to the VPS over its existing internet connection. Each healthy tablet connection publishes an owner-only Unix socket on the VPS. OpenSSH on your computer reaches that socket through a VPS SSH session and authenticates directly to the tablet. An older connection cannot reserve the route after the tablet reconnects.

Use `weft-tablet` as the OpenSSH alias. An authorized computer can use its existing VPS and tablet SSH keys and the verified tablet host key:

```sshconfig
Host weft-tablet
    HostName 127.0.0.1
    User root
    ProxyCommand ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 vps /home/vps-user/.local/bin/weft-tablet-relay reverse-dial
    HostKeyAlias weft-tablet-device
    StrictHostKeyChecking yes
```

The optional `--host` flag takes an OpenSSH alias. Run `weft-tablet doctor` to inspect an available connection. The CLI uses key authentication and strict host-key checking. The tablet SSH login key stays on the authorized client. For a VPS already on Tailscale, the `vps` alias can point at its tailnet address. The tablet side continues to use stock Dropbear against the Internet-reachable VPS SSH endpoint.

Bootstrap using the tablet's existing trusted SSH connection. Build the Linux executable for your VPS architecture and install it for the same VPS account used by the operator alias and the tablet tunnel. Put it at `/home/vps-user/.local/bin/weft-tablet-relay`. On the tablet, put a separate Dropbear-format private key in `/home/root/.config/weft-tablet/vps_relay_ed25519` and pin the verified VPS host key in `/home/root/.ssh/known_hosts`. Add the corresponding public key to the VPS with these authorized-key options:

```text
restrict,command="/home/vps-user/.local/bin/weft-tablet-relay reverse-listen"
```

Apply the tablet-side service with `sh provision-paper-pro.sh USER@VPS_HOST`. The VPS process creates its socket under `~/.config/weft-tablet-relay` in an owner-only directory. Its forced SSH key grants only the relay command. The stock Dropbear instance used by the tool listens on tablet loopback and accepts public-key authentication. Save a copy of the provisioner under `/home/root` for firmware recovery.

The helper, tablet-to-VPS key, and saved installer live under `/home/root`. The service units are installed alongside the firmware's systemd units. A firmware update can replace those units. If the tunnel is absent after the update and first unlock, use the tablet's trusted local SSH connection to run the saved installer again. Recheck `doctor`, a screenshot, and touch calibration on the new firmware. The setup uses the stock firmware update process as shipped.

## Sleep and wake

`sleep` uses the native short power-button path and confirms Xochitl's display state. `wake --ssh-only` waits for authenticated SSH and leaves the display alone. Use it with `ssh`, `documents`, and `export-pdf` for background work. `wake` also returns the display to its normal state when Xochitl reports that it is asleep.

Wi-Fi shuts down when the Paper Pro suspends. Wake the tablet normally and unlock it after a restart. The tunnel reconnects after a successful resume. It may take a few seconds for Wi-Fi to come back. Use `weft-tablet --wait 1m wake --ssh-only` to wait for that connection.

Earlier installations could wake the tablet on a schedule and hold it awake for 35 seconds each time it resumed. Rerun the provisioner over a separate Wi-Fi SSH connection to remove those units. The new setup leaves the tablet’s sleep schedule alone. Check `weft-tablet power-log` for actual suspend and resume events. The screen can show the sleep image while the system is still running.

`weft-tablet keep-awake 10m` holds a kernel wake lock and a system sleep inhibitor on the tablet. It works after you disconnect. Each hold expires on its own, or you can release it early with `weft-tablet allow-suspend ID`. Use a duration between one second and 24 hours. Update the helper on the tablet as well as the command on your computer.

```sh
set -eu
weft-tablet wake --ssh-only
lease_json=$(weft-tablet keep-awake 10m)
lease=$(printf '%s\n' "$lease_json" | jq -er .id)
trap 'weft-tablet allow-suspend "$lease"' EXIT
weft-tablet power-log
weft-tablet export-pdf "$DOCUMENT_ID" actual.pdf
```

On Paper Pro, Xochitl can still blank the screen independently. During a hold the helper wakes it after a confirmed automatic idle transition. The sleep screen can appear briefly. Manual sleep, closing the cover and passcode prompts remain under your control. This depends on the firmware reporting the idle timer and display transition in the system journal.

## Notebook fixtures and PDF comparison

Use `weft-notebook make-rm` to generate a native page offline. For repeatable output, add `--id` with an author UUID. Use `-` as the output path to write binary data to stdout.

```sh
bun build --compile notebook.ts --outfile dist/weft-notebook
printf '%s\n' '[{"points":[[0.15,0.2],[0.45,0.35],[0.85,0.2]],"color":"blue","width":4}]' > strokes.json
dist/weft-notebook make-rm strokes.json page.rm
```

For encrypted libraries, use the [local HTTP adapter](../../device/revisions/README.md#local-http) to list and create notebooks, download pages or edit text. To add ink, use the [Bun SDK](../../device/revisions/README.md#bun). The [fixture test](notebook.test.ts) creates a scratch notebook, sets the blank page’s ink to the generated file, appends a stroke and verifies both revisions after sync. Wait for the tablet to sync before comparing its rendered PDF.

```sh
weft-tablet wake --ssh-only
weft-tablet documents
weft-tablet export-pdf "$DOCUMENT_ID" actual.pdf
sh compare-pdf.sh expected.pdf actual.pdf diffs
```

`export-pdf` calls Xochitl's own document exporter from inside the tablet and transfers the PDF through SSH. Enable the stock USB web interface in the tablet's Storage settings if its renderer is unavailable. The HTTP request travels to the tablet's own local address. Keep that interface private. `compare-pdf.sh` uses Poppler and ImageMagick to compare rendered pixels at 144 DPI and returns a nonzero exit status for differences.

Run the module checks with `cargo test --locked` and `bun test notebook.test.ts`. Build the [Bun SDK](../../device/revisions/README.md#try-it-locally) first. The notebook test starts a local relay with a synthetic fixture.

## Remove the VPS services

To remove the deployed services, use a trusted tablet SSH session that can stay connected while the tunnel stops. On older installations, stop `weft-tablet-private-wake.timer`, `weft-tablet-private-wake.service` and `weft-tablet-private-recovery.service` if present. Stop `weft-tablet-private-resume.service`, `weft-tablet-private-tunnel.service` and `weft-tablet-private-ssh.service`. Remove their unit files from `/usr/lib/systemd/system` and their symlinks from its `multi-user.target.wants` and `sleep.target.wants` directories, then run `systemctl daemon-reload`. Remove the matching forced-command entry from the VPS authorized keys to revoke access. The helper lives at `/home/root/.local/bin/weft-tablet`.

## Technical references

- [reMarkable's Xochitl documentation](https://developer.remarkable.com/documentation/xochitl)
- [Paper Pro framebuffer research](https://github.com/beyondsimulations/goMarkableStream/pull/1)
- [Paper Pro pen and touch evdev experiments](https://github.com/MaximeRivest/remarkable-experiments/tree/e818b66a1ef48a6dcc1ed2f617e416f9fe887931/pen-inject)
- [reMarkable 2 input and calibration](https://github.com/Rakeda/Remarkable-Mirror)
- [OpenSSH transport](https://man.openbsd.org/ssh) and [Yamux multiplexing](https://github.com/hashicorp/yamux)
- [Linux system sleep states](https://docs.kernel.org/admin-guide/pm/sleep-states.html)
- [systemd timer wake behavior](https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html)
