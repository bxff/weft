# Rolling Free sync

The 50-day window is off by default. Start with one disposable Free account and matching relay, browser, and tablet builds. List its ID in `WEFT_FREE_SYNC_WINDOW_ACCOUNTS`. Additional IDs are comma-separated. Leave paid accounts and accounts with unknown plans off the list. Turning on billing suspends enrollment. Previously expired notebooks can still be fetched.

`WEFT_FREE_SYNC_CAP_BYTES` sets the total allowance per enrolled account. The trial default is 4 GiB. The separate limits for notes and source files still apply. Users can see their allowance in Settings.

## Restore storage

Run one relay writer. Give it a dedicated, writable directory for recovery files outside the database and backup trees. Mount each independently restored database and its matching blobs read-only. To replace a restore, prepare it at a new path and restart with the updated list.

A Compose override for one test account looks like this.

```yaml
services:
  cloud:
    environment:
      WEFT_FREE_SYNC_WINDOW_ACCOUNTS: user_example
      WEFT_FREE_SYNC_CAP_BYTES: "4294967296"
      WEFT_RETENTION_CAPSULE_DIR: /cold/capsules
      WEFT_RETENTION_RESTORES: '["/restored/weft.db"]'
    volumes:
      - /srv/weft-cold/capsules:/cold/capsules
      - /srv/weft-restore:/restored:ro
```

Expiry requires a fresh tablet receipt and a matching restore. Weft saves the editable history in an encrypted recovery file and keeps its key in the relay database. PDFs uploaded from the tablet come back from the same tablet. Browser-imported originals stay in the recovery file. Older backups can hold a PDF until they rotate out.

If the recovery mount is missing at startup, expiry pauses. Remount it and restart the relay. Fetches that need an unavailable file wait for storage to return.

### Recover a relay from backup

1. Stop the old writer and use the offline restore command with the current external deletion ledger. Keep the restored `relay.db` and `relay.db-files` directory together. The offline restore checks the capsule files and gives the restored database a new cold storage identity.
2. Before starting the restored relay, clear `WEFT_RETENTION_CAPSULE_DIR` and leave the original cold directory untouched. The relay reads the restored copies under `relay.db-files/capsules` and pauses new expirations. Verify same-ID recovery on a test account and take a backup of the promoted relay.
3. To resume expiry, stop the restored relay and prepare a new dedicated cold directory. Copy the capsule files from `relay.db-files/capsules` into the new directory, and keep the previous backup. Set `WEFT_RETENTION_CAPSULE_DIR` to the new path. The relay checks the copied files against the database before claiming the directory. After successful startup and verification, remove the redundant local capsule files while the relay is stopped. Keep the original cold directory separate from this recovery.

When a source upload needs to displace an older copy, a read-only worker checks the tablet evidence and restored bytes. The relay pauses that upload and asks the tablet to retry if the verifier is busy, times out, or its inputs change. It rechecks quotas before publishing a verified replacement.

Remove an account from the list to stop applying the window. Leave the relay version and recovery directory in place so people can still fetch closed documents. Before downgrading to a version without window support, fetch each closed document and wait for it to become ready. Check `GET /api/sync-window` for an empty `documents` map for each previously enrolled account. Keep backups of the database and its recovery files together.

Before expanding enrollment, check a notebook and an annotated PDF across expiry, a relay restart, and a same-ID fetch. Compare two copies of the same test library, one with the window and one with only the byte cap. Measure active storage, space retained by backups, and how often an offline open needs the tablet.
