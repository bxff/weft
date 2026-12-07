type Binding = string | number | null;

interface Statement {
  bind(...args: Binding[]): Statement;
  all<Row>(): Promise<{ success: boolean; results: Row[] }>;
}

interface Database {
  prepare(sql: string): Statement;
  batch<Row>(statements: Statement[]): Promise<{ success: boolean; results: Row[] }[]>;
}

export interface Env {
  WITNESS_DB: Database;
  WITNESS_DEPLOYMENT: string;
  WITNESS_TOKEN: string;
}

type Intent = { seq: number; subject: string; user_id: string; provider_tag: string };
type Deployment = { deployment: string };
type PageRow = Deployment & { high_water: number; seq: number | null; subject: string; user_id: string; provider_tag: string };

const hexDigest = /^[a-f0-9]{64}$/;
const deploymentId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const bearer = /^[A-Za-z0-9_-]{43,128}$/;
const envelope = /^[A-Za-z0-9_-]{39,1024}$/;
const pageSize = 100;
const maxBodyBytes = 1536;
const encoder = new TextEncoder();

function reply(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(value, { status, headers: { "cache-control": "no-store", ...headers } });
}

async function authorized(header: string | null, token: string) {
  const supplied = header?.match(/^Bearer ([A-Za-z0-9_-]{43,128})$/i)?.[1];
  if (!supplied) return false;
  const digest = async (secret: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(secret)));
  const [actual, expected] = await Promise.all([digest(supplied), digest(token)]);
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) mismatch |= actual[i]! ^ expected[i]!;
  return mismatch === 0;
}

function cursor(raw: string | null) {
  if (raw === null || !/^(0|[1-9][0-9]{0,15})$/.test(raw)) return null;
  const number = Number(raw);
  return Number.isSafeInteger(number) ? number : null;
}

async function readPage(url: URL, env: Env) {
  const params = url.searchParams;
  if ([...params.keys()].some(key => key !== "after" && key !== "through") ||
    params.getAll("after").length > 1 || params.getAll("through").length > 1) {
    return reply({ error: "invalid-cursor" }, 400);
  }
  const after = params.has("after") ? cursor(params.get("after")) : 0;
  const through = cursor(params.get("through"));
  if (after === null || params.has("through") && through === null || through !== null && through < after) {
    return reply({ error: "invalid-cursor" }, 400);
  }

  // Direct D1 binding queries run on the primary. Read both the high-water
  // mark and this page in one statement so they share one SQLite snapshot.
  const result = await env.WITNESS_DB.prepare(`
    WITH head AS (SELECT COALESCE(MAX(seq), 0) AS high_water FROM intents),
    page AS (SELECT seq, subject, user_id, provider_tag FROM intents
      WHERE seq > ?1 AND seq <= COALESCE(?2, (SELECT high_water FROM head))
      ORDER BY seq LIMIT ?3)
    SELECT deployment, head.high_water, page.* FROM witness_deployment CROSS JOIN head
    LEFT JOIN page ON true WHERE singleton=1 ORDER BY page.seq
  `).bind(after, through, pageSize + 1).all<PageRow>();
  const first = result.results[0];
  if (!result.success || first?.deployment !== env.WITNESS_DEPLOYMENT) return reply({ error: "unavailable" }, 503);
  const high_water = through ?? first.high_water;
  if (high_water > first.high_water || after > high_water) return reply({ error: "stale-witness" }, 409);
  const items = result.results.slice(0, pageSize).flatMap(({ seq, subject, user_id, provider_tag }) =>
    seq === null ? [] : [{ seq, subject, user_id, provider_tag }]);
  const next = result.results.length > pageSize ? items.at(-1)!.seq : null;
  return reply({ deployment: first.deployment, high_water, items, next });
}

async function readIntent(request: Request): Promise<Omit<Intent, "seq"> | null> {
  const body = request.body;
  if (!body || request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return null;
  const reader = body.getReader();
  const bytes = new Uint8Array(maxBodyBytes);
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (length + chunk.value.length > maxBodyBytes) {
        await reader.cancel();
        return null;
      }
      bytes.set(chunk.value, length);
      length += chunk.value.length;
    }
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
    if (!value || typeof value !== "object" || Object.keys(value).length !== 3) return null;
    const { subject, user_id, provider_tag } = value as Partial<Intent>;
    if (typeof subject !== "string" || !hexDigest.test(subject) || typeof user_id !== "string" ||
      !envelope.test(user_id) || typeof provider_tag !== "string" || !hexDigest.test(provider_tag)) return null;
    return { subject, user_id, provider_tag };
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function append(request: Request, env: Env) {
  const intent = await readIntent(request);
  if (!intent) return reply({ error: "invalid-intent" }, 400);
  // The atomic batch first appends or keeps the original ciphertext, then
  // returns the durable row. A refused deployment never mutates the ledger.
  const { subject, user_id, provider_tag } = intent;
  const [write, read] = await env.WITNESS_DB.batch<Intent & Deployment>([
    env.WITNESS_DB.prepare(`INSERT INTO intents(subject,user_id,provider_tag)
      SELECT ?1, ?2, ?3 FROM witness_deployment WHERE singleton=1 AND deployment=?4
      ON CONFLICT(subject) DO NOTHING`).bind(subject, user_id, provider_tag, env.WITNESS_DEPLOYMENT),
    env.WITNESS_DB.prepare(`SELECT deployment,seq,subject,user_id,provider_tag FROM witness_deployment
      JOIN intents ON subject=?1 WHERE singleton=1 AND deployment=?2`).bind(subject, env.WITNESS_DEPLOYMENT),
  ]);
  const recorded = read?.results[0];
  if (!write?.success || !read?.success || recorded?.deployment !== env.WITNESS_DEPLOYMENT) {
    return reply({ error: "unavailable" }, 503);
  }
  if (recorded.provider_tag !== provider_tag) return reply({ error: "provider-binding-conflict" }, 409);
  return reply(recorded);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/v1/intents") return reply({ error: "not-found" }, 404);
    if (!deploymentId.test(env.WITNESS_DEPLOYMENT ?? "") || !bearer.test(env.WITNESS_TOKEN ?? "")) {
      return reply({ error: "unavailable" }, 503);
    }
    if (!await authorized(request.headers.get("authorization"), env.WITNESS_TOKEN)) return reply({ error: "unauthorized" }, 401);
    if (request.headers.get("x-weft-deployment") !== env.WITNESS_DEPLOYMENT) return reply({ error: "deployment-mismatch" }, 403);
    try {
      if (request.method === "GET") return await readPage(url, env);
      if (request.method === "POST") {
        if (url.search) return reply({ error: "invalid-intent" }, 400);
        return await append(request, env);
      }
      return reply({ error: "method-not-allowed" }, 405, { allow: "GET, POST" });
    } catch {
      return reply({ error: "unavailable" }, 503);
    }
  },
};
