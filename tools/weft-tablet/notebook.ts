import { randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  END_MARKER,
  Pen,
  PenColor,
  readBlocks,
  RmDocument,
  type Line,
} from "../../packages/rm-format/src/index";

const usage = `weft-notebook COMMAND [ARGS]

  list
  create NAME [--id UUID] [--parent UUID]
  rm-get DOC PAGE OUTPUT.rm
  make-rm STROKES.json OUTPUT.rm [--id UUID]
  import-rm PAGE.rm NAME --request-id UUID [--parent UUID]
  append-strokes DOC PAGE STROKES.json --revision REVISION
  text-get DOC PAGE
  text-put DOC PAGE INPUT.txt --revision REVISION

Set WEFT_URL and WEFT_API_KEY for relay commands. Import uses WEFT_SESSION_TOKEN.
Set WEFT_NOTEBOOK_AUTHOR to a stable UUID for each independent append writer.
Put options after the command.
Files accept '-' for stdout. A stroke batch is an array of {points:[[x,y],...],
width?:number, color?:string}. Coordinates are normalized to a 1404×1872 notebook
page. The supported colors are black, gray, blue, red, and green.`;

const maxRM = 32 << 20;
const defaultAuthor = "87d60fad-82d0-48f5-8cab-d4038e27a507";
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const colors = {
  black: PenColor.BLACK,
  gray: PenColor.GRAY,
  blue: PenColor.BLUE,
  red: PenColor.RED,
  green: PenColor.GREEN_2,
} as const;

interface Page {
  id: string;
}
interface Notebook {
  id: string;
  name: string;
  parent: string;
  type: string;
  pages: Page[];
}
type JsonObject = Record<string, unknown>;
type Requester = (
  path: string,
  init?: RequestInit,
  allow?: number,
) => Promise<Response>;

function uuid(value: string, label: string): string {
  if (!uuidPattern.test(value)) throw Error(`Invalid ${label} UUID`);
  return value.toLowerCase();
}

function object(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Expected a JSON object");
  return value as JsonObject;
}

function interval(value: unknown, low: number, high: number): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= low &&
    value <= high
  );
}

export function strokeLines(input: unknown): Line[] {
  if (!Array.isArray(input) || !input.length || input.length > 500)
    throw Error("Use an array of 1–500 strokes");
  let samples = 0;
  return input.map((value) => {
    const stroke = object(value);
    const width = stroke.width ?? 3;
    const color = stroke.color ?? "black";
    if (!interval(width, 0.5, 32)) throw Error("Stroke width must be 0.5–32");
    if (typeof color !== "string" || !Object.hasOwn(colors, color))
      throw Error("Unknown stroke color");
    if (
      !Array.isArray(stroke.points) ||
      !stroke.points.length ||
      stroke.points.length > 8192
    ) {
      throw Error("Each stroke needs 1–8192 points");
    }
    samples += stroke.points.length;
    if (samples > 65_536) throw Error("The batch exceeds 65,536 points");
    const points = stroke.points.map((point: unknown) => {
      if (
        !Array.isArray(point) ||
        point.length !== 2 ||
        !interval(point[0], 0, 1) ||
        !interval(point[1], 0, 1)
      ) {
        throw Error("Each point must be a pair [x,y] within 0–1");
      }
      return {
        x: (point[0] - 0.5) * 1404,
        y: point[1] * 1872,
        speed: 0,
        direction: 0,
        width: Math.round(width * 4),
        pressure: 180,
      };
    });
    return {
      kind: "line",
      tool: Pen.FINELINER_2,
      color: colors[color as keyof typeof colors],
      points,
      startingLength: 0,
      thicknessScale: 1,
      timestamp: END_MARKER,
      moveId: null,
    };
  });
}

