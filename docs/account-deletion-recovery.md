# Hosted account-deletion recovery

A deployment with account deletion enabled records accepted requests outside the primary database. Keep its SQLite **deletion ledger** on independent storage outside PostgreSQL, the backup archive and the source checkout. This small ledger contains deletion intents and provider bindings. Notebook history lives in PostgreSQL.

An existing deployment may also use a [private witness](../infra/deletion-witness/). Each receipt contains an encrypted owner ID and a provider binding. The independent ledger mirrors these receipts. Keep the witness encryption key separate from the archive recovery key. Preserve the original witness key across Worker token changes.

## Preserve existing authority

- Keep the original `WEFT_DELETION_DEPLOYMENT`, `WEFT_DELETION_LEDGER_PATH`, [provider identity](account-deletion-key-rotation.md) and the highest independently confirmed `WEFT_DELETION_MIN_GENERATION`. Use zero only on a new ledger with no accepted requests.
- For an enrolled witness retain `WEFT_DELETION_WITNESS_REQUIRED=1`, its URL, token and 32-byte base64url key. Keep a recoverable copy of that key outside this server.
- Supply these settings to the offline importer, recovery command and relay at every startup, even with account deletion disabled. Mount the independent directory separately in Compose. The [environment template](../.env.example) lists the settings.

A missing or stale ledger, conflicting witness or changed deployment stops startup. A verified witness may refill a missing suffix of a matching mirror. Never lower the trusted generation, replace conflicting history with an empty ledger or boot an old service image on the public network.

## Initial enrollment

Skip enrollment for deployments already bound to an external ledger. The [one-shot import](relay-recovery.md) preserves those bindings. For new enrollment, stop relay writers, keep PostgreSQL running privately and export the trusted settings above plus `WEFT_DATABASE_URL`. Use a dedicated directory. Create a new ledger only once.

```sh
bun --no-env-file -e 'import { provisionLedger } from "./apps/cloud/src/offline-restore-ledger"; provisionLedger(process.env.WEFT_DELETION_LEDGER_PATH!, process.env.WEFT_DELETION_DEPLOYMENT!)'
```

For a standalone ledger, bind the deployment while offline.

```sh
bun --no-env-file apps/cloud/src/restore-backup.ts --offline --enroll-ledger
```

For an independently provisioned witness, resolve any local-only intents first, then use the witness enrollment command with its original settings.

```sh
bun --no-env-file apps/cloud/src/restore-backup.ts --offline --enroll-witness
```

Enrollment replays deletion fences in PostgreSQL. It cannot convert mixed or unencrypted legacy libraries. Preserve all original evidence and resolve identity or provider mismatches before retrying.

## During recovery

Follow the [PostgreSQL replay procedure](relay-recovery.md#replay-before-reopening). The recovery command checks the trusted ledger floor and every recorded fence before publishing the replacement. Later deletion receipts take precedence over older notebook data. A pending deletion remains closed across a crash and is retried with the original provider binding. A confirmed rejection allows retry. An uncertain witness response keeps the account closed while the relay reconciles that intent.

## Reconcile existing Creem deployments

Recovery pauses new checkouts, Free offloading and account closure for previously enabled billing. Keep public traffic closed. Match the original mode and product IDs and compare restored subscriptions, payments and unfinished checkouts with the complete provider inventory. Use the [checkout recovery procedure](weft-plus-creem.md) for a verified missing checkout ID. Never infer ownership from an email or grant paid capacity manually.

Allow only the webhook path for outstanding signed event redelivery. Confirm each purchase and current plan. For unresolved or ambiguous bindings keep the hold. After reconciliation stop application writers again, then run this as the database owner against the verified replacement using local peer authentication. Substitute the actual database name.

```sh
psql -X -v ON_ERROR_STOP=1 -d weft -c "DELETE FROM config WHERE key='creem_restore_pending'"
```

Deployments that never accepted payments can skip this step.

## Reopen

Restart with the trusted settings. Check `/api/health` for protocol 3, encrypted storage and Clerk authentication. If `WEFT_ACCOUNT_DELETION=1`, confirm `accountDeletion` becomes true after provider verification. Confirm previously deleted owners remain closed, current users can unlock their libraries and a test owner can open a new encrypted export offline. Verify a fresh independent backup before enabling Free. Finish device and peer reconciliation in the [recovery runbook](relay-recovery.md).
