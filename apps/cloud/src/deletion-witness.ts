import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { DeletionIntent } from "./offline-restore-ledger";

const PAGE_SIZE = 100;
const PROVIDER_TAG = /^[a-f0-9]{64}$/;
const CLERK_USER = /^user_[A-Za-z0-9]{1,200}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const REQUIRED = "WEFT_DELETION_WITNESS_REQUIRED";
export class WitnessAppendRejected extends Error {}

const PRECOMMIT_REFUSALS = new Map([[400, "invalid-intent"], [401, "unauthorized"], [403, "deployment-mismatch"]]);
const AAD = Buffer.from("weft-deletion-witness-v1\0");

export function stableDeletionProviderTag(issuer: string, instanceId: string): string {
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify(["weft-clerk-instance-v2", issuer, instanceId])).digest("hex");
}

function natural(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid witness response");
  return value as Record<string, unknown>;
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("Deletion witness unavailable");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
      size += value.byteLength;
      if (size > 128 * 1024) throw new Error("Deletion witness response exceeded its bound");
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
}

export function deletionWitnessConfig(env: NodeJS.ProcessEnv) {
  const {
    WEFT_DELETION_WITNESS_URL: endpoint, WEFT_DELETION_WITNESS_TOKEN: token,
    WEFT_DELETION_WITNESS_KEY: encodedKey, WEFT_DELETION_DEPLOYMENT: deployment,
    WEFT_ACCOUNT_PROVIDER_ISSUER: issuer, WEFT_DELETION_PROVIDER_INSTANCE_ID: instanceId,
  } = env;
  if (env[REQUIRED] === undefined && endpoint === undefined && token === undefined && encodedKey === undefined) return null;
  if (env[REQUIRED] !== "1" || !endpoint || !token || !encodedKey || !deployment || !issuer || !instanceId ||
      !/^ins_[A-Za-z0-9]+$/.test(instanceId) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(deployment) ||
      !/^[A-Za-z0-9_-]{43,128}$/.test(token) || !BASE64URL.test(encodedKey)) {
    throw new Error("A complete independent deletion witness configuration is required");
  }
  const origin = new URL(endpoint);
  if (origin.protocol !== "https:" || endpoint !== origin.origin) throw new Error("Deletion witness requires an HTTPS origin");
  const key = Buffer.from(encodedKey, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== encodedKey) throw new Error("Invalid deletion witness key");
  return new DeletionWitness(origin.origin, token, key, deployment, stableDeletionProviderTag(issuer, instanceId));
}

export class DeletionWitness {
  private readonly subjectKey: Buffer;
  private readonly encryptionKey: Buffer;
  readonly binding: string;

  constructor(
    private readonly origin: string, private readonly token: string, key: Buffer,
    readonly deployment: string, readonly providerTag: string,
  ) {
    this.subjectKey = createHmac("sha256", key).update("weft-deletion-subject-v1").digest();
    this.binding = createHmac("sha256", key).update("weft-deletion-witness-binding-v1\0").update(deployment)
      .update("\0").update(providerTag).digest("hex");
    this.encryptionKey = createHmac("sha256", key).update("weft-deletion-envelope-v1").digest();
  }

  private subject(user: string): string {
    return createHmac("sha256", this.subjectKey).update(this.deployment).update("\0").update(user).digest("hex");
  }

  private aad(subject: string): Buffer {
    return Buffer.concat([AAD, Buffer.from(JSON.stringify([this.deployment, this.providerTag, subject]))]);
  }

  private encrypt(user: string, subject: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.encryptionKey, nonce).setAAD(this.aad(subject));
    return Buffer.concat([nonce, cipher.update(user), cipher.final(), cipher.getAuthTag()]).toString("base64url");
  }

  private parseIntent(value: unknown): DeletionIntent {
    const { seq, subject, user_id, provider_tag } = object(value);
    if (!natural(seq) || seq === 0 || typeof subject !== "string" || !PROVIDER_TAG.test(subject) ||
        provider_tag !== this.providerTag || typeof user_id !== "string" || user_id.length < 39 ||
        user_id.length > 1024 || !BASE64URL.test(user_id)) throw new Error("Invalid witness intent");
    const bytes = Buffer.from(user_id, "base64url");
    if (bytes.toString("base64url") !== user_id || bytes.length < 29) throw new Error("Invalid witness envelope");
    const decipher = createDecipheriv("aes-256-gcm", this.encryptionKey, bytes.subarray(0, 12))
      .setAAD(this.aad(subject)).setAuthTag(bytes.subarray(-16));
    const user = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString("utf8");
    if (!CLERK_USER.test(user) || this.subject(user) !== subject) throw new Error("Witness subject mismatch");
    return { seq, user_id: user, provider_tag };
  }

  private async request(query: URLSearchParams, payload?: Record<string, string>) {
    const url = new URL("/v1/intents", this.origin);
    url.search = query.toString();
    const response = await fetch(url, {
      method: payload ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${this.token}`, "x-weft-deployment": this.deployment,
        ...(payload && { "content-type": "application/json" }) },
      ...(payload && { body: JSON.stringify(payload) }),
    });
    if (!response.ok) {
      const refusal = payload && PRECOMMIT_REFUSALS.get(response.status);
      if (refusal && object(await boundedJson(response)).error === refusal) {
        throw new WitnessAppendRejected("Deletion witness rejected the append before writing");
      }
      if (!response.bodyUsed) await response.body?.cancel();
      throw new Error("Deletion witness unavailable");
    }
    const result = object(await boundedJson(response));
    if (result.deployment !== this.deployment) throw new Error("Witness deployment mismatch");
    return result;
  }

  async list(): Promise<DeletionIntent[]> {
    const rows: DeletionIntent[] = [];
    const users = new Set<string>();
    let highWater: number | undefined;
    for (;;) {
      const query = new URLSearchParams({ after: String(rows.length) });
      if (highWater !== undefined) query.set("through", String(highWater));
      const page = await this.request(query);
      if (!natural(page.high_water) || (highWater !== undefined && page.high_water !== highWater) ||
          !Array.isArray(page.items)) throw new Error("Invalid deletion witness page");
      highWater = page.high_water;
      if (page.items.length !== Math.min(PAGE_SIZE, highWater - rows.length)) throw new Error("Incomplete deletion witness page");
      for (const item of page.items) {
        const row = this.parseIntent(item);
        if (row.seq !== rows.length + 1 || users.has(row.user_id)) throw new Error("Non-contiguous deletion witness");
        rows.push(row);
        users.add(row.user_id);
      }
      const next = rows.length < highWater ? rows.length : null;
      if (page.next !== next) throw new Error("Invalid deletion witness cursor");
      if (next === null) return rows;
    }
  }

  async append(user: string): Promise<DeletionIntent> {
    if (!CLERK_USER.test(user)) throw new Error("Invalid Clerk deletion subject");
    const subject = this.subject(user);
    const row = this.parseIntent(await this.request(new URLSearchParams(), {
      subject, user_id: this.encrypt(user, subject), provider_tag: this.providerTag,
    }));
    if (row.user_id !== user) throw new Error("Witness receipt subject mismatch");
    return row;
  }
}
