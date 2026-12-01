# Desktop installer proposal

This is a design proposal, not a new installer or a claim of Windows support.

## Keep one installer core

Today, the web setup page generates a `bunx @bxff/weft setup` command. The published npm package is a Bun CLI; the installer invokes host `ssh` and `scp`, and its password prompt and SSH multiplexing are built around a terminal and Unix-style paths. Giving that command a window does not make it portable.

Keep npm for people who want a CLI; don't advertise the new backup command from the registry until the package is released. Extract the backup, compatibility check, install, status and uninstall operations from the CLI into one TypeScript core. Leave argument parsing, terminal prompts and output in the CLI adapter. A GUI should call the same operations with typed inputs and progress events. It should not run interpolated shell commands or scrape CLI output.

## Ship in this order

1. **Get stock USB backup working first.** Build on [#94](https://github.com/bxff/weft/pull/94) for native `.rmdoc` export and [#98](https://github.com/bxff/weft/pull/98) for the backup-first setup flow. Reconcile their overlapping setup UI before duplicating it. The first desktop preview can be backup-only: plug in the unmodified tablet, choose a folder, check available disk space, save a native archive, and show what was saved or skipped. Test restoring a noncritical notebook on stock firmware. Checking an archive's integrity is not the same as proving it restores. Explain that stock USB cannot enumerate cloud-only items; users must first bring those onto the tablet. Flag exported files beyond the [100 MB stock USB import limit](https://support.remarkable.com/s/article/Importing-and-exporting-files); don't imply they can be restored over USB or proceed to a reset without a verified alternative. A partial backup, changed inventory or canceled run must not unlock the setup step.
2. **Try a small, downloadable launcher before committing to a desktop framework.** Compile a per-OS executable from the existing Bun/TypeScript code and bundle a small Svelte wizard that opens in the user's browser. Prove that it works without Bun, Node, or a terminal on the target machine. Bind to loopback for that session only, bundle assets locally, validate the origin and a per-launch secret on tool requests, and close the service when setup ends. If the browser handoff is what confuses testers, try a thin Tauri window over the same helper. Don't maintain a separate installer or ship Electron just to show these steps.
3. **Add install only after backup and restore pass.** Show the exact model/firmware, what will change, whether reMarkable requires a reset, and how to go back to stock. Make backup the default and never toggle Developer Mode or reset automatically. Continue with the existing service activation and rollback; verify that a test notebook opens, makes a round trip, and can return to stock sync. Show browser-to-relay and tablet status separately; a connected tablet is not proof a notebook synced.

Use the normal browser for hosted sign-in and terms, or the selected self-hosted relay. Start with a pasted short-lived, single-use pairing code after sign-in; verify relay identity and expiry and use the existing device identity after redemption. Do not put tablet passwords or long-lived device tokens in the command line, deep links, logs, or exported diagnostics. The host's OS account should not need administrator access; tablet-side changes still need supported Developer Mode access. Before enabling full Windows setup, test the USB network and the actual SSH/password path as a standard user, without depending on Unix `ControlMaster` paths or `sshpass`. Verify the SSH host key and explain any expected change after a deliberate reset; never disable the check.

## Releases and Scoop

Start with versioned GitHub release downloads for the OS and architecture actually tested. Build in CI, sign the Windows executable, and sign and notarize macOS downloads. Publish hashes and attestations for the exact release artifacts. Before writing to a tablet, also verify that its daemon binary matches an artifact from the intended tagged release. A host app signature by itself does not verify a separately downloaded daemon.

[Scoop](https://github.com/ScoopInstaller/Install) can later install the same signed Windows download using a versioned manifest and hash. It is an opt-in per-user distribution channel, not the graphical setup flow, a workaround for managed-device restrictions, or a reason to add another installer implementation. Keep the direct download and npm path available. Start with manual, visible host updates; leave tablet firmware and reinstall decisions separate.

## Pilot checklist

- Clean supported macOS and Windows accounts: no terminal/runtime prerequisites for stock USB backup. Test disk-full, cancellation, unplug/replug, nested notebooks and an annotated PDF with an inserted page. Restore a stock archive and confirm ink and text are still editable without replacing the original.
- Separate full-setup gate: supported physical models and firmware, standard-user USB and SSH, failed pairing and expired code, interrupted install, a two-way test notebook, and uninstall back to confirmed stock sync.
- Distribution: verify signed and altered downloads, version and architecture match, and the same artifact works for the direct download and any future Scoop manifest.
- Watch a few new users go from download to a verified first notebook. Record where they get stuck before deciding whether a native window or another distribution channel is useful.
