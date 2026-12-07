# Hosted account-deletion recovery

A hosted relay can record each deletion in an independent witness before it fences the account and returns `202`. The Worker and its D1 database retain only an encrypted Clerk user ID, a keyed digest for deduplication, and the provider binding. The local SQLite ledger mirrors the witness and belongs outside the relay database, blob tree, and app backup directory.

Every startup of an enrolled relay reads the witness before listening, validates and extends the local mirror, and applies deletion fences. This also applies with the account-deletion UI disabled. The relay refuses startup when the data volume is missing, the witness is unavailable, or the mirror and witness disagree. An uncertain append keeps the affected account closed and pauses new deletion requests while the relay retries that same intent. Unrelated accounts remain online. A confirmed pre-write rejection allows the requester to try again. On restart the relay checks and replays any receipt that reached D1.

In Compose, pass these variables to the cloud service and mount the local ledger directory there.

## Enroll an existing deployment

1. Provision the [private deletion witness](../infra/deletion-witness/) for one deployment. Keep the Worker token and the 32-byte base64url witness key in the relay secret store. Keep a recoverable copy of the witness key outside the VPS and all restorable images. Changing the token is independent of the encryption key. The key must remain available to decrypt past receipts.
2. On the current deployment, stop the previous primary and keep public ingress closed during enrollment. Identify the database, blob directory, deployment name, and pinned Clerk instance and issuer from the running deployment and its trusted configuration. Set `WEFT_DELETION_WITNESS_REQUIRED=1` and the witness and ledger environment variables from `.env.example`. Use `WEFT_DELETION_MIN_GENERATION=0` for a fresh witness with no prior accepted deletions. If this deployment already has deletion intents, reconcile the migration before enrollment. A legacy ledger with local-only entries cannot be silently converted into an independently witnessed ledger.
3. Provision the SQLite mirror once at the selected external path. Use `bun -e 'import { provisionLedger } from "./apps/cloud/src/offline-restore-ledger"; provisionLedger(process.env.WEFT_DELETION_LEDGER_PATH!, process.env.WEFT_DELETION_DEPLOYMENT!)'` from the repository root. The directory must already exist. Keep the file accessible to the relay's service account.
4. With the old primary still stopped, run `bun apps/cloud/src/restore-backup.ts --offline --witness --adopt-existing-db /path/to/relay.db`. This records the witness enrollment in the existing database after replay. Start the updated relay with the trusted environment and check readiness before reopening ingress.

## Restore a backup

Keep the previous primary stopped and keep public ingress closed while selecting trusted storage. Obtain the witness endpoint, token, encryption key, provider binding, deployment name, and trusted generation from outside the selected archive or disk image. On a replacement host, provision an empty SQLite mirror at the external path if none is available. The command checks a retained mirror against the current witness and catches up a stale copy.

```sh
bun apps/cloud/src/restore-backup.ts --offline --witness \
  --archive /path/to/backup \
  --destination /path/to/fresh-restore \
  --ledger "$WEFT_DELETION_LEDGER_PATH" \
  --deployment "$WEFT_DELETION_DEPLOYMENT" \
  --minimum-generation "$WEFT_DELETION_MIN_GENERATION"
```

The archive and destination must be disjoint. The command copies the backup, replays all intents, drains deleted-account blobs, and validates retained blobs before publishing the destination. For an archive captured before witness enrollment, first verify that it belongs to the same deployment, then add `--adopt-witness` to enroll the copy. An old full-disk image may contain both old data and an old service that bypasses replay. Boot it in isolation and use the current relay and trusted configuration before allowing it to serve traffic. Direct startup on an unmarked database is refused when witness configuration is enabled.
