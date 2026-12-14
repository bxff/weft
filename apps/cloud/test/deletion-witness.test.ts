import { feed, seedRevision } from "./revision-fixture";
import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deletionWitnessConfig } from "../src/deletion-witness";
import { enrollDeletionWitness, provisionLedger, readDeletionIntents, restoreWithLedger } from "../src/offline-restore-ledger";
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
function token(user = owner) {
  const now = Math.floor(Date.now() / 1000);
  const body = b64({ alg: "RS256", typ: "JWT", kid: "weft-witness-integration-fixture" }) + "." + b64({ sub: user, azp: origin, iss: issuer,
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
  const previous = new Map([...Object.keys(config), "WEFT_SYNC_WINDOW_RESTORE"].map(k => [k, process.env[k]] as const));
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
    const live = join(root, "relay.db");
    const remote = fixture(ledger);
    const start = (db = live) => startCloudWithDeletionWitness({ port: 0, db,
      testClerkJwtKey: jwtKey, testAccountDeletionRetryMs: retry ? 1_000 : 60_000 });
    let relay: CloudServer | undefined;
    const stop = () => { relay?.stop(); relay?.store.close(); relay = undefined; };
    try {
      await expect(start()).rejects.toThrow("requires existing relay storage");
      provisionLedger(ledger, deployment);
      cpSync(ledger, staleLedger);
      const seed = new CloudStore(live);
      seedRevision(seed, owner, 1);
      const retained = seedRevision(seed, peer, 2);
      const ownerDevice = seed.mintDeviceToken(owner, "synthetic owner");
      const peerDevice = seed.mintDeviceToken(peer, "synthetic peer");
      const untagged = seed.backup(join(root, "before-enrollment"));
      seed.close();
      await expect(start()).rejects.toThrow("enrolled deletion witness");
      expect(() => startCloud({ port: 0, db: live })).toThrow("must reconcile");
      const witness = deletionWitnessConfig(process.env)!;
      enrollDeletionWitness(live, process.env, { binding: witness.binding, rows: await witness.list() });
      relay = await start();
      const archive = relay.store.backup(join(root, "before-deletion"));
      const base = "http://127.0.0.1:" + relay.port;
      for (let i = 0; i < 100; i++) {
        if ((await (await fetch(base + "/api/health")).json()).accountDeletion) break;
        if (i === 99) throw new Error("Provider was not verified");
        await Bun.sleep(10);
      }
      const docs = (device: string) => fetch(base + feed, { headers: { "x-device-token": device } });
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
        expect(relay.store.isAccountFenced(owner)).toBe(true);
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
          if (readDeletionIntents(ledger, deployment, 0).length === 1) break;
          if (i === 199) throw new Error("The worker did not retry the uncertain receipt");
          await Bun.sleep(10);
        }
        expect(remote.rows).toHaveLength(1);
        expect((await docs(ownerDevice)).status).toBe(401);
        expect((await docs(peerDevice)).status).toBe(200);
        expect((await (await fetch(base + "/api/health")).json()).accountDeletion).toBe(true);
      }
      expect((await docs(peerDevice)).status).toBe(200);
      stop();
      const options = { archive, finalDir: join(root, "recovered"), ledger: staleLedger, deployment, minimumGeneration: 0 };
      expect(() => restoreWithLedger(options)).toThrow("deletion witness");
      const snapshot = { binding: witness.binding, rows: await witness.list() };
      if (loseReceipt && !retry) {
        const coldDb = join(root, "cold-image.db");
        const coldLedger = join(root, "cold-ledger.db");
        cpSync(join(archive, "weft.db"), coldDb);
        cpSync(join(archive, "files"), coldDb + "-files", { recursive: true });
        cpSync(staleLedger, coldLedger);
        process.env.WEFT_DELETION_LEDGER_PATH = coldLedger;
        process.env.WEFT_ACCOUNT_DELETION = "0";
        relay = await start(coldDb);
        const coldBase = "http://127.0.0.1:" + relay.port;
        expect((await fetch(coldBase + feed, { headers: { "x-device-token": ownerDevice } })).status).toBe(401);
        expect((await fetch(coldBase + feed, { headers: { "x-device-token": peerDevice } })).status).toBe(401);
        expect([...relay.store.encrypted.export(peer)]).toEqual([retained]);
        expect(readDeletionIntents(coldLedger, deployment, 1)).toEqual(snapshot.rows);
        stop();
      }
      expect(() => restoreWithLedger({ ...options, archive: untagged, witness: snapshot })).toThrow("Wrong archive identity");
      const restored = restoreWithLedger({ ...options, archive: untagged, witness: snapshot, adoptWitness: true });
      remote.controls.offline = true;
      process.env.WEFT_DELETION_LEDGER_PATH = staleLedger;
      await expect(start(restored)).rejects.toThrow("witness unavailable");
      remote.controls.offline = false;
      relay = await start(restored);
      const restoredBase = "http://127.0.0.1:" + relay.port;
      const restoredDocs = (device: string) => fetch(restoredBase + feed, { headers: { "x-device-token": device } });
      expect((await restoredDocs(ownerDevice)).status).toBe(401);
      expect((await restoredDocs(peerDevice)).status).toBe(401);
      expect((await restoredDocs(relay.store.mintDeviceToken(peer, "fresh"))).status).toBe(200);
      expect([...relay.store.encrypted.export(owner)]).toEqual([]);
      expect([...relay.store.encrypted.export(peer)]).toEqual([retained]);
      expect(readDeletionIntents(staleLedger, deployment, 1)).toEqual(snapshot.rows);
    } finally { stop(); remote.close(); rmSync(root, { recursive: true, force: true }); }
  });
}