async function bytesOf(path: string, limit: number) {
  const file = Bun.file(path);
  if (!(await file.exists()) || file.size < 1 || file.size > limit)
    throw Error(`Missing or oversized input: ${path}`);
  return new Uint8Array(await file.arrayBuffer());
}

async function linesOf(path: string) {
  return strokeLines(
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        await bytesOf(path, 4 << 20),
      ),
    ),
  );
}

async function save(
  path: string,
  bytes: Uint8Array,
  metadata: JsonObject = {},
) {
  if (path === "-") {
    await Bun.write(Bun.stdout, bytes);
    return;
  }
  const staging = await mkdtemp(join(dirname(path), ".weft-page-"));
  try {
    const file = join(staging, basename(path));
    await writeFile(file, bytes, { flag: "wx", mode: 0o600 });
    await rename(file, path);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ file: path, bytes: bytes.length, ...metadata }));
}

function relayRequest(session = false): Requester {
  const origin = new URL(process.env.WEFT_URL ?? "https://api.weft.page");
  const key = session
    ? process.env.WEFT_SESSION_TOKEN
    : process.env.WEFT_API_KEY;
  if (!key)
    throw Error(
      session
        ? "Set WEFT_SESSION_TOKEN to a Weft sign-in token"
        : "Set WEFT_API_KEY to a Weft API key",
    );
  if (
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  ) {
    throw Error("WEFT_URL must be a relay origin");
  }
  if (
    origin.protocol !== "https:" &&
    !(
      origin.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)
    )
  ) {
    throw Error("Use an HTTPS relay or a loopback test relay");
  }
  return async (path, init, allow) => {
    const headers = new Headers(init?.headers);
    if (session) headers.set("Authorization", `Bearer ${key}`);
    else headers.set("x-api-key", key);
    const response = await fetch(new URL(path, origin), {
      ...init,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok && response.status !== allow) {
      const detail = (await response.json().catch(() => ({}))) as {
        error?: string;
        currentRevision?: string;
      };
      const current = detail.currentRevision
        ? ` (current revision ${detail.currentRevision})`
        : "";
      throw Error(
        `Weft HTTP ${response.status}${detail.error ? ": " + detail.error : ""}${current}`,
      );
    }
    return response;
  };
}

const json = (method: string, body: object): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const catalogue = async (request: Requester) =>
  (
    (await (await request("/api/documents")).json()) as {
      documents: Notebook[];
    }
  ).documents;
const pagePath = (doc: string, page: string) =>
  `/api/documents/${uuid(doc, "notebook")}/pages/${uuid(page, "page")}`;

async function create(
  request: Requester,
  name: string,
  id: string,
  parent = "",
) {
  if (!name.trim() || name.length > 256)
    throw Error("Notebook name must have 1–256 characters");
  const response = await request(
    "/api/documents/new",
    json("POST", { id, name: name.trim(), kind: "notebook", parent }),
    409,
  );
  if (response.status !== 409)
    return ((await response.json()) as { doc: Notebook }).doc;
  const existing = (await catalogue(request)).find((doc) => doc.id === id);
  if (
    !existing ||
    existing.type !== "notebook" ||
    existing.name !== name.trim() ||
    (existing.parent ?? "") !== parent
  ) {
    throw Error("Notebook ID already belongs to a different document");
  }
  return existing;
}

async function readRM(request: Requester, path: string) {
  const response = await request(path + "/rm");
  const revision = response.headers.get("x-rm-revision");
  if (!revision) throw Error("The relay did not provide a native revision");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.length > maxRM)
    throw Error("Invalid native page size");
  return { revision, bytes };
}

async function putRM(
  request: Requester,
  path: string,
  base: string,
  bytes: Uint8Array,
) {
  if (!bytes.length || bytes.length > maxRM)
    throw Error("Native page exceeds the relay limit");
  return (
    await request(path + "/rm", {
      method: "PUT",
      body: Buffer.from(bytes),
      headers: {
        "Content-Type": "application/octet-stream",
        "x-base-revision": base,
        "x-client-id": "weft-notebook-dev",
      },
    })
  ).json();
}

