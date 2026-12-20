import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyReplayedContents } from "../src/backup-proof";
import { access, enroll } from "../src/library-access";
import { CloudStore } from "../src/store";
import { transfers } from "../src/transfers";
import { Usage } from "../src/usage";
import { envelope, fixture, hash, primaryOwner, secondOwner } from "./encrypted-fixture";
import { identity, save, tag } from "./pack-fixture";
import { testDatabase } from "./postgres";
import { copyFixture, directory, entryBytes, libraryId, recoverFixture, seed } from "./relay-fixture";

const issuer = "https://issuer.invalid", origin = "https://relay.invalid";
const hosted = {WEFT_ACCOUNT_PROVIDER_ISSUER:issuer, WEFT_ACCOUNT_AUTHORIZED_ORIGIN:origin, CLERK_SECRET_KEY:"synthetic"};
const receipt = (user:string) => directory+"."+hash(JSON.stringify([issuer,directory,user]))+".used";

async function pending(data:Awaited<ReturnType<typeof fixture>>) {
  const base = join(data.dir,"transfers");
  mkdirSync(base,{mode:0o700});
  await data.sql`DELETE FROM credentials`;
  await data.sql`DELETE FROM library_access`;
  // Separate accounts may have the same opaque root.
  for (const [user,revision] of [[primaryOwner,data.root],[secondOwner,data.secondRoot]] as const) {
    const file={version:2,relay:origin,library:directory,revision,key:hash(user)};
    const contents=JSON.stringify({issuer,user,file});
    writeFileSync(join(base,user+".json"),contents,{mode:0o600});
    await data.sql`UPDATE accounts SET transfer_digest=${hash(contents)} WHERE user_id=${user}`;
  }
  return {...hosted,WEFT_PENDING_TRANSFER_DIR:base};
}

test("independent spent receipts survive two transfers, recovery, retirement and legitimate deletion", async () => {
  await using db = await testDatabase();
  using data = await fixture(db);
  const env = await pending(data), base = env.WEFT_PENDING_TRANSFER_DIR;
  const retired = {...env,WEFT_LEGACY_IMPORT:"0"};
  await expect(transfers(db.sql,retired)).rejects.toThrow("private directory");
  const claims = (await transfers(db.sql,env))!;
  const store = await CloudStore.open(db.url,false);
  try {
    const usage = await Usage.open(store,undefined,{capacity:0,quota507:0},false);
    async function prepare(user:string) {
      const {ticket} = claims.issue(user);
      const first = await seed(store,user,directory);
      const marker = save(identity(),directory,1,1);
      const expected = [{stream:directory,tag:tag(directory,[first])}];
      const ctx = usage.context({userId:user,via:"selfhost"},true);
      const activate = async (proof=ticket) => {
        const input = {root:directory,anchor:marker.commitment,envelope,before:null,rotate:true,
          generation:0,save:marker,ticket:proof,expected};
        let burn:()=>void;
        await ctx.transaction(true,async (tx,admit,generation) => {
          burn = await claims.claim(tx,user,input);
          await enroll(store,tx,ctx,admit,generation,input,true);
        },undefined,()=>burn());
        claims.purge(user);
      };
      return {ticket,expected,activate};
    }
    const first = await prepare(primaryOwner), second = await prepare(secondOwner);
    await expect(first.activate()).rejects.toMatchObject({status:409});
    const book = await seed(store,primaryOwner,libraryId);
    first.expected.push({stream:libraryId,tag:tag(libraryId,[book])});
    await expect(first.activate(second.ticket)).rejects.toMatchObject({status:409});
    await using before = await copyFixture(db.url,data.dir);
    await Promise.all([first.activate(),second.activate()]);
    expect(readdirSync(base).sort()).toEqual([receipt(primaryOwner),receipt(secondOwner)].sort());
    // An authenticated older copy still cannot revive an already spent transfer.
    await recoverFixture(before,{});
    await expect(transfers(before.sql,env)).rejects.toThrow("private directory");
    await using restored = await copyFixture(db.url,data.dir);
    await recoverFixture(restored,{});
    await verifyReplayedContents(restored.sql);
    expect((await transfers(restored.sql,retired))?.size).toBe(0);
    await expect(transfers(restored.sql,hosted)).rejects.toThrow("private directory");
    const spent = join(base,receipt(primaryOwner));
    const missing = join(data.dir,"missing.used");
    renameSync(spent,missing);
    await expect(transfers(restored.sql,retired)).rejects.toThrow("private directory");
    renameSync(missing,spent);
    await restored.sql`UPDATE library_access SET root=${libraryId} WHERE user_id=${primaryOwner}`;
    await expect(transfers(restored.sql,env)).rejects.toThrow("Missing rotated root");
    await restored.sql`DELETE FROM accounts WHERE user_id=${primaryOwner}`;
    await expect(transfers(restored.sql,env)).rejects.toThrow("Missing rotated root");
    await store.stageAccountPurge(primaryOwner);
    expect((await transfers(store.sql,retired))?.size).toBe(0);
    expect(readFileSync(spent,"utf8")).toBe("");
  } finally { await store.close(); }
});

