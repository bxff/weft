import type { SQL } from "bun";

type Packet = { library: string; seq: number; branch: string; parent: string; id: string; bytes: Buffer | null };

/** Read-only cutover archive. Use a keyset cursor and project only the bounded
 * page's bytea values. A single old source packet can be as large as 32 MiB. */
export async function legacyPage(tx: SQL, user: string, after: string | null, completeOnly = false, library: string | null = null) {
  const cursor = after === null ? null : /^([0-9a-f]{32})\.([1-9][0-9]{0,15})$/.exec(after);
  if (library !== null && (!/^[0-9a-f]{32}$/.test(library) || cursor && cursor[1]!==library) ||
      after !== null && (!cursor || !Number.isSafeInteger(Number(cursor[2])))) {
    throw Response.json({ error: "Invalid import cursor" }, { status: 400 });
  }
  const page = await tx<Packet[]>`WITH candidates AS MATERIALIZED (
    SELECT library,seq,octet_length(bytes) AS n FROM legacy_ciphertext c WHERE user_id=${user}
      AND (${library}::text IS NULL OR c.library=${library})
      AND (NOT ${completeOnly} OR NOT EXISTS (SELECT 1 FROM legacy_activity w WHERE w.user_id=c.user_id
        AND w.library=c.library AND w.pending))
      AND (library,seq)>(${cursor?.[1] ?? ""},${cursor?.[2] ?? "0"}::bigint) ORDER BY library,seq LIMIT 65
  ), ranked AS (
    SELECT *,row_number() OVER w AS pos,sum(n) OVER w AS total FROM candidates WINDOW w AS (ORDER BY library,seq)
  )
  SELECT r.library,r.seq::float8,branch,parent,id,
    CASE WHEN pos=1 OR (pos<=64 AND total<=4194304) THEN stored.bytes END AS bytes
    FROM ranked r JOIN legacy_ciphertext stored USING(library,seq)
    WHERE stored.user_id=${user} ORDER BY r.library,r.seq`;
  const rows = [];
  for (const row of page) {
    if (!row.bytes) break;
    if (!Number.isSafeInteger(row.seq) || row.bytes.length > 32 << 20 || Bun.SHA256.hash(row.bytes, "hex") !== row.id) {
      throw Error("Corrupt retained ciphertext");
    }
    rows.push({ ...row, bytes: row.bytes });
  }
  const last = rows.at(-1);
  return { rows, next: last && page.length > rows.length ? last.library + "." + last.seq : null };
}

export async function importPage(tx: SQL, user: string, after: string | null, library: string | null = null) {
  const { rows, next } = await legacyPage(tx, user, after, true, library);
  const pending = after === null ? await tx`SELECT root,library,anchor FROM legacy_activity
    WHERE user_id=${user} AND pending AND (${library}::text IS NULL OR root=${library} OR library=${library})
    ORDER BY library LIMIT 8193` : [];
  if (pending.length > 8192) throw Error("Pending tablet list too large");
  return { rows: rows.map(row => ({ ...row, bytes: row.bytes.toString("base64") })), next, ...(pending.length && { pending }) };
}
