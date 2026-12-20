import { expect, test } from "bun:test";
import { BACKUP_SERIES, config } from "../src/account-purge";
import { access } from "../src/library-access";
import { verifyStorageUsage } from "../src/storage-usage";
import { jwt, origin, owner, peer, relayFixture } from "./hosted-fixture";
import { bytes, digest, identity, save } from "./pack-fixture";
import { directory, feed, libraryId, seed } from "./relay-fixture";

const fixture = () => relayFixture(false, true, { WEFT_VERIFIED_IMPORT: "", WEFT_LEGACY_IMPORT: "1" });
const proof = (series: string, user = owner, root = directory) =>
  digest(JSON.stringify(["weft/verified-import/1", series, user, root]));
const browser = crypto.randomUUID();
const envelope = (box = "A", slot?: string) =>
  JSON.stringify([box.repeat(160), { recovery: "r".repeat(80), ...(slot && { [browser]: slot.repeat(80) }) }]);

async function prepare(f: Awaited<ReturnType<typeof fixture>>, user = owner) {
  const headers = { authorization: "Bearer " + jwt(user), origin };
  const post = (body: unknown) => fetch(f.base + "/api/account/library", {
    headers, method: "POST", body: JSON.stringify(body),
  });
  const state = async () => {
    const response = await post(null);
    expect(response.status).toBe(200);
    return response.json();
  };
  const first = save(identity(), directory, 1), child = save(identity(), libraryId, 1);
  const setup = { generation: 0, root: directory, anchor: first.commitment, save: first, before: null, envelope: envelope() };
  expect((await post(setup)).status).toBe(200);
  expect(await state()).toMatchObject({ existing: true, generation: 0, import: false });

  // The original IDs are digests of retained ciphertext, distinct from signed commitments.
  const rootBytes = bytes(first.body), bookBytes = bytes(child.body), anchor = digest(rootBytes);
  await f.db.sql`INSERT INTO legacy_ciphertext(user_id,library,seq,branch,parent,id,bytes) VALUES
    (${user},${directory},1,${directory},'new',${anchor},${rootBytes}),
    (${user},${libraryId},1,${libraryId},'new',${digest(bookBytes)},${bookBytes})`;
  const series = await config(f.db.sql, BACKUP_SERIES);
  if (!series) throw Error("Missing backup series");
  return { post, state, headers, series, anchor, child };
}

test("only the verified owner and root skip import while old profiles and pending edits retain archive access", async () => {
  await using f = await fixture();
  const a = await prepare(f), b = await prepare(f, peer);
  const receipt = proof(a.series);
  await seed(f.cloud.store, peer, libraryId, b.child);
  process.env.WEFT_VERIFIED_IMPORT = receipt;
  expect((await a.state()).import).toBe(true); // missing child
  await seed(f.cloud.store, owner, libraryId, a.child);
  const usage = async () => (await f.db.sql`SELECT bytes,legacy_bytes FROM accounts WHERE user_id=${owner}`)[0];
  const before = await usage();
  for (const invalid of ["", "*", receipt.toUpperCase(), proof(a.series, owner, libraryId), proof("other")]) {
    process.env.WEFT_VERIFIED_IMPORT = invalid;
    expect((await a.state()).import).toBe(true);
  }
  process.env.WEFT_VERIFIED_IMPORT = receipt;
  const verified = await a.state();
  expect(verified).toMatchObject({ root: directory, existing: true, generation: 0, import: false });
  expect(JSON.stringify(verified)).not.toContain(receipt);
  expect((await b.state()).import).toBe(true); // same root, different owner
  expect(await usage()).toEqual(before);

  const rewrap = { generation: 0, root: directory, anchor: a.anchor, before: digest(envelope()), envelope: envelope("A", "b") };
  expect((await a.post({ ...rewrap, envelope: envelope("B") })).status).toBe(409);
  expect((await a.post({ ...rewrap, anchor: digest("unknown") })).status).toBe(409);
  expect((await a.post({ ...rewrap, anchor: digest(bytes(a.child.body)) })).status).toBe(409);
  expect((await a.post(rewrap)).status).toBe(200);
  expect((await a.post({ ...rewrap, envelope: envelope("A", "c") })).status).toBe(409);
  const archive = () => fetch(f.base + "/api/encrypted/v3/import?library=" + libraryId, { headers: a.headers });
  const inventory = await fetch(f.base + feed + "/inventory", { headers: a.headers });
  expect(inventory.status).toBe(200);
  expect(inventory.headers.get("x-weft-legacy-import")).toBeNull();
  expect((await (await archive()).json()).rows[0].bytes).toBe(a.child.body);
  await seed(f.cloud.store, owner);
  expect((await a.state()).import).toBe(false);
  await verifyStorageUsage(f.db.sql);

  process.env.WEFT_LEGACY_IMPORT = "0";
  expect((await archive()).status).toBe(404);
  expect((await a.post({ ...rewrap, before: digest(rewrap.envelope), envelope: envelope("A", "c") })).status).toBe(409);
  process.env.WEFT_LEGACY_IMPORT = "1";
  delete process.env.WEFT_VERIFIED_IMPORT;
  expect((await a.state()).import).toBe(true);
});

