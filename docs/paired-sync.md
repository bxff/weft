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

### Count the extra bytes before pairing

Let E and S be the regular-file byte totals of the frozen snapshots, I the bytes in stock’s top-level `.tree` file and M the manifest size. Starting with the two snapshots, the copied-archive command adds E + S + M + S − I. Preparing the frozen pair in place adds M + S − I. This saves E + S bytes of duplicate setup output. Both retain the same rollback contents and an independent stock working tree. Existing installations are unchanged. Neither path moves, shares or deletes a live file.

This counts logical file lengths. It excludes existing live files, filesystem overhead, sparse allocation, temporary metadata, encrypted history, future edits and transfers by the official service. Keep a free-space margin and independent backups. After a failed preparation a private `.paired-*` draft may remain. It has no authority on retry. Inspect it separately before reclaiming its space. There is no assumption of reflink support. A shared hard link or symlink between the writers is unsuitable as a recovery point.

Run the [synthetic command tests](../device/rmsyncd/tests/paired_migration.rs) from the repository root.

```sh
cargo test --locked --manifest-path device/Cargo.toml -p rmsyncd --test paired_migration -- --nocapture
```

The comparison uses two different 2 MiB PDF payloads, one 96 KiB image and its page-local alias per side, 64 KiB indexes and small catalogue files. On this fixture the copied path added 6,720,062 regular-file bytes. The frozen path added 2,197,972 bytes. The 4,522,090-byte difference is exactly the two input snapshots. The additional regular file count dropped from 15 to 5. The commands produced byte-identical manifests. A stock-side edit through the image alias changed only the working copy.

See [first setup and retry](../device/revisions/README.md#try-paired-sync-on-paper-pro) before preparing a seed. Preparation is local. Activation checks the device profile and firmware. The editor handoff checks the signed-in account before forwarding it to the stock service. Switching back to Weft alone leaves both libraries and the archive intact. Recheck tablet settings after firmware updates.
