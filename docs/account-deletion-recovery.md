# Hosted account-deletion recovery

These procedures apply to encrypted-only Clerk deployments. For a v1 or mixed backup, use the matching previous release to restore and replay deletions in isolation. Then [migrate a closed copy](../tools/migrate/README.md) to a fresh deployment. Neither enrollment nor witness adoption converts the old notebook schema.

A hosted relay can record each deletion in an independent witness before closing the account. The Worker and its D1 database keep the encrypted Clerk user ID, a keyed digest for deduplication and the provider binding. The relay’s SQLite ledger mirrors the witness. Keep it outside the relay data and backup directories.

At every startup, including when the deletion UI is disabled, an enrolled relay reads the witness and replays deletions before listening. A missing data volume, unavailable witness or conflicting mirror blocks startup. An uncertain append keeps the affected account closed and pauses new deletion requests while the relay retries the same intent. Other accounts remain available. A confirmed rejection before the write lets the requester retry.

## Enroll an existing deployment

1. Provision a [private deletion witness](../infra/deletion-witness/) for this deployment. Keep the Worker token and 32-byte base64url witness key in the relay secret store. Keep a recoverable copy of the key outside the server and its backups. You can rotate the Worker token independently. The original encryption key is required to read earlier receipts.
2. Identify the encrypted database, matching `-files` directory, deployment name, [Clerk instance and issuer](account-deletion-key-rotation.md) from trusted configuration. Stop the primary and keep public access closed. Export the witness and ledger settings shown in [`.env.example`](../.env.example), including `WEFT_DELETION_WITNESS_REQUIRED=1`. For Compose, also pass them to `cloud` and mount the mirror directory. Use `WEFT_DELETION_MIN_GENERATION=0` only for a fresh witness with no prior accepted deletions. Resolve any local-only intents before enrollment.
3. If you need a new mirror, create its parent directory and run this command once from the repository root using the service account.

```sh
bun --no-env-file -e 'import { provisionLedger } from "./apps/cloud/src/offline-restore-ledger"; provisionLedger(process.env.WEFT_DELETION_LEDGER_PATH!, process.env.WEFT_DELETION_DEPLOYMENT!)'
```

Enroll the existing database while the relay is stopped. Use paths accessible to the process running the command.

```sh
bun --no-env-file apps/cloud/src/restore-backup.ts --offline --witness \
  --adopt-existing-db /path/to/weft.db
```

Restart with the trusted settings. Check `/api/health` for `encryptedOnly: true` and `authMode: "clerk"`. If you enabled `WEFT_ACCOUNT_DELETION=1`, check that `accountDeletion` becomes `true` after provider verification.

## Keep off-site copies

The relay publishes a complete backup directory. Back up that directory after publication, including `weft.db`, `encrypted.sha256` and `files/`. The live database alone can be missing archived notebooks. Skip `.incomplete-*` directories.

