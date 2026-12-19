import { copyFixture, feed, libraryId, seed, verifiedFixture } from "./relay-fixture";
import { testDatabase } from "./postgres";
import { markBoundary, finishRecovery } from "../src/recovery";
import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deletionWitnessConfig } from "../src/deletion-witness";
import { enrollDeletionLedger, provisionLedger, readDeletionIntents } from "../src/offline-restore-ledger";
import { startCloud, startCloudWithDeletionWitness, type CloudServer } from "../src/server";
import { CloudStore } from "../src/store";

const origin = "https://weft.example.invalid";
const issuer = "https://clerk.example.invalid";
const endpoint = "https://witness.example.invalid";
const deployment = "witness-fixture";
const owner = "user_fixtureOwner";
const peer = "user_fixturePeer";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwtKey = publicKey.export({ type: "spki", format: "pem" }).toString();
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
// The verifier caches by key ID across in-process fixture reruns.
const fixtureKid = "weft-witness-" + crypto.randomUUID();
function token(user = owner) {
  const now = Math.floor(Date.now() / 1000);
  const body = b64({ alg: "RS256", typ: "JWT", kid: fixtureKid }) + "." + b64({ sub: user, azp: origin, iss: issuer,
    sid: "sess_test_fixture", fva: [0, -1], iat: now, nbf: now - 5, exp: now + 60 });
  return body + "." + sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url");
}

