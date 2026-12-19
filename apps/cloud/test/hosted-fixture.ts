import { generateKeyPairSync, sign } from "node:crypto";
import { testDatabase } from "./postgres";
import { startCloud } from "../src/server";

export const owner = "user_synthetic_owner", peer = "user_synthetic_peer";
export const issuer = "https://mock.clerk.invalid";
export const origin = "https://synthetic.example";
const fixtureSecret = "sk_test_fixture";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
export const jwtKey = publicKey.export({ type: "spki", format: "pem" }).toString();
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
export function jwt(sub: string, azp = origin, iss = issuer, recent = false) {
  const now = Math.floor(Date.now() / 1000);
  const data = b64({ alg: "RS256", typ: "JWT" }) + "." + b64({
    sub, azp, sid: "sess_synthetic_" + sub, iss, nbf: now - 60,
    iat: now, exp: now + 60, ...(recent && { fva: [0, -1] }),
  });
  return data + "." + sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url");
}

export async function relayFixture(enabled = false, validConfig = true, options: Record<string, string> = {}) {
  const db = await testDatabase();
  const env = {
    ...options,
    HOST: "127.0.0.1",
    WEFT_PASSWORD: undefined,
    CLERK_SECRET_KEY: fixtureSecret,
    WEFT_ACCOUNT_EXPORT: enabled ? "1" : undefined,
    WEFT_ACCOUNT_AUTHORIZED_ORIGIN: origin,
    WEFT_ACCOUNT_PROVIDER_ISSUER: validConfig ? issuer : undefined,
  };
  const old = Object.keys(env).map(key => [key, process.env[key]] as const);
  function set(name: string, value: string | undefined) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const [name, value] of Object.entries(env)) set(name, value);
  const clean = async () => {
    for (const [name, value] of old) set(name, value);
    await db.close();
  };
  try {
    const cloud = await startCloud({ port: 0, db: db.url, testClerkJwtKey: jwtKey });
    const close = async () => { try { await cloud.stop(); } finally { await clean(); } };
    return { cloud, db, base: "http://127.0.0.1:" + cloud.port, close, [Symbol.asyncDispose]: close };
  } catch (error) {
    await clean();
    throw error;
  }
}
