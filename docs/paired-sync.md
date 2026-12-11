# Syncing a tablet with Weft and reMarkable Cloud

Proposed design for paired sync. The current installer gives Weft exclusive access to tablet sync. Running both daemons against the live notebook directory can lose an edit.

For example, Alice adds a stroke in Weft while her reMarkable app is offline. Later, the tablet receives an older copy without that stroke. Its bytes can be identical to a page on which Alice pressed Undo. A modification time, a D-Bus notification, or the last revision Weft downloaded cannot distinguish those cases.

## Who writes where

The tablet editor keeps its native library. Weft owns the editor-facing D-Bus name `no.remarkable.sync` and runs the original `rm-sync` on a separate bus. Stock opens its own durable working copy at the usual library path. The editor still sees its own files at that path. Stock uses the tablet’s normal pairing to talk to reMarkable Cloud.

Weft exchanges changes between the two libraries and the relay. A stock file notification starts that work. Weft tells the editor to reload only after it has applied the change to the editor’s own copy.

The isolated broker keeps separate records for editor and stock changes. Its offline mode starts stock without network access. Online mode uses the tablet’s network. Before launching stock, the broker checks the approved account with the editor and verifies the stock executable. On the first start it also checks the stock working copy against the migration archive while the stock writer is stopped. Xochitl can keep saving to its own copy.

The broker only forwards sign-in for the approved account. Stock authenticates with reMarkable Cloud itself. Weft waits for stock to report a successful first sync before installing new queued changes into the stock copy. If sign-in changes, the broker stops the paired session and keeps both working copies. If stock changes its copy before the first sync can be confirmed, archive the changed copy and verify a new baseline before retrying. Use a new working copy after restoring a backup.

Before either sync service starts after boot, verify the firmware interface, the D-Bus owners and the separation of the two stores. Only the designated writer may change each store while a copy is being taken or applied. An open notebook can have unsaved ink in the editor. Defer its replacement until the editor has saved and released it and ownership is guaranteed through the write. If the firmware cannot provide that guarantee, keep the incoming edit for later.

## Receiving an edit

1. Persist the starting view before allowing a stock sync cycle. Let `rm-sync` finish, stop further writes to its store, and retain the resulting view. A request for one notebook can change others. Compare the whole library, including page order, trash, metadata, original PDFs, and image bytes. A successful D-Bus call alone says nothing about which bytes reached the other client.
2. For each change, record the account, device, document, page, source revision when known, and hashes of the files it uses. Preserve both the incoming and current versions before publishing either. A complete snapshot identifies the bytes stock left in its own store after reconciliation. The remote author’s starting revision needs separate evidence.
3. With a proven common revision, merge supported changes relative to that revision. Independent strokes can both survive. Apply an erase only to the ink it actually removed. Preserve overlays, native text, page identities and referenced assets. When a source revision is unknown, a required file is missing, or two edits cannot be reconciled, keep the versions separately and show the notebook owner what needs review.
4. Write the result only if the destination still matches the version used for the merge. If another edit arrived, retain the pending work and read the new head. Deliver the same accepted result to the tablet and the stock store when each can safely accept it. Record the exact installed bytes so an echo does not become a new edit.

Keep a durable journal per paired library. Before each external write, record the intended bytes, destination, expected head and request ID. After a crash, verify that destination before advancing the journal. A stock notification can wake the coordinator. If the stock service cannot confirm delivery, show it as pending. Serialize changes to a notebook’s page list with its page and asset updates. Install the referenced files first and switch the page list last, so reopening mid-transfer never exposes a page with missing contents.

When a change needs review, let the owner open each version, keep both, or choose one. Bind that choice to the versions they saw. If another edit arrives before they finish, preserve their choice and ask them to review the newer version before applying it.

## Moving an existing library

Save independent copies of the tablet and stock libraries before the first sync. Record matching document bytes and parent chains as local agreement. Keep each version where it was found, including documents that appear on only one side. Applying a change still requires a complete page and asset catalogue and a verified starting revision.

The migration command publishes its two archives and manifest together. A retry with the same migration ID checks the saved copies against the original inputs. If an interruption leaves a `.paired-migration-*` staging directory, it can be removed once the command has stopped.

