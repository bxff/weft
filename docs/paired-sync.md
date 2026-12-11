# Syncing a tablet with Weft and reMarkable Cloud

Proposed design for paired sync. The current installer gives Weft exclusive access to tablet sync. Running both daemons against the live notebook directory can lose an edit.

For example, Alice adds a stroke in Weft while her reMarkable app is offline. Later, the tablet receives an older copy without that stroke. Its bytes can be identical to a page on which Alice pressed Undo. A modification time, a D-Bus notification, or the last revision Weft downloaded cannot distinguish those cases.

## Who writes where

The tablet editor keeps its native library. On the tested firmware, only one service can own the editor-facing D-Bus name `no.remarkable.sync`. In the proposed setup Weft’s `rmsyncd` owns that name. The original `rm-sync` runs on a separate bus with its own durable library and uses the tablet’s normal pairing to talk to reMarkable Cloud. The stock service must be able to use that pairing directly in its isolated environment.

Before either sync service starts after boot, verify the firmware interface, the D-Bus owners and the separation of the two stores. Only the designated writer may change each store while a copy is being taken or applied. An open notebook can have unsaved ink in the editor. Defer its replacement until the editor has saved and released it and ownership is guaranteed through the write. If the firmware cannot provide that guarantee, keep the incoming edit for later.

## Receiving an edit

1. Persist the starting view before allowing a stock sync cycle. Let `rm-sync` finish, stop further writes to its store, and retain the resulting view. A request for one notebook can change others. Compare the whole library, including page order, trash, metadata, original PDFs, and image bytes. A successful D-Bus call alone says nothing about which bytes reached the other client.
2. For each change, record the account, device, document, page, source revision when known, and hashes of the files it uses. Preserve both the incoming and current versions before publishing either. A complete snapshot identifies the bytes stock left in its own store after reconciliation. The remote author’s starting revision needs separate evidence.
3. With a proven common revision, merge supported changes relative to that revision. Independent strokes can both survive. Apply an erase only to the ink it actually removed. Preserve overlays, native text, page identities and referenced assets. When a source revision is unknown, a required file is missing, or two edits cannot be reconciled, keep the versions separately and show the notebook owner what needs review.
4. Write the result only if the destination still matches the version used for the merge. If another edit arrived, retain the pending work and read the new head. Deliver the same accepted result to the tablet and the stock store when each can safely accept it. Record the exact installed bytes so an echo does not become a new edit.

Keep a durable journal per paired library. Before each external write, record the intended bytes, destination, expected head and request ID. After a crash, verify that destination before advancing the journal. A stock notification can wake the coordinator. If the stock service cannot confirm delivery, show it as pending. Serialize changes to a notebook’s page list with its page and asset updates. Install the referenced files first and switch the page list last, so reopening mid-transfer never exposes a page with missing contents.

When a change needs review, let the owner open each version, keep both, or choose one. Bind that choice to the versions they saw. If another edit arrives before they finish, preserve their choice and ask them to review the newer version before applying it.

## Preserve an existing library

Prepare the migration from two frozen snapshots in separate directories. Use a private output directory outside the live library.

```sh
rmsyncd --prepare-paired-migration "$archive" \
  --editor-snapshot "$editor" --stock-snapshot "$stock" \
  --migration-id "$migration_id"
```

The receipt identifies both archived copies and the manifest digest. The manifest records exact local agreement, differences, and documents present on only one side. Keep the archives separate from writable sync stores. A retry with the same ID verifies both inputs and the saved copies. Preparation leaves both source libraries in place.

Pass `--stock-working DIRECTORY` to create the stock working copy from that archive. Use a new path with a private parent directory. The archived files stay in place, and stock builds a fresh index during its first signed-in sync. An existing working copy is accepted on retry only while it still matches the staged files.

## Interruptions and conflicts

| Situation | Required behavior |
| --- | --- |
| Offline edit, timeout or restart after sending | Keep the pending request and its stable ID. Look up the receipt or retry the same bytes against the same destination. Track Weft acceptance and stock delivery separately. |
| Same page edited on both sides | Reconcile from a known base or offer both copies. A recovered copy includes its images and can be opened or exported before the owner chooses. |
| Delete against edit, or a page absent from a partial transfer | Require an explicit deletion with a known base. Preserve the edited copy and its place in the notebook until resolved. |
| Concurrent move, reorder or rename | Track documents and pages by ID. If the two placements disagree, keep both proposals. A rename or move must never orphan the page contents. |
| Disk full, storage rotation or a missing asset | Pause the affected transfer. Preserve unsent edits, recovery copies and the last verified source. Resume after all required files fit and pass verification. |
| Re-pairing, account restore, firmware change or rollback | Stop delivery, retain the journal and pending versions, and verify the account, destination and writer ownership again. An old receipt cannot authorize a write to a new library. |

## What remains before enabling it

The [native capture tools](native-capture.md#retain-a-sealed-generation) retain changed pages and their image files from independently sealed copies. They verify the archive after a restart. Delivery to either cloud needs its own acknowledgment.

Paired mode still needs a reliable way to close writes on each supported firmware, a durable stock working copy, and a way for people to resolve held changes. On each supported firmware, verify that the isolated stock service can use normal pairing and that the editor can display an incoming change without losing an open page’s pending ink. Before enabling it in the installer, edit the same notebook independently from the official app, the tablet pen and the Weft browser. Verify the resulting ink, text, images and page order in all three. Repeat offline, during a restart, and with a delete against a concurrent edit. Check the rest of the paired library as well as the test notebook.
