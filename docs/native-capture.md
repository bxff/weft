# Retaining an isolated native edit

Use `rmsyncd --receive-native-capture` to retain two saved versions of a page
when an isolated native writer provides no common revision. The command reads
an already frozen set of page and resource files and saves both versions in a
private local archive. Its receipt reports `held` with reason
`unverified-producer-base`.

The adapter supplies one UTF-8 JSON manifest after both copies and their
resource inventories are ready. A changed-path notification can wake the
adapter. The adapter still needs a stable copy of each page and its resources
from their respective views. Keep that input available until the command
returns a successful receipt.

```json
{
  "version": 1,
  "captureId": "11111111-1111-4111-a111-111111111111",
  "doc": "22222222-2222-4222-a222-222222222222",
  "page": "33333333-3333-4333-a333-333333333333",
  "local": {
    "page": { "file": "local.rm", "sha256": "<digest of local.rm>" },
    "assets": [{ "name": "photo.png", "file": "local-photo.png", "sha256": "<digest>" }]
  },
  "incoming": {
    "page": { "file": "incoming.rm", "sha256": "<digest of incoming.rm>" },
    "assets": [{ "name": "photo.png", "file": "incoming-photo.png", "sha256": "<digest>" }]
  }
}
```

Use lowercase SHA-256 hex strings and distinct single-component filenames for
all staged files. `capture.json` is reserved for the archive manifest. Asset
names may match across versions. Put the manifest and payloads in one
directory outside the live notebook store. Create a separate private spool
owned by the user that runs the command. The manifest is limited to 64 KiB,
each page to 32 MiB, and each asset to 20 MiB.

On Linux the receiver checks mount origins as well as the directory paths.
The adapter must provision separate backing directories for the producer,
staging area, and archive, and keep the directory and mount layout stable
while the receiver runs.

```sh
mkdir -m 700 /path/to/recovery
rmsyncd --receive-native-capture /path/to/ready/ready.json \
  --capture-spool /path/to/recovery \
  --xochitl-dir /path/to/live/xochitl
```

The receipt's `directory` contains the exact manifest as `capture.json`, both
pages and both resource inventories. Repeating the same input returns the same
directory. Reusing a capture ID with different bytes is an error. The receiver
has no network or editor integration. A separate integration remains
responsible for isolating the producer and deciding how to resolve the archive.
Version 1 requires a page file on both sides. Version 2 records one explicitly
absent page with `"page": null`. Both sides still list the asset files that
were present. A missing page records only the state of the supplied view.
It supplies no evidence of deletion, Undo, or a common revision.

An interrupted process may leave a `.preparing-*` directory. Successful
receipts always refer to a committed `capture-<uuid>` directory.

## Process captures as they arrive

Supervise a separate local receiver process to pick up ready captures after a
restart and as the adapter stages them:

```sh
mkdir -m 700 /path/to/inbox /path/to/recovery
rmsyncd --watch-native-captures /path/to/inbox \
  --capture-spool /path/to/recovery \
  --xochitl-dir /path/to/live/xochitl
```

Build each capture in a temporary directory directly under the private inbox.
Write and sync every file, including the manifest named `ready.json`, then
sync the directory. Rename it to `ready-<captureId>` and sync the inbox. Use
a lowercase UUID in both the directory name and the manifest. Keep the ready
directory and all of its files unchanged until acknowledged. The inbox and
recovery spool must be separate from each other and the live notebook store.

The receiver scans at startup, wakes on directory changes, and rescans
periodically. After retaining a capture durably, it renames the original
directory to `retained-<captureId>`. The archive uses the corresponding
`capture-<captureId>` name inside the recovery spool. A restart between those
steps checks the existing archive and completes the rename. A failed job
keeps its ready directory for inspection while other captures can proceed.
The acknowledgment certifies raw retention. Before relying on the archive as
a complete copy of supported image resources, run the verification below.

The watcher expects the adapter to supply coherent copies of both pages and
their assets. A change notification alone cannot provide that guarantee.

## Stage a frozen pair

The producer can assemble the ready directory directly from two frozen native
views using their standard notebook layout:

```sh
rmsyncd --stage-native-capture /path/to/inbox \
  --capture-local /path/to/local-view --capture-incoming /path/to/incoming-view \
  --capture-id 11111111-1111-4111-a111-111111111111 \
  --capture-doc 22222222-2222-4222-a222-222222222222 \
  --capture-page 33333333-3333-4333-a333-333333333333 \
  --xochitl-dir /path/to/live/xochitl
```

Close out the writes to each view before staging. Both roots must be separate
from each other, the inbox, and the live library. The command copies the
`<doc>/<page>.rm` file and the regular asset files directly under
`<doc>/<page>/` from each view, preserving the original filenames in each
manifest branch. An absent asset directory is treated as empty. The command
uses separate temporary storage and makes the job visible to the watcher once
the manifest and its files are durable.

