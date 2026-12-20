import type { SQL } from "bun";
import { BACKUP_SERIES, config } from "./account-purge";
import { appendPack, containsSave, inventoryTags, isStream, type PackContext } from "./packs";
import type { CloudStore } from "./store";

const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const invalid = () => Response.json({ error: "Invalid library access" }, { status: 400 });
const conflict = () => Response.json({ error: "Library access changed" }, { status: 409 });

// Key changes cover the whole library. The 128-stream limit on directory
// moves cannot apply to this transaction. Every inventory fence contains
// 96 hex characters, and every signed marker needs more than 512 bytes.
// These early bounds reject malformed arrays without excluding any valid
// request that fits in the existing body limit.
export const libraryBodyLimit = 8 << 20;

/** Opaque password, passkey, recovery and browser slots retain the original wire format. */
export function readEnvelope(envelope: unknown) {
  if (typeof envelope !== "string" || envelope.length > 6 << 20 || !envelope.startsWith('["')) throw invalid();
  let parsed;
  try { parsed = JSON.parse(envelope); } catch { throw invalid(); }
  if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" ||
      parsed[0].length < 128 || !/^[A-Za-z0-9+/]+={0,2}$/.test(parsed[0]) ||
      !parsed[1] || typeof parsed[1] !== "object" || Array.isArray(parsed[1]) ||
      Object.keys(parsed[1]).length > 128 || !(parsed[1].password || parsed[1].passkey || parsed[1].recovery) ||
      !!parsed[1].password !== !!parsed[1].salt ||
      Object.entries(parsed[1]).some(([id, value]) => typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) ||
        (id === "credential" ? !parsed[1].passkey || value.length > 2048 :
          id === "salt" ? value.length !== 24 || !value.endsWith("==") :
          !/^(password|passkey|recovery|link|[a-f0-9-]{36})$/.test(id) || value.length !== (id === "link" ? 92 : 80)))) {
    throw invalid();
  }
  return parsed as [string, Record<string, string>];
}

const archiveEnabled = (generation: number) => generation === 0 && process.env.WEFT_LEGACY_IMPORT !== "0";

// Only the unlocked owner can verify the original aliases inside signed
// imports. Bind that deployment attestation to the current recovery series.
// A missing stream or pending handoff still requires the ordinary reader.
async function verifiedImport(tx: SQL, user: string, root: string) {
  const receipt = process.env.WEFT_VERIFIED_IMPORT;
  if (!hash(receipt)) return false;
  const series = await config(tx, BACKUP_SERIES);
  if (!series || receipt !== Bun.SHA256.hash(JSON.stringify(["weft/verified-import/1", series, user, root]), "hex"))
    return false;
  const [result] = await tx`SELECT
    EXISTS(SELECT 1 FROM legacy_ciphertext WHERE user_id=${user} AND library=${root} AND branch=${root})
    AND NOT EXISTS(SELECT 1 FROM legacy_activity WHERE user_id=${user} AND pending)
    AND NOT EXISTS(
      SELECT 1 FROM (SELECT DISTINCT library FROM legacy_ciphertext WHERE user_id=${user}) l
      WHERE NOT EXISTS(SELECT 1 FROM pack_streams s
        WHERE s.user_id=${user} AND s.stream=l.library AND NOT s.shared AND s.revision>0
          AND EXISTS(SELECT 1 FROM pack_runs r WHERE r.user_id=s.user_id AND r.stream=s.stream
            AND r.prior=0 AND r.generation=0))
    ) AS complete`;
  return result.complete;
}