test("fresh hosted restore needs a separate verified copy of archived Free history after deletion replay", async () => {
  const root = mkdtempSync(join(tmpdir(), "weft-cold-restore-"));
  const ledger = join(root, "ledger.db"), live = join(root, "live.db");
  const remote = fixture(ledger);
  try {
    provisionLedger(ledger, deployment);
    new CloudStore(live).close();
    const witness = deletionWitnessConfig(process.env)!;
    const initial = { binding: witness.binding, rows: await witness.list() };
    enrollDeletionWitness(live, process.env, initial);
    const store = new CloudStore(live);
    let archive: string, stale: string;
    const first = seedRevision(store, peer, 1);
    try {
      seedRevision(store, owner, 2);
      stale = store.backup(join(root, "old"));
      seedRevision(store, peer, 3, first.id);
      store.mount(restoreWithLedger({ archive: store.backup(join(root, "online")), finalDir: join(root, "mount"),
        ledger, deployment, minimumGeneration: 0, witness: initial }));
      const db = store["db"];
      db.run(`INSERT INTO sync_window(user_id,library,root,anchor,used,opened,state) VALUES (?,?,?,?,1,1,'online')`,
        [peer, Buffer.from(first.library, "hex"), "ab".repeat(16), first.id]);
      db.transaction(() => store.encrypted.freeze(store.recovery!, peer, first.library, "cd".repeat(16), "old-device")).immediate();
      archive = store.backup(join(root, "cold"));
    } finally { store.close(); }

    // The replacement host has the published capture and an empty mirror.
    // A deletion accepted after the capture must reach both restored copies.
    await witness.append(owner);
    const mirror = join(root, "replacement-ledger.db");
    provisionLedger(mirror, deployment);
    const options = { ledger: mirror, deployment, minimumGeneration: 1, archive };
    const finalDir = join(root, "primary");
    expect(() => restoreWithLedger({ ...options, finalDir, witness: initial })).toThrow("below the trusted generation");
    const current = { ...initial, rows: await witness.list() };
    const restore = (finalDir: string, capture = archive) =>
      restoreWithLedger({ ...options, archive: capture, finalDir, witness: current });
    const db = restore(finalDir);
    process.env.WEFT_ACCOUNT_DELETION = "0";
    process.env.WEFT_DELETION_LEDGER_PATH = mirror;
    process.env.WEFT_DELETION_MIN_GENERATION = "1";
    const boot = () => startCloudWithDeletionWitness({ port: 0, db, testClerkJwtKey: jwtKey });
    delete process.env.WEFT_SYNC_WINDOW_RESTORE;
    await expect(boot()).rejects.toThrow("Missing recovery snapshot");
    process.env.WEFT_SYNC_WINDOW_RESTORE = db;
    await expect(boot()).rejects.toThrow("Invalid recovery file");
    process.env.WEFT_SYNC_WINDOW_RESTORE = restore(join(root, "stale"), stale);
    await expect(boot()).rejects.toThrow("Recovery mismatch");
    process.env.WEFT_SYNC_WINDOW_RESTORE = restore(join(root, "independent"));
    const relay = await boot();
    try {
      expect((await fetch("http://127.0.0.1:" + relay.port + "/api/health")).ok).toBe(true);
      expect(relay.store.isAccountFenced(owner)).toBe(true);
      expect([...relay.store.recovery!.log.export(owner)]).toEqual([]);
      const log = relay.store.encrypted;
      expect(log.read(peer, first.library, first.id)).toBeNull();
      const retained = [...log.export(peer, relay.store.recovery)];
      expect(retained).toHaveLength(2);
      expect(retained[0]).toEqual(first);
      expect(retained[1]!.parent).toBe(first.id);
    } finally { relay.stop(); relay.store.close(); }
  } finally { remote.close(); rmSync(root, { recursive: true, force: true }); }
});
