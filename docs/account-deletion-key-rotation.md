# Rotating the Clerk key for account deletion

For a new deletion ledger, set `WEFT_DELETION_PROVIDER_INSTANCE_ID` to the instance ID returned by Clerk's authenticated `GET /v1/instance`. Use the matching primary Frontend API issuer from `GET /v1/domains`. The relay verifies both with the configured secret before offering account deletion or processing queued provider jobs. If startup verification cannot complete, the relay holds new requests and queued provider work. The relay still applies the locally restored deletion fences. An outage after verification leaves newly committed requests pending for retry.

Use two active Clerk secrets on the same instance for a planned rotation.

1. Confirm both secrets return the same instance ID and primary issuer. Load them through the deployment's secret store and record only the verification result.
2. Keep the same deployment identity, external ledger and independently recorded minimum generation. For an [enrolled relay](account-deletion-recovery.md), retain the witness binding and its encryption key. Quiesce the old relay before starting its replacement with the new secret and the same issuer and instance ID.
3. Check that the replacement advertises the deletion capability and that a Development-only canary job restored from before the rotation completes with the new key. Confirm a mismatched instance cannot drain the job, and an unavailable provider leaves the restored fence in place.
4. Revoke the old secret after verification. Keep the current deletion ledger independent of relay backups and make the issuer and instance ID available to the recovery operator.

A ledger already containing a secret-bound or storage-only intent requires separate migration. The relay holds the provider workflow if asked to use the new binding on that ledger. Keep the old ledger and its provider binding with its backups. Keep the instance ID configured on any relay that uses a v2 ledger. A rollback to a secret-bound key configuration holds that ledger’s provider work. Changing historic tags or their generation in place would let an older ledger omit the migration.