export async function access(tx: SQL, user: string) {
  const [record] = await tx`SELECT root,tag,envelope FROM library_access WHERE user_id=${user}`;
  if (record && Bun.SHA256.hash(record.envelope, "hex") !== record.tag) throw Error("Invalid library access record");
  const [data] = await tx`SELECT
    EXISTS(SELECT 1 FROM accounts WHERE user_id=${user} AND transfer_digest IS NOT NULL) AS transferring,
    coalesce((SELECT generation FROM accounts WHERE user_id=${user}),0) AS generation,
    EXISTS(SELECT 1 FROM legacy_ciphertext WHERE user_id=${user}) AS import,
    EXISTS(SELECT 1 FROM pack_streams WHERE user_id=${user} AND NOT shared AND revision>0) AS active`;
  // The first rotation pins a v3 directory. Replaying the old archive into
  // that key would try to verify its new anchor against the pre-rotation log.
  return { ...record, ...(data.transferring && { transferring:true }),
    existing: !!record || data.active || data.import, generation: data.generation,
    import: data.import && archiveEnabled(data.generation) &&
      !(record && !data.transferring && await verifiedImport(tx, user, record.root)) };
}

type Admit = (delta: number, scope: string, staging?: boolean) => Promise<void>;

// Check framing before checking inventories or appending markers. The transaction still checks
// ownership and inventory, and appendPack verifies each signed marker.
export function rotationInputs(root: string, expected: unknown, additional: unknown) {
  if (!Array.isArray(expected) || !expected.length || expected.length > libraryBodyLimit / 96 ||
      !Array.isArray(additional) || additional.length > libraryBodyLimit / 512) throw invalid();
  const tags = new Map<string, string>();
  for (const entry of expected) {
    if (!isStream(entry?.stream) || !hash(entry?.tag) || tags.has(entry.stream)) throw invalid();
    tags.set(entry.stream, entry.tag);
  }
  if (!tags.has(root)) throw conflict();
  const catalogues = new Map<string, unknown>();
  for (const item of additional) {
    if (!isStream(item?.stream) || item.stream === root || catalogues.has(item.stream) ||
        !tags.has(item.stream) || !item.save) throw invalid();
    catalogues.set(item.stream, item.save);
  }
  return { tags, catalogues };
}

/** Lock the owner before checking the old profile. A rotation commits its
 * new directory marker, access, generation and grant retirement together. */
