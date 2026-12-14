import { feed, seedRevision } from "./revision-fixture";
import { expect, spyOn, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCloud, type CloudServer } from "../src/server";
import { CloudStore } from "../src/store";
import { provisionLedger, readDeletionIntents, restoreWithLedger, RESTORE_LEDGER_KEY } from "../src/offline-restore-ledger";

const secret = "sk_test_weft_loopback_only";
const issuer = "https://weft-synthetic.clerk.invalid";
const origin = "https://weft-synthetic.invalid";
const providerTag = new Bun.CryptoHasher("sha256")
  .update(JSON.stringify(["weft-clerk-instance-v1", issuer, secret])).digest("hex");
const owner = "user_weft_synthetic_target";
const peer = "user_weft_synthetic_peer";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwtKey = publicKey.export({ type: "spki", format: "pem" }).toString();
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function session(factorAge = 0, delegated = false) {
  const now = Math.floor(Date.now() / 1000);
  const body = b64({ alg: "RS256", typ: "JWT", kid: "weft-local-deletion-worker-rsa" }) + "." + b64({
    sub: owner, azp: origin, iss: issuer, sid: "sess_loopback", iat: now, nbf: now - 5, exp: now + 60,
    fva: [factorAge, -1],
    ...(delegated && { act: { sub: "user_synthetic_actor", sid: "sess_loopback", iss: "https://dashboard.clerk.com" } }),
  });
  return body + "." + sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url");
}

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(10);
  expect(predicate()).toBe(true);
}

function closeRelay(relay: CloudServer | undefined) {
  if (!relay) return;
  relay.stop();
  relay.store.close();
}

