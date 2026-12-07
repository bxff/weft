# Weft developer tools for private tablet testing

Use `weft-tablet` to give a coding agent or CI job control of a physical test tablet. It can capture the stock reMarkable screen, tap a button, or draw with the pen. The examples below assume you have built the tool and set up SSH. On Paper Pro you need Developer Mode and an existing root SSH key.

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

Apply the tablet-side service with `sh provision-paper-pro.sh USER@VPS_HOST WAKE_INTERVAL_SECONDS`. The VPS process creates its socket under `~/.config/weft-tablet-relay` in an owner-only directory. Its forced SSH key grants only the relay command. The stock Dropbear instance used by the tool listens on tablet loopback and accepts public-key authentication. Save a copy of the provisioner under `/home/root` for firmware recovery.

The helper, tablet-to-VPS key, and saved installer live under `/home/root`. The service units are installed alongside the firmware's systemd units. A firmware update can replace those units. If the tunnel is absent after the update and first unlock, use the tablet's trusted local SSH connection to run the saved installer again. Recheck `doctor`, a screenshot, and touch calibration on the new firmware. The setup uses the stock firmware update process as shipped.

## Sleep and wake

`sleep` uses the native short power-button path and confirms Xochitl's display state. `wake --ssh-only` waits for authenticated SSH and leaves the display alone. Use it with `ssh`, `documents`, and `export-pdf` for background work. `wake` also returns the display to its normal state when Xochitl reports that it is asleep.

On the Paper Pro, the stock sleep hooks bring Wi-Fi down during system suspend. An internet packet sent while the radio is off cannot wake it. The provisioner can use the tablet's RTC and refreshes the tunnel after resume. A 35-second recovery window combines a kernel wake lock with a systemd-logind sleep inhibitor so Xochitl can postpone its next suspend request while Wi-Fi and DNS return. The VPS publishes a fresh socket after verifying that the tablet's SSH service answers.

Periodic RTC wake is off by default (`0`). Choose `120`, `300`, `600`, `900`, `1800` or `3600` seconds to enable it. The tablet can suspend between wake windows. A longer interval reduces how often the tablet powers up the network at the cost of a longer potential wait. For a 30-minute schedule, run `weft-tablet --wait 31m wake --ssh-only` to wait through the interval and allow time for Wi-Fi to return. A shutdown, hibernation, missing network, or a locked first boot can require someone at the tablet. `power-log` shows kernel success and failure counts and the latest suspend and resume events. A display state named `DeepSleep` can coexist with running Linux.

For a bounded job, `keep-awake` takes a timed kernel wake lock and leaves the display alone. The hold expires even if the caller disconnects. It guards kernel autosleep. Firmware can still request systemd-managed sleep independently of the kernel wake lock.

```sh
set -eu
weft-tablet wake --ssh-only
lease_json=$(weft-tablet keep-awake 10m)
lease=$(printf '%s\n' "$lease_json" | jq -er .id)
trap 'weft-tablet allow-suspend "$lease"' EXIT
weft-tablet power-log
weft-tablet export-pdf "$DOCUMENT_ID" actual.pdf
```

For a continuously available development session, use the tablet's Auto sleep setting under General → Battery.

## Notebook fixtures and PDF comparison

The separate `weft-notebook` command uses the Weft v6 codec and HTTP API. It uses `https://api.weft.page` by default. Set `WEFT_URL` to your relay's origin if you self-host. Create an API key under Weft's Settings → Devices & API keys and pass it as `WEFT_API_KEY` for listing, creating, reading, and editing notebooks. `import-rm` uses Weft's sign-in session token (`WEFT_SESSION_TOKEN`) for its existing atomic import endpoint. A stable request ID lets the same import be retried without a second notebook. `make-rm` runs offline. Use credentials for the Weft account your tablet already syncs with. The tablet control commands use SSH keys independently of these account credentials.

```sh
bun build --compile notebook.ts --outfile dist/weft-notebook
dist/weft-notebook create 'Empty scratch notebook' --id "$SCRATCH_NOTEBOOK_ID"
printf '%s\n' '[{"points":[[0.15,0.2],[0.45,0.35],[0.85,0.2]],"color":"blue","width":4}]' > strokes.json
dist/weft-notebook make-rm strokes.json page.rm
# Use a stable request UUID when retrying the same import.
dist/weft-notebook import-rm page.rm 'CI scratch notebook' --request-id "$IMPORT_REQUEST_ID"
```

Creation and import return the notebook UUID. Use `list` to find its page UUID, then `rm-get DOC PAGE before.rm` to read the page and revision. Supply that revision to `append-strokes DOC PAGE strokes.json --revision REVISION`. The CLI checks the revision before appending, and the relay rejects stale blob writes or reconciles compatible native edits on an operation-backed page. Use one writer per page and author, with a distinct stable `WEFT_NOTEBOOK_AUTHOR` UUID for each independent writer. For typed notes, run `text-get DOC PAGE`, then `text-put DOC PAGE notes.txt --revision REVISION`. Wait for the paired tablet to sync the fixture before comparing what its renderer produces.

```sh
weft-tablet wake --ssh-only
weft-tablet documents
weft-tablet export-pdf "$DOCUMENT_ID" actual.pdf
sh compare-pdf.sh expected.pdf actual.pdf diffs
```

`export-pdf` calls Xochitl's own document exporter from inside the tablet and transfers the PDF through SSH. Enable the stock USB web interface in the tablet's Storage settings if its renderer is unavailable. The HTTP request travels to the tablet's own local address. Keep that interface private. `compare-pdf.sh` uses Poppler and ImageMagick to compare rendered pixels at 144 DPI and returns a nonzero exit status for differences.

Run the module checks with `cargo test --locked` and `bun test notebook.test.ts`. The notebook integration test starts an isolated relay with a synthetic fixture.

To remove the deployed services, use a trusted tablet SSH session that can stay connected while the tunnel stops. Stop `weft-tablet-private-wake.timer` first, then stop `weft-tablet-private-resume.service`. Stop `weft-tablet-private-recovery.service`, `weft-tablet-private-wake.service`, `weft-tablet-private-tunnel.service` and `weft-tablet-private-ssh.service`. Remove their unit files from `/usr/lib/systemd/system` and their symlinks from its `multi-user.target.wants` and `sleep.target.wants` directories, then run `systemctl daemon-reload`. Remove the matching forced-command entry from the VPS authorized keys to revoke access. The helper lives at `/home/root/.local/bin/weft-tablet`.

## Technical references

- [reMarkable's Xochitl documentation](https://developer.remarkable.com/documentation/xochitl)
- [Paper Pro framebuffer research](https://github.com/beyondsimulations/goMarkableStream/pull/1)
- [Paper Pro pen and touch evdev experiments](https://github.com/MaximeRivest/remarkable-experiments/tree/e818b66a1ef48a6dcc1ed2f617e416f9fe887931/pen-inject)
- [reMarkable 2 input and calibration](https://github.com/Rakeda/Remarkable-Mirror)
- [OpenSSH transport](https://man.openbsd.org/ssh) and [Yamux multiplexing](https://github.com/hashicorp/yamux)
- [Linux system sleep states](https://docs.kernel.org/admin-guide/pm/sleep-states.html)
- [systemd timer wake behavior](https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html)
