import { testDatabase } from "./postgres";
import { copyFixture, feed, libraryId, recoverFixture, seed } from "./relay-fixture";
import { tag } from "./pack-fixture";
import { expect, spyOn, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountDeletionConfig } from "../src/account-deletion";
import { provisionLedger, recordDeletion, RESTORE_LEDGER_KEY } from "../src/offline-restore-ledger";
import { startCloud, type CloudServer } from "../src/server";
import { CloudStore } from "../src/store";

const issuer = "https://issuer.synthetic.invalid";
const origin = "https://browser.synthetic.invalid";
const instance = "ins_Synthetic";
const previousKey = "sk_test_synthetic_previous";
const replacementKey = "sk_test_synthetic_rotated";
const owner = "user_synthetic_fenced";
const peer = "user_synthetic_peer";
const deployment = "synthetic-rotation";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const key = publicKey.export({ type: "spki", format: "pem" }).toString();

function bearer(user: string, factorAge = 0) {
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const data = b64({ alg: "RS256", typ: "JWT", kid: "weft-deletion-rotation-fixture" }) + "." +
    b64({ sub: user, iss: issuer, azp: origin, sid: "sess_synthetic", fva: [factorAge, -1],
      iat: now, nbf: now - 10, exp: now + 60 });
  return "Bearer " + data + "." + sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url");
}

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 4_000;
  while (!await check() && Date.now() < deadline) await Bun.sleep(10);
  expect(await check()).toBe(true);
}

for (const outcome of ["same-instance", "wrong-instance", "wrong-issuer", "offline", "legacy-ledger", "configuration-rollback"] as const) {
  test(`rotated deletion key preserves restore safety (${outcome})`, async () => {
    const root = mkdtempSync(join(tmpdir(), "weft-deletion-key-rotation-"));
    const ledger = join(root, "ledger.sqlite");
    provisionLedger(ledger, deployment);
    mkdirSync(join(root, "source"));
    await using pg = await testDatabase();
    const source = await CloudStore.open(pg.url);
    const previous = { ...process.env };
    const env = {
      HOST: "127.0.0.1",
      WEFT_PASSWORD: undefined,
      CLERK_SECRET_KEY: replacementKey,
      WEFT_ACCOUNT_DELETION: "1",
      WEFT_ACCOUNT_PROVIDER_ISSUER: issuer,
      WEFT_ACCOUNT_AUTHORIZED_ORIGIN: origin,
      WEFT_DELETION_LEDGER_PATH: ledger,
      WEFT_DELETION_DEPLOYMENT: deployment,
      WEFT_DELETION_MIN_GENERATION: "1",
      WEFT_DELETION_PROVIDER_INSTANCE_ID: outcome === "configuration-rollback" ? undefined : instance,
    };
    const setEnv = (name: string, value: string | undefined) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };

    const old = accountDeletionConfig({
      ...env, CLERK_SECRET_KEY: previousKey,
      WEFT_DELETION_PROVIDER_INSTANCE_ID: outcome === "legacy-ledger" ? undefined : instance,
    })!;
    const rotated = accountDeletionConfig(env)!;
    const incompatible = outcome === "legacy-ledger" || outcome === "configuration-rollback";
    expect(old.providerTag === rotated.providerTag).toBe(!incompatible);

    let relay: CloudServer | undefined;
    let archive: Awaited<ReturnType<typeof copyFixture>> | undefined;
    let relayAddress = "";
    let proofCalls = 0;
    let providerDeletes = 0;
    let readProof = false;
    let domainProof = false;
    const nativeFetch = globalThis.fetch;
    const mock = spyOn(globalThis, "fetch").mockImplementation((async (input, options) => {
      const address = new URL(input instanceof Request ? input.url : String(input));
      if (address.origin === relayAddress) return nativeFetch(input, options);
      expect(address.origin).toBe("https://api.clerk.com");
      expect(options?.headers).toEqual({ authorization: "Bearer " + replacementKey });
      if (address.pathname === "/v1/instance") {
        proofCalls++;
        expect(options?.method ?? "GET").toBe("GET");
        if (outcome === "offline") throw new Error("synthetic Clerk outage");
        readProof = outcome !== "wrong-instance";
        return Response.json({ id: readProof ? instance : "ins_Unrelated" });
      }
      if (address.pathname === "/v1/domains") {
        proofCalls++;
        expect(options?.method ?? "GET").toBe("GET");
        domainProof = outcome !== "wrong-issuer";
        return Response.json({ data: [{ is_satellite: false,
          frontend_api_url: domainProof ? issuer : "https://elsewhere.synthetic.invalid" }] });
      }
      expect(readProof && domainProof).toBe(true);
      expect(options?.method).toBe("DELETE");
      expect(address.pathname).toBe("/v1/users/" + owner);
      providerDeletes++;
      return Response.json({ id: owner, deleted: true });
    }) as typeof fetch);

    try {
      await source.sql`INSERT INTO config VALUES (${RESTORE_LEDGER_KEY},${deployment})`;
      for (const user of [owner, peer]) {
        await seed(source, user);
      }
      archive = await copyFixture(pg.url,root);
      recordDeletion(ledger, deployment, owner, old.providerTag);
      const restored = await recoverFixture(archive,{...env,WEFT_DELETION_MIN_GENERATION:"1"});
      for (const [name, value] of Object.entries(env)) setEnv(name, value);
      relay = await startCloud({ port: 0, db: restored, testClerkJwtKey: key, testAccountDeletionRetryMs: 25 });
      relayAddress = "http://127.0.0.1:" + relay.port;

      const readFeed = (user: string) => fetch(relayAddress + feed + "/inventory", {
        headers: { authorization: bearer(user) },
      });
      const requestDeletion = (factorAge = 0, user = owner) => fetch(relayAddress + "/api/account", {
        method: "DELETE", headers: { origin, authorization: bearer(user, factorAge), "content-type": "application/json" },
        body: JSON.stringify({ confirm: "DELETE" }),
      });
      const healthy = async () => (await (await fetch(relayAddress + "/api/health")).json()).accountDeletion;
      expect((await readFeed(owner)).status).toBe(410);
      expect((await readFeed(peer)).status).toBe(200);

      if (outcome === "same-instance") {
        await until(async () => !!(await relay?.store.manualDeletion(owner, rotated.providerTag))?.completed);
        expect(providerDeletes).toBe(1);
        expect(await healthy()).toBe(true);
      } else {
        if (!incompatible) await until(() => proofCalls >= 2);
        expect(await healthy()).toBe(false);
        expect((await requestDeletion()).status).toBe(503);
        expect((await requestDeletion(0, peer)).status).toBe(503);
        expect((await readFeed(peer)).status).toBe(200);
        expect(providerDeletes).toBe(0);
        expect((await relay.store.manualDeletion(owner, old.providerTag))?.completed).toBe(false);
        if (incompatible) expect(proofCalls).toBe(0);
      }
      expect((await requestDeletion(99)).status).toBe(403);
    } finally {
      await relay?.stop();
      await archive?.close();
      mock.mockRestore();
      await source.close();
      for (const name of Object.keys(env)) setEnv(name, previous[name]);
      rmSync(root, { recursive: true, force: true });
    }
  });
}
