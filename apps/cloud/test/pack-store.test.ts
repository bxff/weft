import { afterAll, beforeAll, expect, test } from "bun:test";
import { flowSeeds } from "../../../scripts/flow-seeds";
import { exportPacks, handlePacks, inventoryTag, type PackContext, streamProof } from "../src/packs";
import { CloudStore } from "../src/store";
import { Usage } from "../src/usage";
import { identity, reseal, save, tag, type Save } from "./pack-fixture";
import { testDatabase } from "./postgres";
import { entryBytes, proof, sizedSave } from "./relay-fixture";

const writer = identity(), limit = 256 << 10;
let db: Awaited<ReturnType<typeof testDatabase>>, store: CloudStore, owner: PackContext, control: PackContext;
beforeAll(async () => {
  db = await testDatabase();
  store = await CloudStore.open(db.url);
  const usage = await Usage.open(store, undefined, { capacity: 0, quota507: 0 }, false);
  owner = usage.context({ userId: "alice", via: "selfhost" }, true);
  control = usage.context({ userId: "bob", via: "selfhost" }, true);
}, 30_000);
afterAll(async () => { try { await store?.close(); } finally { await db?.close(); } });

async function write(stream: string, saves: Save[], op = "append", ctx = owner) {
  const req = new Request("http://relay.invalid/api/encrypted/v3/" + stream + "/" + op, {
    method: "POST", body: JSON.stringify({ saves }),
  });
  expect((await handlePacks(req, ctx))?.status).toBe(200);
}

// A DELETE followed by an identical INSERT changes the row version.
const runs = (stream: string, ctx = owner) => db.sql<{ writer: string; first_seq: string; n: number; version: string }[]>`
  SELECT writer,first_seq,n,xmin::text AS version FROM pack_runs
  WHERE user_id=${ctx.user} AND stream=${stream} AND prior=0 ORDER BY writer,first_seq`;

async function verify(stream: string, all: Save[]) {
  expect(await inventoryTag(db.sql, "alice", stream)).toBe(tag(stream, all));
  expect(await streamProof(db.sql, "alice", stream, "verify")).toBe(proof("verify", all));
}

test("a pen lift leaves signed packs that cannot join their neighbors untouched", async () => {
  const penBytes = entryBytes(save(writer, "0".repeat(32), 2));
  const kib = (n: number) => n << 10;
  for (const [index, { sizes, expected, unchanged }] of [
    { sizes: [limit - 1], expected: [1, 1], unchanged: 1 },
    { sizes: [limit - penBytes], expected: [2], unchanged: 0 },
    { sizes: [150, 160, 170, 180, 190, 200, 210].map(kib), expected: [1, 1, 1, 1, 1, 1, 2], unchanged: 6 },
    { sizes: [60, 70, 70, 60, 60, 70, 70].map(kib), expected: [3, 3, 2], unchanged: 2 },
    { sizes: Array<number>(7).fill(400), expected: [8], unchanged: 0 },
  ].entries()) {
    const stream = String(index).repeat(32);
    const old = sizes.map((size, i) => sizedSave(stream, i + 1, size, writer));
    const pen = save(writer, stream, old.length + 1);
    await write(stream, old);
    const before = await runs(stream);
    const charge = await store.usageTotal("alice");
    await write(stream, [pen]);
    const after = await runs(stream);
    expect(after.map(row => row.n)).toEqual(expected);
    expect(after.slice(0, unchanged)).toEqual(before.slice(0, unchanged));
    expect(await store.usageTotal("alice")).toBe(charge + entryBytes(pen));
    await verify(stream, [...old, pen]);
  }
});

test("late gaps can split an old run, move its tail into the next and still preserve rollback", async () => {
  const stream = "a".repeat(32);
  const all = [90, 100, 50, 80, 170, 90, 210].map((kib, i) => sizedSave(stream, i + 1, kib << 10, writer));
  await write(stream, all.filter(e => e.seq !== 1 && e.seq !== 6));
  expect((await runs(stream)).map(row => row.n)).toEqual([3, 1, 1]);
  const late = [all[5]!, all[0]!];
  await write(stream, late);
  const filled = await runs(stream);
  expect(filled.map(row => row.n)).toEqual([3, 2, 1, 1]);
  await write(stream, late);
  expect(await runs(stream)).toEqual(filled);
  await verify(stream, all);
  const old = all[4]!;
  all[4] = reseal(identity(), stream, old, 0);
  await write(stream, [all[4]!], "replace");
  await verify(stream, all);
  const prior = [];
  for await (const file of exportPacks(db.sql, "alice")) {
    if (file.path.startsWith("packs/" + stream + "/prior/")) prior.push(...JSON.parse(Buffer.from(file.bytes).toString()));
  }
  expect(prior).toEqual([old]);
});

// All slots fit in one eight-save compaction window per writer. The extra
// byte prevents an exactly full run becoming a permanent boundary. A fresh
// account receiving everything at once must get the same physical grouping.
for (const seed of flowSeeds(3)) {
  test(`mixed signed gaps and replacements match one-shot packing, seed ${seed}`, async () => {
    let state = seed;
    const pick = (n: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * n);
    };
    const stream = "c" + seed.toString(16).padStart(31, "0");
    const keys = [writer, identity()];
    const pending = keys.flatMap(key => Array.from({ length: 8 }, (_, i) =>
      sizedSave(stream, i + 1, ((1 + pick(220)) << 10) + 1, key)));
    const accepted: Save[] = [];
    while (pending.length) {
      const count = Math.min(pending.length, 1 + pick(5));
      const batch = Array.from({ length: count }, () => pending.splice(pick(pending.length), 1)[0]!);
      await write(stream, batch);
      accepted.push(...batch);
      if (batch.length === accepted.length || !pick(3)) {
        const i = pick(accepted.length), old = accepted[i]!;
        accepted[i] = reseal(keys.find(key => key.writer === old.writer)!, stream, old, 0);
        await write(stream, [accepted[i]!], "replace");
      }
    }
    await write(stream, accepted, "append", control);
    const layout = async (ctx: PackContext) => (await runs(stream, ctx)).map(({ version, ...shape }) => shape);
    expect(await layout(owner)).toEqual(await layout(control));
    await verify(stream, accepted);
  });
}

test("malformed coverage, sequence evidence or offsets still abort the append", async () => {
  const stream = "b".repeat(32);
  const old = [limit / 2, limit / 2 - 1].map((size, i) => sizedSave(stream, i + 1, size, writer));
  await write(stream, old);
  const rejected = async (row: Save) => {
    const before = await runs(stream);
    const response = await write(stream, [row]).catch(cause => cause);
    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(500);
    expect(await runs(stream)).toEqual(before);
  };
  await db.sql`UPDATE pack_writers SET coverage='{}' WHERE stream=${stream}`;
  await rejected(old[0]!);
  await db.sql`UPDATE pack_writers SET coverage='{[1,3)}' WHERE stream=${stream}`;
  const pen = save(writer, stream, 3);
  await db.sql`UPDATE pack_runs SET evidence=set_byte(evidence,111,3) WHERE stream=${stream}`;
  await rejected(pen);
  await db.sql`UPDATE pack_runs SET evidence=set_byte(evidence,111,2),body_offsets[2]=0 WHERE stream=${stream}`;
  await rejected(pen);
  // A nonstandard lower bound can make the schema's endpoint check NULL.
  // Comparing a rebased array alone would see three increasing offsets.
  await db.sql`UPDATE pack_runs SET body_offsets='[0:2]={-1,0,1}'::int[] WHERE stream=${stream}`;
  await rejected(pen);
});