export async function enroll(
  store: CloudStore, tx: SQL, ctx: PackContext, admit: Admit, current: number, input: unknown, claiming = false,
) {
  const user = ctx.user;
  const { root, before, envelope, anchor, generation, rotate, revokeDevice, expected, save, additional = [] } =
    (input ?? {}) as Record<string, unknown>;
  if (!isStream(root) || !hash(anchor) || typeof envelope !== "string" || !Number.isSafeInteger(generation) ||
      (rotate !== undefined && rotate !== true) ||
      (!rotate && (revokeDevice !== undefined || expected !== undefined || !Array.isArray(additional) || additional.length)) ||
      (revokeDevice !== undefined && (typeof revokeDevice !== "string" ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(revokeDevice)))) throw invalid();
  const [box] = readEnvelope(envelope);
  const previous = await access(tx, user);
  if (previous.transferring || claiming && !rotate) throw conflict();
  const tag = Bun.SHA256.hash(envelope, "hex");
  const receipt = Bun.SHA256.hash(JSON.stringify(input), "hex");
  if (previous.tag === tag && (await tx`SELECT 1 FROM library_access
    WHERE user_id=${user} AND root=${root} AND receipt=${receipt}`).length) return previous;
  if (generation !== current || (previous.root && previous.root !== root) ||
      before !== (previous.tag ?? null) || tag === previous.tag) throw conflict();
  if ((await tx`SELECT 1 FROM pack_streams WHERE user_id=${user} AND stream=${root} AND shared
    UNION ALL SELECT 1 FROM sync_window WHERE user_id=${user} AND library=${root}`).length) throw conflict();

  const appendMarker = async (stream: string, value: unknown) => {
    const ids = (value as {objects?:unknown})?.objects;
    if (!Array.isArray(ids) || ids.length>4096 || !ids.every(hash)) throw invalid();
    if (rotate && ids.length) {
      // PUT happened before the compare-and-swap. Rebind only the exact
      // unexpired, unreferenced objects named by this signed marker.
      const rows=await tx`UPDATE pack_objects SET generation=${current+1}
        WHERE user_id=${user} AND stream=${stream} AND generation=${current}
          AND expires_at>statement_timestamp() AND active_refs=0
          AND id IN (SELECT jsonb_array_elements_text(${ids}::jsonb)) RETURNING id`;
      if (rows.length!==ids.length) throw conflict();
    }
    const result=await appendPack(tx,ctx,admit,current+(rotate ? 1 : 0),stream,[value]);
    if (result.inserted!==1) throw conflict();
  };

  if (rotate) {
    if (claiming ? previous.envelope || current !== 0 || !previous.import : !previous.envelope || readEnvelope(previous.envelope)[0] === box) throw conflict();
    if (!save || current >= 2147483647) throw conflict();
    const { tags, catalogues } = rotationInputs(root, expected, additional);
    const streams = [...tags.keys()];
    // Offloading does not change the encrypted inventory tag. A device may
    // have hidden a previously verified notebook while the browser prepared
    // rotation. Recheck visibility before revoking the old credentials.
    if ((await tx`SELECT 1 FROM sync_window WHERE user_id=${user} AND state<>'online'
          AND library IN (SELECT jsonb_array_elements_text(${streams}::jsonb)) LIMIT 1`).length ||
        (await inventoryTags(tx, user, streams)).some((v, i) => v !== tags.get(streams[i]!))) {
      throw conflict();
    }
    if (catalogues.size) {
      // Check all catalogue addresses in one query before the first append.
      // The owner lock keeps their authority and inventory stable throughout.
      const [allowed] = await tx`SELECT count(*)::int AS n FROM pack_streams p
        WHERE p.user_id=${user} AND NOT p.shared AND p.revision>0
          AND p.stream IN (SELECT jsonb_array_elements_text(${[...catalogues.keys()]}::jsonb))
          AND NOT EXISTS (SELECT 1 FROM sync_window w WHERE w.user_id=p.user_id AND w.library=p.stream)`;
      if (allowed.n !== catalogues.size) throw conflict();
      for (const [stream, marker] of catalogues) await appendMarker(stream, marker);
    }
    if (revokeDevice && !await store.revoke(user, "device", revokeDevice, tx)) throw conflict();
    await tx`UPDATE accounts SET generation=generation+1 WHERE user_id=${user}`;
    await tx`UPDATE pack_streams SET shared_closed=true WHERE user_id=${user} AND shared AND NOT shared_closed`;
    await tx`DELETE FROM encrypted_covers WHERE user_id=${user}`;
    await tx`DELETE FROM tablet_reports WHERE user_id=${user}`;
  }
  if (save !== undefined) {
    const marker = save as { commitment?: unknown; objects?: unknown };
    if (!marker || marker.commitment !== anchor) throw invalid();
    if (!rotate && previous.existing) throw conflict();
    await appendMarker(root,save);
  } else {
    // The sealed profile can still name its original archive anchor when
    // adding a browser slot after the verified conversion.
    const legacy = archiveEnabled(current) && previous.root === root &&
      previous.envelope && readEnvelope(previous.envelope)[0] === box &&
      (await tx`SELECT 1 FROM legacy_ciphertext WHERE user_id=${user} AND library=${root}
        AND branch=${root} AND id=${anchor}`).length;
    if (!legacy && !await containsSave(tx, user, root, current, anchor)) throw conflict();
  }
  await tx`INSERT INTO library_access(user_id,root,tag,envelope,receipt)
    VALUES (${user},${root},${tag},${envelope},${receipt})
    ON CONFLICT(user_id) DO UPDATE SET tag=excluded.tag,envelope=excluded.envelope,receipt=excluded.receipt`;
  return access(tx, user);
}