The first offline reconciliation pass uses the saved receipt digests to verify both generations. It carries supported one-sided ink additions into a fresh pair of working copies and records which notebooks need review. It preserves each side’s stock index and files outside the transferred pages and their activity timestamps.

On startup, the isolated broker installs verified ink changes from two saved migration generations into stock’s working copy. It checks the editor and the stock notebook before replacing each page. If interrupted, it resumes where the installed bytes match the migration and keeps any newer stock edit.

The isolated broker can also apply a verified Weft edit while it is running. It saves the update, parks stock for the batch, and checks the relay revision and stock page again before replacing it. It leaves a conflicting stock version in place.

With `--publish-stock-ink`, Weft can merge supported ink from the stock working copy into an existing notebook. It rereads the page stock reported as changed and checks it against an exact revision that stock and Weft shared. When stock recovery is enabled, a change the relay cannot merge can appear beside the current page in recovery history.

The isolated broker can deliver new Weft notebooks, folders and supported PDFs to Xochitl. It publishes the notebook only after its pages and linked files are in place. When stock creation is enabled, the broker gives stock a separate copy of the same bundle. It installs parent folders first and holds a creation if stock already has that ID.

### Start the paired service

Start with a Weft-only tablet, the two sealed migration archives, a separate stock working copy, and an approval for the signed-in stock account. Keep the paired profile and relay configuration private. All paths in the profile are absolute tablet paths.

| Profile field | What it names |
| --- | --- |
| `relayConfig`, `relayConfigSha256` | The Weft relay pairing file and its SHA-256 |
| `stockLibrary` | The isolated stock working copy |
| `baseMigration`, `baseSha256` | The base migration directory and its manifest SHA-256 |
| `observedMigration`, `observedSha256` | The observed migration directory and its manifest SHA-256 |
| `stockApproval`, `stockApprovalSha256` | The stock account approval file and its SHA-256 |

```sh
weft setup --paired-profile profile.json
```

Use a local Paper Pro build with the paired broker enabled, or pass `--release` with a signed paired tablet build. The service starts after Xochitl and keeps the stock system unit masked. The broker starts genuine stock sync on the separate working copy. Check delivery in Weft and the reMarkable app after setup.

Run `weft setup --weft-only` to restore the Weft-only service. Both libraries remain on the tablet and stock stays masked. Returning the live library to stock sync requires reconciling the two copies first.

During a normal firmware reboot, Weft prepares the stock mask on the next slot and checks it again before rebooting into that slot. If the new stock executable needs a new approval, paired sync stays off and the local library remains available. Firmware recovery and forced reboots bypass the normal update guard.

Moves and renames use the last agreed value of each field. The pass checks both proposed folder trees together and holds moves that would create a cycle or lose their destination. A move carries the parent field, so an independent stroke or rename can survive it.

## Interruptions and conflicts

| Situation | Required behavior |
| --- | --- |
| Offline edit, timeout or restart after sending | Keep the pending request and its stable ID. Look up the receipt or retry the same bytes against the same destination. Track Weft acceptance and stock delivery separately. |
| Same page edited on both sides | Reconcile from a known base or offer both copies. A recovered copy includes its images and can be opened or exported before the owner chooses. |
| Delete against edit, or a page absent from a partial transfer | Require an explicit deletion with a known base. Preserve the edited copy and its place in the notebook until resolved. |
| Concurrent move, reorder or rename | Track documents and pages by ID. If the two placements disagree, keep both proposals. A rename or move must never orphan the page contents. |
| Disk full, storage rotation or a missing asset | Pause the affected transfer. Preserve unsent edits, recovery copies and the last verified source. Resume after all required files fit and pass verification. |
| Re-pairing, account restore, firmware change or rollback | Keep the journal and pending versions. Stop paired sync before restoring files. Restore into a new working copy, then verify the account and approve the migration again. |

## What remains before enabling it

The [native capture tools](native-capture.md#retain-a-sealed-generation) retain changed pages and their image files from independently sealed copies. They verify the archive after a restart. Delivery to either cloud needs its own acknowledgment.

Before rollout, verify the migration of an entire library against both backups. Check edits from the official app, the tablet and Weft after a restart and after reconnecting. Compare page order, text and linked files as well as ink. For a conflict that needs review, verify that both versions remain available.