for (const scenario of ["lost-result", "rejection", "ambiguous-404", "unrelated-success", "failed-local-fence"] as const) {
  test(`ledger-backed hosted deletion survives ${scenario}`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "weft-provider-worker-"));
    const primary = join(scratch, "primary.db");
    const store = new CloudStore(primary);
    let preparedOpen = true;
    const ledger = join(scratch, "external.db");
    const deployment = "synthetic-tenant";
    const fixtureSecret = secret;
    const nativeFetch = globalThis.fetch;
    const env = {
      HOST: "127.0.0.1",
      CLERK_SECRET_KEY: fixtureSecret,
      WEFT_ACCOUNT_PROVIDER_ISSUER: issuer,
      WEFT_ACCOUNT_AUTHORIZED_ORIGIN: origin,
      WEFT_ACCOUNT_DELETION: "1",
      WEFT_DELETION_LEDGER_PATH: ledger,
      WEFT_DELETION_DEPLOYMENT: deployment,
      WEFT_DELETION_MIN_GENERATION: "0",
    };
    const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
    const present = new Set([owner, peer]);
    const outcomes: Array<{ method: string | undefined; path: string | undefined; status: number | "connection-closed" }> = [];
    let allow = false;
    // Clerk Backend API-shaped responses through a real local HTTP connection.
    const localProvider = createServer((request, response) => {
      const finish = (status: number, data: unknown) => {
        outcomes.push({ method: request.method, path: request.url, status });
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(data));
      };
      if (request.method !== "DELETE" || request.url !== "/v1/users/" + owner ||
          request.headers.authorization !== "Bearer " + fixtureSecret) {
        finish(401, { errors: [{ code: "authentication_invalid", message: "Synthetic credentials rejected" }] });
        return;
      }
      if (scenario === "ambiguous-404" && !allow) {
        finish(404, { errors: [{ code: "route_not_found", message: "Synthetic route failure" }] });
        return;
      }
      if (scenario === "rejection" && !allow) {
        finish(403, { errors: [{ code: "authorization_invalid", message: "Synthetic provider rejected the request" }] });
        return;
      }
      if (scenario === "unrelated-success" && !allow) {
        finish(200, { object: "user", id: peer, deleted: true });
        return;
      }
      if (!present.delete(owner)) {
        finish(404, { errors: [{ code: "resource_not_found", message: "User not found" }] });
        return;
      }
      if (scenario === "lost-result" && outcomes.length === 0) {
        outcomes.push({ method: request.method, path: request.url, status: "connection-closed" });
        request.socket.destroy();
        return;
      }
      finish(200, { object: "user", id: owner, deleted: true });
    });
    let relay: CloudServer | undefined;
    try {
      await new Promise<void>(resolve => localProvider.listen(0, "127.0.0.1", resolve));
      const providerOrigin = "http://127.0.0.1:" + (localProvider.address() as AddressInfo).port;
      // Default-deny egress. Only the official backend path for this synthetic
      // owner is delivered, and only to the disposable local server.
      let allowedRelayOrigin: string | undefined;
      globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.origin === "https://api.clerk.com" && url.pathname === "/v1/users/" + owner && !url.search) {
          return nativeFetch(new Request(providerOrigin + url.pathname, request));
        }
        if (url.origin === allowedRelayOrigin) return nativeFetch(request);
        throw new Error("External request blocked by synthetic provider test");
      }, { preconnect: nativeFetch.preconnect });
      Object.assign(process.env, env);

      provisionLedger(ledger, deployment);
      store["db"].run("INSERT INTO config (key,value) VALUES (?,?)", [RESTORE_LEDGER_KEY, deployment]);
      seedRevision(store, owner, 1);
      const { id, parent, branch } = seedRevision(store, peer, 2);
      const listing = [{ id, parent, branch }];
      const ownerToken = store.mintDeviceToken(owner, "synthetic owner");
      const peerToken = store.mintDeviceToken(peer, "synthetic peer");
      const archive = store.backup(join(scratch, "archives"));
      store.close();
      preparedOpen = false;
      const start = (db: string, retryMs: number) => {
        const started = startCloud({ port: 0, db, testClerkJwtKey: jwtKey, testAccountDeletionRetryMs: retryMs });
        allowedRelayOrigin = "http://127.0.0.1:" + started.port;
        return started;
      };
      const docs = (token: string) => fetch(allowedRelayOrigin + feed, { headers: { "x-device-token": token } });
      const requestDeletion = (bearer: string, confirmation: string, requestOrigin = origin) =>
        fetch(allowedRelayOrigin + "/api/account", {
          method: "DELETE", headers: { authorization: "Bearer " + bearer, origin: requestOrigin, "content-type": "application/json" },
          body: JSON.stringify({ confirm: confirmation }),
        });

      process.env.WEFT_ACCOUNT_DELETION = "0";
      relay = start(primary, 60_000);
      expect((await requestDeletion(session(), "DELETE")).status).toBe(404);
      expect(readDeletionIntents(ledger, deployment, 0)).toEqual([]);
      closeRelay(relay);
      process.env.WEFT_ACCOUNT_DELETION = "1";
      relay = start(primary, 60_000);
      expect((await requestDeletion(session(), "DELETE", "https://wrong-origin.invalid")).status).toBe(404);
      expect((await requestDeletion(session(), "cancel")).status).toBe(400);
      expect((await requestDeletion(session(15), "DELETE")).status).toBe(403);
      expect(readDeletionIntents(ledger, deployment, 0)).toEqual([]);

      if (scenario === "failed-local-fence") {
        expect((await requestDeletion(session(0, true), "DELETE")).status).toBe(403);
        expect(readDeletionIntents(ledger, deployment, 0)).toEqual([]);
        spyOn(relay.store, "stageAccountPurge").mockImplementation(() => { throw new Error("injected local fence failure"); });
        const response = await requestDeletion(session(), "DELETE").catch(() => null);
        if (response) expect(response.status).toBe(503);
        expect(readDeletionIntents(ledger, deployment, 1)).toEqual([{ seq: 1, user_id: owner, provider_tag: providerTag }]);
        await expect(docs(peerToken)).rejects.toThrow();
        expect(() => relay!.store.encrypted.since(owner, "21".repeat(16), [])).toThrow();
        relay = undefined; // the failed primary already closed its listener and DB
        expect(outcomes).toEqual([]);
        process.env.WEFT_DELETION_MIN_GENERATION = "1";
        relay = start(primary, 20);
        expect((await docs(ownerToken)).status).toBe(401);
        expect(await (await docs(peerToken)).json()).toEqual(listing);
        await waitFor(() => relay!.store.manualDeletion(owner, providerTag)?.completed === true);
        expect(outcomes.map(({ status }) => status)).toEqual([200]);
        return;
      }

      expect((await requestDeletion(session(), "DELETE")).status).toBe(202);
      expect(readDeletionIntents(ledger, deployment, 1)).toEqual([{ seq: 1, user_id: owner, provider_tag: providerTag }]);
      expect((await docs(ownerToken)).status).toBe(401);
      expect(relay.store.manualDeletion(owner, providerTag)).toEqual({ completed: false });
      expect(outcomes).toEqual([]);
      closeRelay(relay);
      relay = undefined;
      const restored = restoreWithLedger({
        archive, ledger, deployment, finalDir: join(scratch, "restored"), minimumGeneration: 1,
      });
      process.env.WEFT_DELETION_MIN_GENERATION = "1";
      if (scenario === "rejection") {
        // A rotated credential cannot claim the old provider's pending job.
        process.env.CLERK_SECRET_KEY = "sk_test_weft_wrong_instance";
        relay = start(restored, 20);
        await Bun.sleep(80);
        expect(outcomes).toEqual([]);
        closeRelay(relay);
        relay = undefined;
        process.env.CLERK_SECRET_KEY = fixtureSecret;
      }
      relay = start(restored, 650);
      expect((await docs(ownerToken)).status).toBe(401);
      expect((await docs(peerToken)).status).toBe(401);
      const paired = relay.store.mintDeviceToken(peer, "reconnected peer");
      expect(await (await docs(paired)).json()).toEqual(listing);

      // Require a second attempt after an unrelated 404. Completing the job
      // on that response must fail even if the test stops the worker quickly.
      const failedAttempts = scenario === "ambiguous-404" ? 2 : 1;
      const firstStatus = ({
        "lost-result": "connection-closed", "ambiguous-404": 404, rejection: 403, "unrelated-success": 200,
      } as const)[scenario];
      await waitFor(() => outcomes.length === failedAttempts);
      expect(outcomes).toEqual(Array.from({ length: failedAttempts }, () => ({
        method: "DELETE", path: "/v1/users/" + owner, status: firstStatus,
      })));
      expect(present.has(owner)).toBe(scenario !== "lost-result");
      expect(relay.store.manualDeletion(owner, providerTag)?.completed).toBe(false);
      const pending = () => relay!.store["db"].query<{ attempts: number; due_at: number; completed_at: number | null }, [string]>(
        "SELECT attempts,due_at,completed_at FROM account_manual_deletions WHERE user_id=?",
      ).get(owner)!;
      const retryAt = pending().due_at;
      expect(pending()).toMatchObject({ attempts: failedAttempts, completed_at: null });
      // A rejection or ambiguous response must survive process restart; the
      // account stays fenced and the persisted claim delays the next attempt.
      closeRelay(relay);
      relay = undefined;
      allow = true;
      relay = start(restored, 20);
      expect(pending()).toEqual({ attempts: failedAttempts, due_at: retryAt, completed_at: null });
      await waitFor(() => relay!.store.manualDeletion(owner, providerTag)?.completed === true);
      expect(pending().attempts).toBe(failedAttempts + 1);
      expect(outcomes.map(({ status }) => status)).toEqual([
        ...Array(failedAttempts).fill(firstStatus), scenario === "lost-result" ? 404 : 200,
      ]);
      expect(present.has(owner)).toBe(false);
      expect(present.has(peer)).toBe(true);
      expect((await docs(ownerToken)).status).toBe(401);
      expect(await (await docs(paired)).json()).toEqual(listing);
      await Bun.sleep(40);
      expect(outcomes).toHaveLength(failedAttempts + 1);
    } finally {
      closeRelay(relay);
      globalThis.fetch = nativeFetch;
      await new Promise<void>(resolve => localProvider.close(() => resolve()));
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (preparedOpen) store.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 10_000);
}
