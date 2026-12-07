# Rolling Free sync

The relay applies the 50-day window to accounts listed in `WEFT_FREE_SYNC_WINDOW_ACCOUNTS` (comma-separated IDs). Start with a disposable account and the matching browser and tablet builds. Leave other accounts, including paid accounts and accounts with unknown billing status, off the list. Enrollment is configured by the operator. Enabling a billing integration suspends Free enrollment until it can supply verified entitlements. Previously closed documents remain available to request. Self-hosted libraries keep their existing sync behavior by default.

Set `WEFT_FREE_SYNC_CAP_BYTES` to the total allowance for each enrolled account. It defaults to 4 GiB. The existing created-data and source-file limits also apply. Settings shows the enrolled account’s total usage and limit.

## Restore storage

Run one relay writer for the database. Set `WEFT_RETENTION_CAPSULE_DIR` to a dedicated, pre-created directory on persistent storage outside the live database and its backup directory. Give the relay read and write access. Set `WEFT_RETENTION_RESTORES` to a JSON list of independently restored relay database paths with their matching blob directories. Mount the restores read-only. The relay uses them for verification. They can follow your normal backup rotation.

For Compose, pass the window variables to the `cloud` service and mount the directories at those exact container paths. For example, add this to a Compose override and substitute your own paths and Free test account.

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

Before removing a hosted copy, Weft checks a fresh tablet receipt against a separate restore. It saves that document’s recovery data in an encrypted file and records the file’s key in the account’s relay database. This lets Weft restore the document’s editable history under its original ID after the verification backup has rotated out.

If the cold mount is unavailable when the relay starts, hosted content stays online and new expirations pause. Restore the mount and restart the relay before expecting it to expire documents again. Fetches that need unavailable capsule files remain pending until storage is back.

### Recover a relay from backup

1. Stop the old writer and use the offline restore command with the current external deletion ledger. Keep the restored `relay.db` and `relay.db-files` directory together. The offline restore checks the capsule files and gives the restored database a new cold storage identity.
2. Before starting the restored relay, clear `WEFT_RETENTION_CAPSULE_DIR` and leave the original cold directory untouched. The relay reads the restored copies under `relay.db-files/capsules` and pauses new expirations. Verify same-ID recovery on a test account and take a backup of the promoted relay.
3. To resume expiry, stop the restored relay and prepare a new dedicated cold directory. Copy the capsule files from `relay.db-files/capsules` into the new directory, and keep the previous backup. Set `WEFT_RETENTION_CAPSULE_DIR` to the new path. The relay checks the copied files against the database before claiming the directory. After successful startup and verification, remove the redundant local capsule files while the relay is stopped. Keep the original cold directory separate from this recovery.

Remove an account from the list to stop applying the window. Leave the relay version and recovery directory in place so people can still fetch closed documents. Before downgrading to a version without window support, fetch each closed document and wait for it to become ready. Check `GET /api/sync-window` for an empty `documents` map for each previously enrolled account. Keep backups of the database and its recovery files together.

Before expanding enrollment, check a notebook and an annotated PDF across expiry, a relay restart, and a same-ID fetch. Measure reclaimed live bytes separately from the space occupied by backups. The [offline comparison](retention-shadow.md) can use a stopped copy without enrolling an account.
