import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCloud, type CloudServer } from "../src/server";
import { CloudStore } from "../src/store";
import { restoreCapture } from "../src/offline-restore-ledger";
import { libraryId, revision } from "./revision-fixture";

const user = "user_synthetic_owner", issuer = "https://upgrade.clerk.invalid", origin = "https://synthetic.example";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwtKey = publicKey.export({ type: "spki", format: "pem" }).toString();
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
function jwt(claims: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const data = b64({ alg: "RS256", typ: "JWT", kid: "library-upgrade-fixture" }) + "." + b64({
    sub: user, azp: origin, sid: "sess_synthetic", iss: issuer, nbf: now - 60,
    iat: now, exp: now + 60, fva: [0, -1], ...claims,
  });
  return "Bearer " + data + "." + sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url");
}

async function fixture(run: (f: ReturnType<typeof setup>) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "weft-upgrade-")), dir = join(home, "transfer");
  mkdirSync(dir, { mode: 0o700 });
  const env = { WEFT_LIBRARY_UPGRADE_DIR: dir, WEFT_ACCOUNT_AUTHORIZED_ORIGIN: origin,
    CLERK_SECRET_KEY: "sk_test_fixture", WEFT_ACCOUNT_PROVIDER_ISSUER: issuer };
  const before = Object.keys(env).map(k => [k, process.env[k]] as const);
  Object.assign(process.env, env);
  let cloud: CloudServer | undefined;
  function setup() {
    const db = join(home, "relay"), file = join(dir, user + ".json");
    const initial = new CloudStore(db);
    const root = revision(1), child = { ...revision(2), library: "ab".repeat(16), branch: "ab".repeat(16) };
    for (const row of [child, root]) initial.encrypted.append(user, row, () => null);
    const key = { version: 2, relay: origin, library: libraryId, key: "ff".repeat(32), revision: root.id };
    const install = () => writeFileSync(file, JSON.stringify({ user, issuer, file: key }), { mode: 0o600 });
    install();
    const old = initial.backup(join(home, "backup"));
    initial.close();
    const boot = (path = db) => {
      cloud?.stop();
      cloud?.store.close();
      cloud = undefined;
      return cloud = startCloud({ testLocal: true, port: 0, db: path, testClerkJwtKey: jwtKey });
    };
    const call = (path: string, data: unknown = null, claims = {}, from = origin) =>
      cloud!.fetch(new Request(origin + "/api/" + path, { method: "POST",
        headers: { origin: from, authorization: jwt(claims), "content-type": "application/json" },
        body: JSON.stringify(data) }));
    function marker(row: typeof root, n: number) {
      const bytes = Buffer.alloc(65, n);
      bytes[0] = 2;
      return [row.library, row.library, row.id, new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
        bytes.toString("base64"), [row.id]];
    }
    const rows = [marker(child, 7), marker(root, 8)];
    const enrollment = (ticket: string) => ({ root: libraryId, anchor: rows[1]![3], before: null, ticket,
      envelope: JSON.stringify(["A".repeat(128), { password: "A".repeat(80), salt: "A".repeat(22) + "==" }]) });
    return { file, install, key, boot, call, rows, enrollment, old, home };
  }
  try { await run(setup()); }
  finally {
    cloud?.stop();
    cloud?.store.close();
    for (const [k, v] of before) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(home, { recursive: true, force: true });
  }
}

const upgrade = "account/upgrade", account = "account/library", rotate = "encrypted/rotate";