type Stored = { seq: number; subject: string; user_id: string; provider_tag: string };
function fixture(path: string) {
  const config = {
    HOST: "127.0.0.1", CLERK_SECRET_KEY: "sk_test_witness_fixture", WEFT_ACCOUNT_DELETION: "1",
    WEFT_ACCOUNT_AUTHORIZED_ORIGIN: origin, WEFT_ACCOUNT_PROVIDER_ISSUER: issuer,
    WEFT_DELETION_LEDGER_PATH: path, WEFT_DELETION_DEPLOYMENT: deployment, WEFT_DELETION_MIN_GENERATION: "0",
    WEFT_DELETION_PROVIDER_INSTANCE_ID: "ins_fixture", WEFT_DELETION_WITNESS_REQUIRED: "1",
    WEFT_DELETION_WITNESS_URL: endpoint, WEFT_DELETION_WITNESS_TOKEN: "fixture_bearer_token_with_more_than_forty_three_bytes",
    WEFT_DELETION_WITNESS_KEY: Buffer.alloc(32, 91).toString("base64url"),
  };
  const previous = new Map([...Object.keys(config), "WEFT_BACKUP_DIR", "WEFT_FREE_SYNC_WINDOW_ACCOUNTS"].map(k => [k, process.env[k]] as const));
  Object.assign(process.env, config);
  const rows: Stored[] = [];
  const queries: URLSearchParams[] = [];
  const controls = { offline: false, loseReceipt: false, tamper: false, refuse: false,
    hold: undefined as { observed: () => void; released: Promise<void> } | undefined };
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === endpoint && url.pathname === "/v1/intents") {
      expect(request.headers.get("authorization")).toBe("Bearer " + config.WEFT_DELETION_WITNESS_TOKEN);
      expect(request.headers.get("x-weft-deployment")).toBe(deployment);
      if (controls.offline) return new Response(null, { status: 503 });
      if (request.method === "POST") {
        if (controls.refuse) return Response.json({ error: "unauthorized" }, { status: 401 });
        const payload = await request.json() as Omit<Stored, "seq">;
        expect(JSON.stringify(payload)).not.toContain("user_fixture");
        let row = rows.find(item => item.subject === payload.subject);
        if (!row) {
          row = { ...payload, seq: rows.length + 1 };
          rows.push(row);
        }
        if (controls.hold) {
          controls.hold.observed();
          await controls.hold.released;
        }
        return controls.loseReceipt ? new Response(null, { status: 503 }) : Response.json({ deployment, ...row });
      }
      const after = Number(url.searchParams.get("after"));
      const max = Number(url.searchParams.get("through") ?? rows.length);
      queries.push(url.searchParams);
      const items = rows.slice(after, Math.min(after + 100, max));
      if (controls.tamper && items[0]) items[0] = { ...items[0], subject: "0".repeat(64) };
      return Response.json({ deployment, high_water: max, items, next: after + items.length < max ? after + items.length : null });
    }
    if (url.href === "https://api.clerk.com/v1/instance") return Response.json({ id: "ins_fixture" });
    if (url.href === "https://api.clerk.com/v1/domains") return Response.json({ data: [{ is_satellite: false, frontend_api_url: issuer }] });
    if (url.hostname === "127.0.0.1") return nativeFetch(request);
    throw new Error("Unexpected external request in synthetic test");
  }, { preconnect: nativeFetch.preconnect });
  return {
    config, rows, controls, queries,
    close() {
      globalThis.fetch = nativeFetch;
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

test("encrypted witness receipts are idempotent, paginated, and authenticated", async () => {
  const remote = fixture("unused-test-path");
  try {
    const witness = deletionWitnessConfig(process.env)!;
    const first = await witness.append(owner);
    expect(first).toMatchObject({ seq: 1, user_id: owner });
    const ciphertext = remote.rows[0]!.user_id;
    expect(await witness.append(owner)).toEqual(first);
    expect(remote.rows[0]!.user_id).toBe(ciphertext);
    for (let i = 0; i < 100; i++) await witness.append("user_fixture" + i);
    const rows = await witness.list();
    expect(rows.length).toBe(101);
    expect(remote.queries.map(q => q.toString())).toEqual(["after=0", "after=100&through=101"]);
    remote.controls.tamper = true;
    await expect(witness.list()).rejects.toThrow();
    remote.controls.tamper = false;
    const wrongKey = deletionWitnessConfig({ ...process.env, WEFT_DELETION_WITNESS_KEY: Buffer.alloc(32, 7).toString("base64url") })!;
    await expect(wrongKey.list()).rejects.toThrow();
  } finally { remote.close(); }
});

for (const scenario of ["acknowledged", "lost receipt", "retry after a lost receipt"] as const) {
  test(`hosted recovery never resurrects witnessed deletion (${scenario})`, async () => {
    const loseReceipt = scenario !== "acknowledged";
    const retry = scenario === "retry after a lost receipt";
    const root = mkdtempSync(join(tmpdir(), "weft-witness-test-"));
    const ledger = join(root, "external-ledger.db");
    const staleLedger = join(root, "stale-ledger.db");
    await using db = await testDatabase();
    const live=db.url;
    const remote = fixture(ledger);
    const start = (db = live) => startCloudWithDeletionWitness({ port: 0, db,
      testClerkJwtKey: jwtKey, testAccountDeletionRetryMs: retry ? 1_000 : 60_000 });
    let relay: CloudServer | undefined;
    const stop = async () => { await relay?.stop(); relay = undefined; };
    let archive: Awaited<ReturnType<typeof copyFixture>> | undefined;
    try {
      await expect(start()).rejects.toThrow("Relay schema changed");
      provisionLedger(ledger, deployment);
      cpSync(ledger, staleLedger);
      const primary = await CloudStore.open(live);
      await seed(primary,owner);
      const retained = await seed(primary,peer);
      const ownerDevice = await primary.mintDeviceToken(owner, "synthetic owner");
      const peerDevice = await primary.mintDeviceToken(peer, "synthetic peer");
      await using untagged = await copyFixture(live,root);
      await primary.close();
      await expect(start()).rejects.toThrow("enrolled deletion witness");
      await expect(startCloud({ port: 0, db: live })).rejects.toThrow("must reconcile");
      const witness = deletionWitnessConfig(process.env)!;
      await enrollDeletionLedger(db.sql, process.env, { binding: witness.binding, rows: await witness.list() });
      relay = await start();
      archive = await copyFixture(live,root);
      const base = "http://127.0.0.1:" + relay.port;
      for (let i = 0; i < 100; i++) {
        if ((await (await fetch(base + "/api/health")).json()).accountDeletion) break;
        if (i === 99) throw new Error("Provider was not verified");
        await Bun.sleep(10);
      }
      const docs = (device: string) => fetch(base + feed + "/inventory", { headers: { "x-device-token": device } });
      const deletion = (user = owner) => fetch(base + "/api/account", { method: "DELETE", headers: { origin,
        authorization: "Bearer " + token(user), "content-type": "application/json" }, body: JSON.stringify({ confirm: "DELETE" }) });
      remote.controls.refuse = true;
      expect((await deletion()).status).toBe(503);
      expect((await docs(ownerDevice)).status).toBe(200);
      expect((await docs(peerDevice)).status).toBe(200);
      expect(remote.rows).toHaveLength(0);
      remote.controls.refuse = false;
      const seen = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      remote.controls.hold = { observed: seen.resolve, released: released.promise };
      remote.controls.loseReceipt = loseReceipt;
      const request = deletion();
      try {
        await seen.promise;
        expect(readDeletionIntents(ledger, deployment, 0)).toHaveLength(0);
        expect(await relay.store.isAccountFenced(owner)).toBe(true);
        expect((await docs(ownerDevice)).status).toBe(410);
        expect((await docs(peerDevice)).status).toBe(200);
      } finally { released.resolve(); }
      const result = await request;
      expect(result.status).toBe(loseReceipt ? 503 : 202);
      if (loseReceipt) {
        expect((await docs(ownerDevice)).status).toBe(410);
        expect((await docs(peerDevice)).status).toBe(200);
        expect((await deletion(peer)).status).toBe(503);
        expect(remote.rows).toHaveLength(1);
      }
      if (retry) {
        remote.controls.loseReceipt = false;
        for (let i = 0; i < 200; i++) {
          if (readDeletionIntents(ledger, deployment, 0).length === 1 && !await relay.store.lookup("device",ownerDevice)) break;
          if (i === 199) throw new Error("The worker did not retry the uncertain receipt");
          await Bun.sleep(10);
        }
        expect(remote.rows).toHaveLength(1);
        expect((await docs(ownerDevice)).status).toBe(401);
        expect((await docs(peerDevice)).status).toBe(200);
        expect((await (await fetch(base + "/api/health")).json()).accountDeletion).toBe(true);
      }
      expect((await docs(peerDevice)).status).toBe(200);
      await stop();
      const boundary = await markBoundary(archive.sql);
      await expect(finishRecovery(archive.sql,boundary,process.env)).rejects.toThrow("deletion witness");
      const snapshot = { binding: witness.binding, rows: await witness.list() };
      process.env.WEFT_DELETION_LEDGER_PATH = staleLedger;
      process.env.WEFT_ACCOUNT_DELETION = "0";
      const previous = await markBoundary(untagged.sql);
      await expect(finishRecovery(untagged.sql,previous,process.env,snapshot)).rejects.toThrow("deletion witness");
      await finishRecovery(archive.sql,boundary,process.env,snapshot);
      const restored=archive.url;
      remote.controls.offline = true;
      process.env.WEFT_DELETION_LEDGER_PATH = staleLedger;
      await expect(start(restored)).rejects.toThrow("witness unavailable");
      remote.controls.offline = false;
      relay = await start(restored);
      const restoredBase = "http://127.0.0.1:" + relay.port;
      const restoredDocs = (device: string) => fetch(restoredBase + feed + "/inventory", { headers: { "x-device-token": device } });
      expect((await restoredDocs(ownerDevice)).status).toBe(401);
      expect((await restoredDocs(peerDevice)).status).toBe(401);
      expect((await restoredDocs(await relay.store.mintDeviceToken(peer, "fresh"))).status).toBe(200);
      expect(await relay.store.usageTotal(owner)).toBe(0);
      expect((await relay.store.sql`SELECT writer FROM pack_runs WHERE user_id=${peer}`)[0].writer).toBe(retained.writer);
      expect(readDeletionIntents(staleLedger, deployment, 1)).toEqual(snapshot.rows);
    } finally { await stop(); await archive?.close(); remote.close(); rmSync(root, { recursive: true, force: true }); }
  });
}

test("fresh hosted restore needs a new independent verified copy after deletion replay", async () => {
  await using db = await testDatabase();
  const root=mkdtempSync(join(tmpdir(),"weft-witness-recovery-"));
  const ledger=join(root,"mirror.db");
  provisionLedger(ledger,deployment);
  const remote=fixture(ledger);
  const originStore=await CloudStore.open(db.url);
  try {
    const witness=deletionWitnessConfig(process.env)!;
    const before={binding:witness.binding, rows:await witness.list()};
    await enrollDeletionLedger(db.sql,process.env,before);
    const row=await seed(originStore,peer);
    await seed(originStore,owner);
    const dir=join(root,"backups");
    mkdirSync(dir);
    await verifiedFixture(originStore,db.url,dir);
    await using restored=await copyFixture(db.url,root);
    await witness.append(owner);
    const current={binding:witness.binding, rows:await witness.list()};
    process.env.WEFT_DELETION_MIN_GENERATION="1";
    process.env.WEFT_ACCOUNT_DELETION="0";
    process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS=peer;
    process.env.WEFT_BACKUP_DIR=dir;
    const boundary=await markBoundary(restored.sql);
    await expect(finishRecovery(restored.sql,boundary,process.env,before)).rejects.toThrow("below the trusted generation");
    await finishRecovery(restored.sql,boundary,process.env,current);
    const boot=() => startCloudWithDeletionWitness({port:0,db:restored.url,testClerkJwtKey:jwtKey});
    await expect(boot()).rejects.toThrow("Verify an independent PostgreSQL backup");
    const store=await CloudStore.open(restored.url,false);
    try { await verifiedFixture(store,restored.url,dir); } finally { await store.close(); }
    const relay=await boot();
    try {
      expect((await fetch("http://127.0.0.1:"+relay.port+"/api/health")).ok).toBe(true);
      expect(await relay.store.isAccountFenced(owner)).toBe(true);
      expect((await db.sql`SELECT 1 FROM accounts WHERE user_id=${owner}`).length).toBe(1);
      expect((await restored.sql`SELECT user_id,writer FROM pack_runs WHERE stream=${libraryId}`)[0])
        .toEqual({user_id:peer,writer:row.writer});
      expect((await restored.sql`SELECT user_id FROM recovery_receipts`).map((r:{user_id:string})=>r.user_id)).toEqual([peer]);
    } finally { await relay.stop(); }
  } finally { await originStore.close(); remote.close(); rmSync(root,{recursive:true,force:true}); }
});