test("a crash after burning a receipt cannot reissue a rolled-back transfer",async () => {
  await using db = await testDatabase();
  using data = await fixture(db);
  await data.packet(primaryOwner, libraryId, 2, data.anchor, 4096);
  const env = await pending(data);
  const claims = (await transfers(db.sql,env))!;
  const store = await CloudStore.open(db.url,false);
  try {
    await seed(store,secondOwner,directory);
    const {ticket} = claims.issue(secondOwner);
    await expect(db.sql.begin(async tx=>{
      const burn = await claims.claim(tx,secondOwner,{ticket,root:directory,rotate:true,before:null,expected:[{stream:directory}]});
      burn();
      throw Error("simulated rollback");
    })).rejects.toThrow("simulated rollback");
    const files = readdirSync(env.WEFT_PENDING_TRANSFER_DIR);
    expect(files).toContain(secondOwner+".json");
    expect(files).toContain(receipt(secondOwner));
    await expect(transfers(db.sql,env)).rejects.toThrow("private directory");
    expect(()=>claims.issue(secondOwner)).toThrow();
  } finally { await store.close(); }
});

test("neither Free limit spends a transfer receipt before the entire claim fits", async () => {
  await using db = await testDatabase();
  using data = await fixture(db);
  await data.packet(primaryOwner, libraryId, 2, data.anchor, 4096);
  const env = await pending(data);
  const claims = (await transfers(db.sql, env))!;
  const store = await CloudStore.open(db.url, false);
  const user = primaryOwner;
  const previous = process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS;
  process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS = user;
  try {
    const usage = await Usage.open(store, undefined, { capacity: 0, quota507: 0 }, true);
    const ctx = usage.context({ userId: user, via: "selfhost" }, true);
    const { ticket } = claims.issue(user);
    const root = await seed(store, user, directory);
    const book = await seed(store, user, libraryId);
    const marker = save(identity(), directory, 1, 1, [], Buffer.alloc(1000));
    const active = entryBytes(root) + entryBytes(book);
    const total = active + entryBytes(marker);
    const legacy = await store.usageTotal(user);
    expect(legacy).toBeGreaterThan(total);
    const input = { root: directory, anchor: marker.commitment, envelope, before: null, rotate: true,
      generation: 0, save: marker, ticket, expected: [
        { stream: directory, tag: tag(directory, [root]) }, { stream: libraryId, tag: tag(libraryId, [book]) },
      ] };
    const claim = () => {
      let burn: () => void;
      return ctx.transaction(true, async (tx, admit, generation) => {
        burn = await claims.claim(tx, user, input);
        return enroll(store, tx, ctx, admit, generation, input, true);
      }, undefined, () => burn());
    };
    for (const [limit, reason] of [[active + 1, "retained"], [total - 1, "quota"]] as const) {
      await store.setUserQuota(user, limit);
      const failure = await claim().catch(error => error);
      expect(failure.status).toBe(507);
      expect(await failure.json()).toMatchObject({ reason });
      expect(await access(db.sql, user)).toMatchObject({ generation: 0, import: true, transferring: true });
      expect(readdirSync(env.WEFT_PENDING_TRANSFER_DIR)).toContain(user + ".json");
      expect(readdirSync(env.WEFT_PENDING_TRANSFER_DIR)).not.toContain(receipt(user));
      expect(claims.issue(user).ticket).toBe(ticket);
    }
    await store.setUserQuota(user, total);
    expect((await claim()).generation).toBe(1);
    claims.purge(user);
    expect(readdirSync(env.WEFT_PENDING_TRANSFER_DIR)).toContain(receipt(user));
    expect(await usage.report(user)).toEqual({ bytes: legacy, limit: total,
      combined: { active: total, bytes: total, limit: 2 * total } });
  } finally {
    if (previous === undefined) delete process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS;
    else process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS = previous;
    await store.close();
  }
}, 90_000);
