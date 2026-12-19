import type { SQL } from "bun";
import { BACKUP_SERIES, config, verifySchema } from "./account-purge";
import { access, readEnvelope } from "./library-access";
import { guardDeletionLedgerStartup, type WitnessSnapshot } from "./offline-restore-ledger";

/** A named WAL boundary is created only with the relay stopped. Recording
 * the seal first makes it impossible to reopen the source between the final
 * journal flush and promotion of the isolated copy. */
export async function markBoundary(sql: SQL) {
  const boundary = crypto.randomUUID();
  await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(1877,1)`;
    await verifySchema(tx);
    if (!(await tx`SELECT pg_try_advisory_xact_lock(1877,3) ok`)[0].ok) throw Error("Stop the relay before sealing recovery");
    if (await config(tx,"recovery_boundary")) throw Error("The deployment is already sealed");
    await tx`INSERT INTO config VALUES ('recovery_boundary',${boundary})`;
  });
  return boundary;
}

/** The physical restorer must have authenticated the independently recorded
 * boundary and replayed through its LSN before calling this on the new copy.
 * No credentials are taken from a stale snapshot of the account. */
export async function finishRecovery(sql: SQL, boundary: string, env: NodeJS.ProcessEnv, witness?: WitnessSnapshot) {
  return sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(1877,1)`;
    await verifySchema(tx);
    if (!boundary || await config(tx,"recovery_boundary") !== boundary) throw Error("The required recovery boundary was not replayed");
    if (!(await tx`SELECT pg_try_advisory_xact_lock(1877,3) ok`)[0].ok) throw Error("Recovery target is serving");
    // The marker disappears only on commit. Every failed check rolls back
    // both its removal and all attempted authority changes.
    await tx`DELETE FROM config WHERE key='recovery_boundary'`;
    await guardDeletionLedgerStartup(tx,env,witness);

    // A rolled-back grant must never revive. Keep only the replayed account
    // unlock methods. Refresh browser slots from an authenticated client.
    await tx`DELETE FROM credentials`;
    await tx`UPDATE pack_streams SET shared_closed=true WHERE shared AND NOT shared_closed`;
    await tx`DELETE FROM config WHERE key IN ('jwt_secret','verified_backup')`;
    await tx`DELETE FROM recovery_receipts`;
    await tx`DELETE FROM pack_objects WHERE expires_at IS NOT NULL`;
    let user = "";
    for (;;) {
      const [owner] = await tx`SELECT user_id FROM library_access WHERE user_id>${user} ORDER BY user_id LIMIT 1`;
      if (!owner) break;
      user = owner.user_id;
      const { envelope } = await access(tx,user);
      const [box,slots] = readEnvelope(envelope);
      const keep = ["password","salt","passkey","credential","recovery"];
      const updated = JSON.stringify([box,Object.fromEntries(Object.entries(slots).filter(([id]) => keep.includes(id)))]);
      await tx`UPDATE library_access SET envelope=${updated},tag=${Bun.SHA256.hash(updated,"hex")},receipt=NULL WHERE user_id=${user}`;
    }
    await tx`UPDATE creem_subscriptions SET paid_until=0`;
    await tx`INSERT INTO config VALUES ('creem_restore_pending','1') ON CONFLICT DO NOTHING`;
    const series = crypto.randomUUID();
    await tx`UPDATE config SET value=${series} WHERE key=${BACKUP_SERIES}`;
    return series;
  });
}
