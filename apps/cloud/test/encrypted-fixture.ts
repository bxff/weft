import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudStore, encryptedVerifier } from "../src/store";
import type { testDatabase } from "./postgres";
import { directory, libraryId } from "./relay-fixture";

export const primaryOwner = "user_synthetic_owner", secondOwner = "user_synthetic_second";
export const hash = (value: string|Uint8Array) => Bun.SHA256.hash(value,"hex");
export const envelope = JSON.stringify(["A".repeat(160),{ recovery:"x".repeat(80) }]);
export const replica = "65".repeat(16);
export const deviceId = crypto.randomUUID();
export const api = "chs_"+"b".repeat(64), tablet = "che_"+"a".repeat(64);

// Existing PostgreSQL records from two owners who still have encrypted history.
// Use the persisted schema directly, including the old generation-zero grants.
export async function fixture({url,sql}:Awaited<ReturnType<typeof testDatabase>>) {
  await (await CloudStore.open(url)).close();
  await sql`INSERT INTO accounts(user_id,quota) VALUES (${primaryOwner},${256<<20}),(${secondOwner},NULL)`;
  await sql`INSERT INTO config VALUES ('jwt_secret',${"9".repeat(64)})`;
  await sql`INSERT INTO credentials(user_id,id,kind,verifier,label,created_at) VALUES
    (${primaryOwner},${deviceId},'device',${encryptedVerifier(tablet)},'device',${Date.now()}),
    (${secondOwner},${crypto.randomUUID()},'apikey',${encryptedVerifier(api)},'api',${Date.now()})`;
  await sql`INSERT INTO library_access(user_id,root,tag,envelope)
    VALUES (${primaryOwner},${directory},${hash(envelope)},${envelope})`;
  await sql`INSERT INTO creem_customers VALUES ('customer',${primaryOwner})`;
  await sql`INSERT INTO creem_subscriptions VALUES
    ('sub',${primaryOwner},'customer','month',2,'active',${Date.now()+86400000},'invoice',1)`;
  await sql`INSERT INTO creem_invoice_reversals VALUES (${primaryOwner},'sub','prior')`;
  await sql`INSERT INTO creem_checkouts(id,user_id,period) VALUES ('pending',${secondOwner},'annual')`;

  const packet = async (user:string, scope:string, seq:number, parent="new", size=128, branch=scope, rotate=false) => {
    const bytes = Buffer.alloc(size,seq);
    bytes[0]=rotate ? 2 : 1;
    const id=hash(bytes);
    await sql`INSERT INTO legacy_ciphertext VALUES
      (${user},${scope},${seq},${branch},${parent},${id},${bytes})`;
    await sql`UPDATE accounts SET legacy_bytes=legacy_bytes+${size+512} WHERE user_id=${user}`;
    return id;
  };
  const root=await packet(primaryOwner,directory,1);
  const secondRoot=await packet(secondOwner,directory,1,"new",520);
  const anchor=await packet(primaryOwner,libraryId,1);
  const cover=Buffer.alloc(300,1);
  await sql`INSERT INTO encrypted_covers VALUES (${primaryOwner},${libraryId},${anchor},${hash(cover)},${cover})`;
  const dir = mkdtempSync(join(tmpdir(),"weft-encrypted-"));
  return { dir, root, secondRoot, anchor, sql, packet,
    [Symbol.dispose]() { rmSync(dir,{recursive:true,force:true}); } };
}
