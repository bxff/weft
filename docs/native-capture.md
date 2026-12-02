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
The adapter can clean up a retained input once it has observed the
acknowledgment. The receiver preserves the archive.

The watcher expects the adapter to supply coherent copies of both pages and
their assets. A change notification alone cannot provide that guarantee.