For example, with [restic](https://restic.readthedocs.io/en/stable/040_backup.html) configured for a separate repository, run these commands from a completed backup directory. Keep it available until the upload finishes.

```sh
restic backup --force .
restic snapshots
```

Record the snapshot ID and the backup directory’s timestamped name. Restic reads the whole backup and stores only chunks missing from the repository. Monitor the last successful upload independently of local rotation. Keep the repository password and deletion witness available if the relay host is lost.

Periodically run `restic check --read-data`. Set `EMPTY_DIR` to a fresh path with the original timestamped name, then run `restic restore "$SNAPSHOT_ID" --target "$EMPTY_DIR" --verify`. Use that directory as the archive below. Rehearse a full restore before reducing local retention. Keep the read-only Free recovery database separate.

## Restore a backup

Stop the previous primary and keep public access closed. Obtain the endpoint, token, witness key, provider binding, deployment name and trusted minimum generation independently of the archive. Export those settings as above. On a replacement host, provision a new mirror if needed. The command compares an existing mirror with the witness and catches up a stale copy.

Select a complete timestamped backup and a fresh destination outside it.

- **Rollback with the stopped primary available.** Export `CLOUD_DB` with its path on the restore host. Keep its SQLite sidecars and `-files/` directory together. The command reads the latest password, passkey and recovery code settings only for matching encrypted profiles in the same backup series. A password changed after the backup still works. A replaced password stays revoked.
- **Host loss or uncertain primary.** Unset `CLOUD_DB`. Never substitute an older database or the Free recovery copy. Neither can confirm which methods an owner has revoked.

If the encrypted archive predates witness enrollment, independently verify its deployment identity before adding `--adopt-witness`.

```sh
bun --no-env-file apps/cloud/src/restore-backup.ts --offline --witness \
  --archive /path/to/backup \
  --destination /path/to/fresh-restore \
  --ledger "$WEFT_DELETION_LEDGER_PATH" \
  --deployment "$WEFT_DELETION_DEPLOYMENT" \
  --minimum-generation "$WEFT_DELETION_MIN_GENERATION"
```

The command checks the copied database and encrypted history, replays deletion intents and publishes `relay.db` with `relay.db-files/`. Keep the witness and external ledger settings for startup.

### Restore archived Free notebooks before startup

If the deployment uses the Free sync window or still has archived notebooks, restore the **same complete backup a second time** to a fresh directory on independent storage outside primary storage and backup rotation. Published backups include archived packets. The primary checks a separate copy before releasing those packets from active storage. This check also applies after removing an account from `WEFT_FREE_SYNC_WINDOW_ACCOUNTS`.

Run the same command with the same deletion witness, ledger, trusted minimum generation and any verified adoption option. Unset `CLOUD_DB` for this copy. It never handles sign-in. Change `--destination`.

```sh
bun --no-env-file apps/cloud/src/restore-backup.ts --offline --witness \
  --archive /path/to/backup \
  --destination /independent/free-restore \
  --ledger "$WEFT_DELETION_LEDGER_PATH" \
  --deployment "$WEFT_DELETION_DEPLOYMENT" \
  --minimum-generation "$WEFT_DELETION_MIN_GENERATION"
```

Mount that second restore read-only. Set these absolute paths in the relay's environment, using paths visible inside the container.

```sh
export CLOUD_DB=/path/to/fresh-restore/relay.db
export WEFT_SYNC_WINDOW_RESTORE=/independent/free-restore/relay.db
```

Never point both settings at the same file. If startup reports a missing recovery snapshot, a deployment mismatch or mismatched history, keep public access closed. Check the mounts and repeat the verified restore to a fresh destination. Preserve the archive and the sync window records.

### Refresh the Free recovery copy

A notebook can leave active storage only when the tablet and recovery copy match its latest history. By default, stop the relay before replacing the read-only restore with a fresh one.

For automatic refresh, mount a dedicated writable directory for the read-only file, outside both primary storage and backup rotation. Set `WEFT_BACKUP_DIR`, `WEFT_SYNC_WINDOW_RESTORE` and `WEFT_SYNC_WINDOW_REFRESH=1`. The directory must support hard links and atomic rename. Leave it under the relay’s sole control.

After each scheduled backup the relay checks a separate copy against the deployment, backup checksum and every archived notebook. It replaces the recovery file only after verification. An active account export postpones this until the next backup. If the log reports a changed recovery mount, stop the service. Keep any `.window-*/previous.db` left by a failed rollback. Restore a verified copy that covers every archived notebook before restarting.

### Reconcile hosted billing

A restore automatically pauses new checkouts, Free archival and account closure on a Creem deployment. Existing linked subscriptions can reverify their payments. A backup can omit a customer's first checkout or a replacement subscription created after the snapshot. Replaying those events alone cannot identify the owner.

1. Keep public traffic closed. Match the deployment, product IDs and mode. Compare the restored checkout and subscription IDs with Creem's complete inventory, including unfinished checkouts and renewals since the backup. Include accounts created after the snapshot.
2. For missing purchases, recover the original request ID, owner, period and checkout ID from independently verified records from the stopped relay and Creem. Restore those bindings in `creem_checkouts` on the primary only. Respect all deletion fences. Never infer ownership from an email or set paid capacity by hand. If a binding is missing or ambiguous, keep the hold and resolve it with the provider.
3. With only the webhook endpoint reachable, request redelivery of outstanding events. Confirm the subscriptions and current payments reconciled. Stop the relay again. Only after accounting for every purchase, run the following against the restored **primary** and restart. Leave the read-only recovery copy untouched.

```sh
sqlite3 -bail "$CLOUD_DB" "DELETE FROM config WHERE key='creem_restore_pending';"
```

Deployments without Creem can skip this step. If enabling billing after a restore, first verify whether the previous deployment ever accepted payments.

### Verify the replacement

Start the relay with the trusted settings and the restored `CLOUD_DB`. Check `/api/health` for Clerk mode and encrypted storage. Check that the deletion ledger covers the trusted minimum generation and that any previously deleted accounts remain closed. If exports are enabled, have a test account owner [open an archived notebook offline with its matching saved key](../device/revisions/README.md#open-an-account-export-offline). Reopen access only after verifying recovery.

All restores clear remembered browser grants, one-time links, tablet tokens and API keys. If the primary was lost or the library key changed, recover with a matching `.weft-key` file or **Use this browser’s key** on a browser that remembers the library. A key pinned to a later revision needs a newer backup.

Boot old disk images in isolation so an earlier service cannot serve accounts before replay.