export async function run(argv: string[]) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "help") {
    console.log(usage);
    return;
  }
  const { values, positionals: args } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      id: { type: "string" },
      parent: { type: "string" },
      revision: { type: "string" },
      "request-id": { type: "string" },
    },
  });
  const expected = {
    list: 0,
    create: 1,
    "make-rm": 2,
    "import-rm": 2,
    "rm-get": 3,
    "append-strokes": 3,
    "text-get": 2,
    "text-put": 3,
  };
  if (
    !Object.hasOwn(expected, command) ||
    args.length !== expected[command as keyof typeof expected]
  )
    throw Error(usage);
  const [a = "", b = "", c = ""] = args;
  if (command === "make-rm") {
    const author = uuid(values.id ?? randomUUID(), "author");
    const lines = await linesOf(a);
    const doc = RmDocument.empty(author);
    doc.appendLines(lines, { authorUuid: author });
    await save(b, doc.serialize(), { strokes: lines.length });
    return;
  }

  if (command === "import-rm") {
    const requestId = uuid(
      values["request-id"] ?? "",
      "import request (--request-id)",
    );
    const name = b.trim();
    if (!name || name.length > 256)
      throw Error("Notebook name must have 1–256 characters");
    const parent = values.parent ? uuid(values.parent, "parent") : "";
    const incoming = await bytesOf(a, maxRM);
    const query = new URLSearchParams({
      format: "rm",
      parent,
      name,
      requestId,
    });
    const request = relayRequest(true);
    const response = await request("/api/documents/import?" + query, {
      method: "POST",
      body: Buffer.from(incoming),
      headers: { "Content-Type": "application/octet-stream" },
    });
    const { id } = (await response.json()) as { id: string };
    console.log(JSON.stringify({ id: uuid(id, "imported notebook") }));
    return;
  }

  const request = relayRequest();
  if (command === "list") {
    console.log(JSON.stringify({ documents: await catalogue(request) }));
    return;
  }
  if (command === "create") {
    const id = uuid(values.id ?? randomUUID(), "notebook");
    const parent = values.parent ? uuid(values.parent, "parent") : "";
    console.log(JSON.stringify(await create(request, a, id, parent)));
    return;
  }

  const path = pagePath(a, b);
  if (command === "text-get") {
    console.log(JSON.stringify(await (await request(path + "/text")).json()));
    return;
  }
  if (command === "text-put") {
    if (!values.revision) throw Error("Use --revision from text-get");
    const file = Bun.file(c);
    if (!(await file.exists()) || file.size > 128 * 1024)
      throw Error("Missing or oversized text input");
    const response = await request(
      path + "/text",
      json("PUT", { revision: values.revision, text: await file.text() }),
    );
    console.log(JSON.stringify(await response.json()));
    return;
  }

  const current = await readRM(request, path);
  if (command === "rm-get") {
    await save(c, current.bytes, { revision: current.revision });
    return;
  }
  if (!values.revision || values.revision !== current.revision) {
    throw Error(
      `Use the current --revision from rm-get (${current.revision}) to append strokes`,
    );
  }
  const lines = await linesOf(c);
  const doc = new RmDocument([
    ...readBlocks(current.bytes, { strictFraming: true }),
  ]);
  const author = uuid(
    process.env.WEFT_NOTEBOOK_AUTHOR ?? defaultAuthor,
    "append author",
  );
  doc.appendLines(lines, { authorUuid: author });
  console.log(
    JSON.stringify(
      await putRM(request, path, current.revision, doc.serialize()),
    ),
  );
}

if (import.meta.main) {
  try {
    await run(process.argv.slice(2));
  } catch (error) {
    console.error(
      "weft-notebook:",
      error instanceof Error ? error.message : error,
    );
    process.exitCode = 1;
  }
}