test("each archived scope needs an active, private representation in the original generation", async () => {
  await using f = await fixture();
  const a = await prepare(f);
  const sql = f.db.sql;
  await seed(f.cloud.store, owner, libraryId, a.child);
  process.env.WEFT_VERIFIED_IMPORT = proof(a.series);
  expect((await a.state()).import).toBe(false);
  await sql`UPDATE pack_runs SET prior=1 WHERE user_id=${owner} AND stream=${libraryId}`;
  expect((await a.state()).import).toBe(true);
  await sql`UPDATE pack_runs SET prior=0,generation=1 WHERE user_id=${owner} AND stream=${libraryId}`;
  expect((await a.state()).import).toBe(true);
  await sql`UPDATE pack_runs SET generation=0 WHERE user_id=${owner} AND stream=${libraryId}`;
  await sql`UPDATE pack_streams SET shared=true,share_generation=1 WHERE user_id=${owner} AND stream=${libraryId}`;
  expect((await a.state()).import).toBe(true);
  await sql`UPDATE pack_streams SET shared=false,share_generation=NULL WHERE user_id=${owner} AND stream=${libraryId}`;
  expect((await a.state()).import).toBe(false);
  await sql`UPDATE legacy_ciphertext SET branch=${libraryId} WHERE user_id=${owner} AND library=${directory}`;
  expect((await a.state()).import).toBe(true);
});

test("completion cannot override pending work, a handoff, an unclaimed account or a restored series", async () => {
  await using f = await fixture();
  const a = await prepare(f);
  const sql = f.db.sql;
  await seed(f.cloud.store, owner, libraryId, a.child);
  process.env.WEFT_VERIFIED_IMPORT = proof(a.series);
  expect((await a.state()).import).toBe(false);
  await sql`INSERT INTO legacy_activity(user_id,library,root,anchor,used,opened,returned,state,pending)
    VALUES (${owner},${libraryId},${directory},${a.anchor},0,0,0,'tablet',true)`;
  expect((await a.state()).import).toBe(true);
  await sql`UPDATE legacy_activity SET pending=false WHERE user_id=${owner}`;
  await sql`UPDATE accounts SET transfer_digest=${digest("pending")} WHERE user_id=${owner}`;
  expect(await access(sql, owner)).toMatchObject({ transferring: true, import: true });
  await sql`UPDATE accounts SET transfer_digest=NULL WHERE user_id=${owner}`;
  expect((await a.state()).import).toBe(false);
  const restored = crypto.randomUUID();
  await sql`UPDATE config SET value=${restored} WHERE key=${BACKUP_SERIES}`;
  expect((await access(sql, owner)).import).toBe(true);
  process.env.WEFT_VERIFIED_IMPORT = proof(restored);
  expect((await access(sql, owner)).import).toBe(false);
  await sql`DELETE FROM library_access WHERE user_id=${owner}`;
  expect(await access(sql, owner)).toMatchObject({ existing: true, import: true });
});
