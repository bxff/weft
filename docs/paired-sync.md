# Paired sync

Read the [paired sync guide](https://weft.page/docs/paired-sync) for Paper Pro.

## When edits conflict

[How Weft handles overlapping edits and restores](https://weft.page/docs/paired-sync#when-edits-conflict)

## Existing tablets

[Switch an existing tablet to paired sync](https://weft.page/docs/paired-sync#existing-tablets)

## Storage and first sync

The editor keeps its live library at its usual path. Weft waits for the stock writer to stop before updating its private working library. Each writer needs to work offline, survive rollback and keep native state that the other writer may never have seen. A matching filename, timestamp, thumbnail or rendered page cannot establish that two native heads agree.

| Location | What takes space | Why it stays |
| --- | --- | --- |
| Editor and stock working directories | Two native file trees once fully populated, including PDFs, EPUBs, ink, images, metadata and derived files | Either writer can replace, edit or remove a file. A shared inode lets an in-place write change both copies before capture. |
| Rollback archive | Both frozen snapshots, including hidden files, stock index, unknown files and a v1 manifest | An exact pre-pairing recovery point. The manifest records divergent and incomplete documents too. Agreement also requires matching ancestry. |
| Weft notebook journal | Signed saves, encrypted objects, separate observations and pending delivery per writer | A paired notebook usually has one shared history. A physical view can refer to a revision or selection. Exact bytes are retained when replay would produce a different file. |
| Private recovery journals | Raw partial downloads, trash, unresolved handoffs and other material that cannot safely enter shared replay | Locally encrypted evidence specific to each writer. A partial stock download must never replace a complete notebook or appear as a user deletion. |
| Weft relay and reMarkable Cloud | Separate services with different identities and encryption | The Weft relay receives encrypted saves and required objects. Stock can sync the whole signed-in account. Neither service acknowledges the other’s writes. |

See [private archives](../device/rmsyncd/src/encrypted.rs), [stock handoff](../device/rmsyncd/src/encrypted/library/mirror.rs), [per-copy state](../device/revisions/src/journal.rs) and [physical capture](../device/revisions/src/journal/capture.rs). The [revision log](../device/revisions/src/log/delta.rs) stores small file values inline and can reuse authenticated, unchanged large files from earlier saves in that vault. Different filenames still have separate assignments. Identical plaintext in another vault or an unrelated recovery journal cannot substitute for a verified local object. Neither a relay receipt nor a cache checkpoint authorizes pruning history.

### Where the same PDF or photo can appear

* **On the tablet**, the editor and the stock service can each need the complete native file. Consider a stock download while the editor changes an annotated page offline. Each writer needs its own source, placement and attachment names. The companion inspects stock while its worker is stopped. Once a PDF or EPUB is pinned, a different source at the same path cannot silently replace it. A page-local image link stays inside its own copied directory.
* **In one shared journal**, the writers have separate observations and pending deliveries. An observation normally refers to a signed save or a pinned selection of saves. If replay cannot reproduce the bytes a writer actually saw, the observation keeps an encrypted exact copy. Earlier ink identifiers can also require their original mapping. A placement can change while its photo stays identical. The [v3 writer](../device/revisions/src/log/delta.rs) stores files from 32 KiB as references to [encrypted pieces](../device/revisions/src/log/wire.rs) of up to 4 MiB minus 128 bytes. Many signed edits can refer to the same immutable pieces.
* **During recovery**, a competing page may need its own images. A partial download, retired original or unresolved page can have a separate, writer-specific encrypted archive with raw bytes. Even if an attachment also appears in shared history, losing that history must not make a separately archived observation unreadable. The initial rollback snapshots serve a different purpose again. They preserve the original native directory trees and their indexes.

The safe opportunities are avoiding a redundant setup copy, reusing immutable objects within their original trust boundary and avoiding repeat transfers when the recipient can prove possession. Keep independent local files, preserve signed revisions and recheck file contents on retry. A missing file in an unfinished download says nothing about whether the user erased it.

### Count the extra bytes before pairing

With a new frozen pair, the optional [preview command](../device/revisions/README.md#try-paired-sync-on-paper-pro) checks both snapshots and a proposed stock location before creating anything. It reads the complete inputs twice. It requires no account, writes no manifest and never starts either writer. It reports `dryRun: true` with aggregate numbers only. Preparing the pair later repeats the checks.

| Preview fields | How to use them |
| --- | --- |
| `editorBytes`, `stockBytes`, `stockIndexBytes` | Check that the intended inputs are present. A zero-byte input can also mean the wrong empty directory. |
| `manifestBytes`, `workingBytes` | Allow for the manifest at the archive and an independent working copy at the stock location. |
| `frozenAdditionalBytes`, `copiedAdditionalBytes`, `avoidedBytes` | Compare the two methods when you already have the snapshots. |
| `archiveAvailableBytes`, `workingAvailableBytes`, `stockReserveBytes` | Free space can change. The two locations can report the same pool, so never add their free space. Leave the 64 MiB copy reserve plus room for encrypted history, future edits, filesystem overhead and firmware updates. |
| `equalLocal`, `held`, `divergent`, `editorOnly`, `stockOnly` | Compare document and folder counts. Agreement includes ancestry. Held entries have matching local digests without sufficient evidence of agreement. Divergent entries differ. One-sided entries can include partial downloads or deletions. Keep both originals in every case. |

Let E and S be the regular-file byte totals of the frozen snapshots, I the bytes in stock’s top-level `.tree` file and M the manifest size. Starting with the two snapshots, the copied-archive command adds E + S + M + S − I. Preparing the frozen pair in place adds M + S − I. This saves E + S bytes of duplicate setup output. Both retain the same rollback contents and an independent stock working tree. Existing installations are unchanged. Neither path moves, shares or deletes a live file.

This counts logical file lengths. It excludes existing live files, filesystem overhead, sparse allocation, temporary metadata, encrypted history, future edits and transfers by the official service. Keep a free-space margin and independent backups. After a failed preparation a private `.paired-*` draft may remain. It has no authority on retry. Inspect it separately before reclaiming its space. There is no assumption of reflink support. A shared hard link or symlink between the writers is unsuitable as a recovery point.

Run the [synthetic command tests](../device/rmsyncd/tests/paired_migration.rs) from the repository root.

```sh
cargo test --locked --manifest-path device/Cargo.toml -p rmsyncd --test paired_migration -- --nocapture
```

The comparison uses two different 2 MiB PDF payloads, one 96 KiB image and its page-local alias per side, 64 KiB indexes and small catalogue files. On this fixture the copied path added 6,720,062 regular-file bytes. The frozen path added 2,197,972 bytes. The 4,522,090-byte difference is exactly the two input snapshots. The preview predicted all three totals without creating files. The additional regular file count dropped from 15 to 5. The commands produced byte-identical manifests. A stock-side edit through the image alias changed only the working copy.

See [first setup and retry](../device/revisions/README.md#try-paired-sync-on-paper-pro) before preparing a seed. Preparation is local. Activation checks the device profile and firmware. The editor handoff checks the signed-in account before forwarding it to the stock service. Switching back to Weft alone leaves both libraries and the archive intact. Recheck tablet settings after firmware updates.