test("only a recent owner can fetch a transfer, other accounts keep their own enrollment", () =>
  fixture(async ({ boot, call, file, key }) => {
    chmodSync(file, 0o644);
    expect(() => boot()).toThrow();
    chmodSync(file, 0o600);
    boot();
    for (const claims of [{ iss: origin }, { act: {} }, { azp: issuer }, { fva: [5, -1] }, { sub: "user_other" }])
      expect((await call(upgrade, null, claims)).ok).toBe(false);
    expect((await call(upgrade, null, {}, issuer)).ok).toBe(false);
    expect((await (await call(account, null, { sub: "user_other" })).json()).existing).toBe(false);
    expect((await (await call(account)).json()).upgrade).toBe(true);
    const result = await call(upgrade);
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect((await result.json()).file).toEqual(key);
    expect((await call(account, {})).status).toBe(409);
    expect((await call("pair/encrypted")).status).toBe(409);
    expect((await call("keys/encrypted")).status).toBe(409);
    expect((await call("encrypted/commit")).status).toBe(409);
  }));

test("password and all rotation receipts commit together, retirement survives restoring an older capture", () =>
  fixture(async ({ boot, call, file, rows, enrollment, install, old, home }) => {
    const { store } = boot();
    const { ticket } = await (await call(upgrade)).json();
    const access = enrollment(ticket);
    expect((await call(rotate, { rows, access: enrollment("other") })).status).toBe(409);
    expect((await call(rotate, { rows: rows.slice(-1), access })).status).toBe(409);
    const recovery = JSON.stringify(["A".repeat(128), { recovery: "A".repeat(80) }]);
    expect((await call(rotate, { rows, access: { ...access, envelope: recovery } })).status).toBe(409);
    store.setUserQuota(user, 1);
    expect((await call(rotate, { rows, access })).status).toBe(507);
    expect(store.encrypted.access(user)).toEqual({ existing: true });
    expect(existsSync(file)).toBe(true);
    store.setUserQuota(user, null);
    expect((await call(rotate, { rows, access })).status).toBe(200);
    expect(existsSync(file)).toBe(false);
    expect((await call(upgrade)).ok).toBe(false);
    expect((await (await call(account)).json()).envelope).toBe(access.envelope);
    boot();
    expect((await (await call(account)).json()).envelope).toBe(access.envelope);
    const restored = restoreCapture({ archive: old, finalDir: join(home, "old") });
    expect(() => boot(restored)).toThrow();
    install();
    expect(() => boot(restored)).toThrow();
  }));

test("purge also retires a pending transfer", () => fixture(async ({ boot, call, file }) => {
  const { store } = boot();
  store.stageAccountPurge(user);
  expect(existsSync(file)).toBe(false);
  expect((await call(upgrade)).status).toBe(410);
}));

test("a failed SQLite commit retains a disabled transfer for offline recovery", () =>
  fixture(async ({ boot, call, file, rows, enrollment }) => {
    const { store } = boot();
    const db = store["db"];
    // The first constraint check occurs at COMMIT, after the durable receipt.
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TEMP TABLE parents(id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE deferred_probe(id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TEMP TRIGGER fail_commit AFTER INSERT ON library_access BEGIN
        INSERT INTO deferred_probe VALUES(1);
      END;`);
    const { ticket } = await (await call(upgrade)).json();
    await expect(Promise.resolve().then(() => call(rotate, { rows, access: enrollment(ticket) }))).rejects.toThrow();
    expect(store.encrypted.access(user)).toEqual({ existing: true });
    expect(existsSync(file)).toBe(true);
    expect(() => store.upgrades!.transfer(user)).toThrow();
    expect(() => boot()).toThrow();
  }));

test("a consumed claim requires a rotated root or a deletion fence for that owner", () =>
  fixture(async ({ boot, call, rows, enrollment, home }) => {
    boot();
    const { ticket } = await (await call(upgrade)).json();
    expect((await call(rotate, { rows, access: enrollment(ticket) })).status).toBe(200);
    const blank = join(home, "before-import");
    const store = new CloudStore(blank);
    store.stageAccountPurge("user_another");
    store.close();
    expect(() => boot(blank)).toThrow("private hosted library");
    const deleted = new CloudStore(blank);
    deleted.stageAccountPurge(user);
    deleted.close();
    boot(blank);
    expect((await call(account)).status).toBe(410);
  }));