For a frozen view where one side has no page file, pass
`--capture-absent-side local` or `--capture-absent-side incoming`. The
command requires the designated page file to be absent and the other page to
be present. It accepts a missing document directory on the designated side,
and retains any assets present there when the directory exists. With neither
option, both files are required and the manifest stays at version 1.

On Linux, an explicit OverlayFS view must have backing directories that the
command can open by absolute path in its mount namespace. Its lower layers,
data-only layers, upper directory, and work directory must be separate from the
other capture roots and the live library. Use upper and work directory names
without backslashes so the kernel's reported mount options resolve to a single
path. The namespace's existing root filesystem and its bind aliases are
checked as logical directories, including when a container's root filesystem
is itself an overlay.

Keep the mount layout, backing directory names, and bindings fixed from view
mounting through staging. The kernel remembers the backing names supplied at
mount time. Rebinding a backing name can leave the overlay reading from a
different directory than the current name resolves to.

Reuse the capture ID when retrying the same sealed input. A conflicting retry
leaves the original inbox entry unchanged. A successful stage means the job is
ready for recovery processing. The watcher records its separate acknowledgment
after it has verified the durable archive.

The staging receipt reports the directory observed as `ready` or `retained`
and its exact `manifestSha256`. The digest remains the same on a successful
retry and after the watcher archives the manifest. Persist it with the capture
ID to identify the expected archive even after the inbox directory has moved.
Use the capture ID to look up its current name after the watcher moves it.
Keep retained inputs until the adapter has observed the acknowledgment and
finished any staging retries for that ID. Before removing inputs that must
preserve their supported images, verify the archive as described below.

Supply views whose application-level writes have completed. The command
captures the files present in those views and checks them during staging. It
cannot recover a missing image from a partially written source, infer the
remote edit's starting revision, or make a shared writable directory a
snapshot.

## Verify the retained archive before cleanup

```sh
weft verify-native-capture /absolute/path/to/recovery/capture-11111111-1111-4111-a111-111111111111 \
  --expect-manifest-sha256 "$manifest_sha256"
```

Use the canonical path to the immutable `capture-<uuid>` directory. The
command checks the exact capture manifest and both branches' listed file digests.
Every supported live image reference must resolve to a nonempty file in its
own branch. Deleted image placements need no image file. An unreadable page,
unsupported resource record, ambiguous filename, absent payload, or file alias
causes a nonzero exit. The archive and staged inputs are left untouched.

On success, stdout contains one JSON object with `captureId`, `doc`, `page`,
`manifestSha256`, and separate `local` and `incoming` results. Each branch
reports its `pageSha256` and required `images` with their original `name` and
verified `sha256`. For the absent side of a version 2 archive,
`pageSha256` is null and `images` is empty. The verifier still checks all
listed asset digests for that side. A version 3 archive records one observed
page and its assets. Its result includes `observed: true`, with the capture in
`local`. Pass the stager's `manifestSha256` as
`--expect-manifest-sha256` before cleaning up the retained input. The command
requires the exact receipt digest when that option is supplied. A raw archive
can be useful for recovery even if this check fails. Keep the retained input for
inspection in that case.

The check covers the presence and hashes of supported native image resources.
Producer identity, common ancestry, a completed stock write, and whether an
image decodes remain separate checks.

## Retain a sealed generation

For a complete stock run, start the capture watcher and use the generation tool
from this repository. Prepare a durable, caller-owned `0700` workspace with
six `0700` directories. Put independent sealed copies in `before` (stock before
the run), `incoming` (stock after it), and `local` (Weft). Start with empty
`inbox`, `spool`, and `journal` directories. The workspace must be outside the
actual live store and have no nested mounts. Keep all input copies and the
filesystem layout unchanged until verification finishes.

Start the watcher in a separate terminal:

```sh
rmsyncd --watch-native-captures "$workspace/inbox" \
  --capture-spool "$workspace/spool" --xochitl-dir "$live_store"
```

Then run the generation tool from the repository root:

```sh
bun --no-env-file tools/weft-tablet/retain-native-generation.ts \
  --workspace "$workspace" --generation "$generation_uuid" \
  --live-store "$live_store" --rmsyncd "$rmsyncd_binary"
```

Use canonical absolute paths. Keep the watcher running until verification
returns. Use the same workspace and generation UUID on retry. The tool compares
page and asset bytes, stages supported changes, and checks each archive against its recorded
receipt. It reports `verified` for a complete generation and exits nonzero when
held. Changes it cannot archive, such as document sidecars, keep the generation
held even if individual pages were retained. The tool leaves the source copies
in place and never publishes a merge.

The [paired sync design](paired-sync.md) describes how captures would fit into a
sync cycle with the stock reMarkable service.
