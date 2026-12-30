import { createHash, createPublicKey, verify } from "node:crypto";

export const CHUNK = 4 << 20;
export const PACK = 256 << 10;
export const SLOTS = 500;
export const privateHeaders = { "cache-control": "private, no-store" };

export function fail(status: number, error: string): never {
  throw Response.json({ error }, { status, headers: privateHeaders });
}
export function check(condition: unknown, error = "Invalid encrypted record"): asserts condition {
  if (!condition) fail(400, error);
}
export function intact(condition: unknown): asserts condition {
  if (!condition) fail(500, "Stored ciphertext failed verification");
}

export const isStream = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{32}$/.test(x);
export const isId = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const signed = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{128}$/.test(x);
const positive = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;
const validGeneration = (x: unknown): x is number => x === 0 || positive(x);
export const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const raw = (hex: string) => Buffer.from(hex, "hex");
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function fields(value: unknown, names: string): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value));
  const allowed = names.split(" ");
  check(Object.keys(value).every(key => allowed.includes(key)));
  return value as Record<string, unknown>;
}

function ciphertext(value: unknown, limit: number) {
  check(typeof value === "string" && value.length);
  if (value.length > 4 * Math.ceil(limit / 3)) fail(413, "Encrypted record too large");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > limit) fail(413, "Encrypted record too large");
  check(bytes.length >= 41 && bytes.toString("base64") === value);
  return bytes;
}

function references(value: unknown): string[] {
  check(Array.isArray(value) && value.length <= 4096 &&
    value.every((id, i) => isId(id) && (!i || id > value[i - 1])));
  return value;
}

// RFC 8410 SubjectPublicKeyInfo for a raw Ed25519 verification key.
const spki = raw("302a300506032b6570032100");
function authentic(writer: string, signature: string, ...lines: (string | number)[]) {
  const key = createPublicKey({ format: "der", type: "spki", key: Buffer.concat([spki, raw(writer)]) });
  return verify(null, Buffer.from(lines.join("\n")), key, raw(signature));
}

function author(stream: string, writer: string, seq: number, commitment: string, signature: string) {
  return authentic(writer, signature, "weft/save/3", stream, writer, seq, commitment);
}

function packaging(stream: string, writer: string, seq: number, commitment: string, generation: number,
                    sealer: string, seal: string, header: Buffer, bodyHash: string, objects: string[]) {
  return authentic(sealer, seal, "weft/seal/3", stream, writer, seq, commitment, generation,
    sealer, sha(header), bodyHash, objects.join(","));
}

export function checkpoint(stream: string, value: unknown) {
  const { id, writer, signature, generation, objects } = fields(value, "id writer signature generation objects");
  check(isId(id) && isId(writer) && signed(signature) && validGeneration(generation));
  const refs = references(objects);
  check(!refs.includes(id) && authentic(writer, signature, "weft/checkpoint/3", stream,
    writer, generation, id, refs.join(",")), "Invalid checkpoint signature");
  return { id, writer, signature, generation, objects: refs };
}

export type Entry = {
  writer: string; seq: number; generation: number;
  evidence: Buffer; metadata: Buffer; body: Buffer;
};
export const order = (a: Entry, b: Entry) => compare(a.writer, b.writer) || a.seq - b.seq;
export const length = (e: Entry) => e.metadata.length + e.body.length + 104 + 8;
export const block = (seq: number) => Math.floor((seq - 1) / SLOTS);

type SignedSave = {
  writer: string; seq: number; generation: number; commitment: string; signature: string;
  sealer: string; seal: string; header: Buffer; body: Buffer; objects: string[];
};

function fromJSON(value: unknown): SignedSave {
  const { writer, seq, generation, commitment, signature, sealer, seal, header, body, objects } =
    fields(value, "writer seq commitment signature generation sealer seal header body objects");
  check(isId(writer) && positive(seq) && validGeneration(generation) && isId(commitment) &&
    signed(signature) && isId(sealer) && signed(seal) && Array.isArray(objects));
  return { writer, seq, generation, commitment, signature, sealer, seal, objects,
    header: ciphertext(header, 64 << 10), body: ciphertext(body, CHUNK) };
}

export const APPEND_TYPE = "application/vnd.weft.append.v1";

// The ordinary upload is a series of writer runs. Only an owner replacement
// can have a separate sealer, so that operation keeps its explicit record.
export function unpackAppend(data: Uint8Array): SignedSave[] {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.length);
  let pos = 0;
  function take(n: number) {
    check(n <= buf.length - pos);
    const bytes = buf.subarray(pos, pos + n);
    pos += n;
    return bytes;
  }
  // Canonical postcard unsigned integers, up to 53 bits.
  function number(max: number) {
    let result = 0;
    for (let scale = 1; scale <= max; scale *= 128) {
      const b = buf[pos++];
      check(b !== undefined);
      result += (b & 127) * scale;
      check(result <= max);
      if (b < 128) {
        check(b !== 0 || scale === 1);
        return result;
      }
    }
    fail(400, "Invalid run length");
  }
  const id = () => take(32).toString("hex");
  const generation = number(0xffffffff);
  const rows: SignedSave[] = [];
  while (pos < buf.length) {
    const writer = id(), first = number(Number.MAX_SAFE_INTEGER), count = number(SLOTS);
    check(first > 0 && count > 0 && first <= Number.MAX_SAFE_INTEGER - (count - 1) && count <= SLOTS - rows.length);
    for (let i = 0; i < count; i++) {
      const commitment = id(), signature = take(64).toString("hex"), seal = take(64).toString("hex");
      const header = take(number(64 << 10)), body = take(number(CHUNK));
      check(header.length >= 41 && body.length >= 41);
      const n = number(4096);
      check(n * 32 <= buf.length - pos);
      const objects = Array.from({length: n}, id);
      rows.push({ generation, writer, seq: first + i, commitment, signature, sealer: writer, seal, header, body, objects });
    }
  }
  check(rows.length);
  return rows;
}

function entry(stream: string, save: SignedSave, replace: boolean): Entry {
  const { writer, seq, generation, commitment, signature, sealer, seal, header: head, body: data, objects } = save;
  check(replace || writer === sealer);
  const refs = references(objects);
  const bodyHash = sha(data);
  check(author(stream, writer, seq, commitment, signature) &&
    packaging(stream, writer, seq, commitment, generation, sealer, seal, head, bodyHash, refs),
    "Invalid save signature");

  // Fixed-size evidence survives rotations. A header slice contains enough
  // information to verify both signatures without ever fetching the body.
  const count = Buffer.alloc(2);
  count.writeUInt16BE(refs.length);
  return { writer, seq, generation, body: data, evidence: raw(commitment + signature),
    metadata: Buffer.concat([raw(sealer + seal + bodyHash), count, raw(refs.join("")), head]) };
}

export function prepare(stream: string, values: unknown, replace = false) {
  check(isStream(stream) && Array.isArray(values) && values.length && values.length <= SLOTS);
  return batch(values.map(value => entry(stream, fromJSON(value), replace)));
}

export function prepareAppend(stream: string, data: Uint8Array) {
  check(isStream(stream));
  return batch(unpackAppend(data).map(save => entry(stream, save, false)));
}

function batch(entries: Entry[]) {
  entries.sort(order);
  const unique: Entry[] = [];
  for (const e of entries) {
    const last = unique.at(-1);
    if (!last || order(last, e)) unique.push(e);
    else if (!last.evidence.equals(e.evidence) || !last.metadata.equals(e.metadata) || !last.body.equals(e.body) ||
        last.generation !== e.generation) fail(409, "Conflicting records in batch");
  }
  return unique;
}

export function objectsOf(metadata: Buffer) {
  intact(metadata.length > 130);
  const count = metadata.readUInt16BE(128);
  intact(count <= 4096 && metadata.length > 130 + 32 * count);
  return Array.from({ length: count }, (_, i) => metadata.toString("hex", 130 + 32 * i, 162 + 32 * i));
}

export function decode(stream: string, e: Entry, headers = false) {
  const { writer, seq, generation, evidence, metadata, body } = e;
  const commitment = evidence.toString("hex", 0, 32);
  const signature = evidence.toString("hex", 32);
  const sealer = metadata.toString("hex", 0, 32);
  const seal = metadata.toString("hex", 32, 96);
  const bodyHash = metadata.toString("hex", 96, 128);
  const objects = objectsOf(metadata);
  const head = metadata.subarray(130 + 32 * objects.length);
  intact(evidence.length === 96 && (headers || bodyHash === sha(body)) &&
    author(stream, writer, seq, commitment, signature) &&
    packaging(stream, writer, seq, commitment, generation, sealer, seal, head, bodyHash, objects));
  return { writer, seq, commitment, signature, generation, sealer, seal, objects, header: head.toString("base64"),
    ...(headers ? { body: "", bodyHash } : { body: body.toString("base64") }) };
}

// The wire has inclusive bounds. PostgreSQL normalizes int8 ranges to a
// half-open representation, whose largest upper endpoint is 2^53.
type Range = [number, number];
export function ranges(value: string): Range[] {
  return Array.from(value.matchAll(/\[(\d+),(\d+)\)/g), m => [Number(m[1]), Number(m[2]) - 1]);
}

const pgRanges = (items: Range[]) => "{" + items.map(([lo, hi]) => `[${lo},${hi}]`).join(",") + "}";

export function requested(want: unknown) {
  check(Array.isArray(want) && want.length <= 1024);
  const seen = new Set<string>();
  let count = 0;
  return want.map(row => {
    const { writer, ranges } = fields(row, "writer ranges");
    check(isId(writer) && !seen.has(writer) && Array.isArray(ranges) && (count += ranges.length) <= 4096);
    seen.add(writer);
    for (const r of ranges) check(Array.isArray(r) && r.length === 2 &&
      positive(r[0]) && positive(r[1]) && r[0] <= r[1]);
    return { writer, wanted: pgRanges(ranges) };
  });
}

export function proposed(entries: Entry[]) {
  const byWriter = new Map<string, Range[]>();
  for (const { writer, seq } of entries) {
    const list = byWriter.get(writer) ?? [];
    const last = list.at(-1);
    if (last && last[1] + 1 === seq) last[1] = seq;
    else list.push([seq, seq]);
    byWriter.set(writer, list);
  }
  return Array.from(byWriter, ([writer, list]) => ({ writer, wanted: pgRanges(list) }));
}

// A short tail grows into aligned runs of 16, 32, ... as new saves
// arrive. Never let a compaction window cross a logical tag block.
export function windows(entries: Entry[]) {
  const groups: { writer: string; base: number; edits: Range[]; adjacent: Range[] }[] = [];
  for (const { writer, seq } of entries) {
    const base = block(seq) * SLOTS;
    let group = groups.at(-1);
    if (!group || group.writer !== writer || group.base !== base) {
      group = { writer, base, edits: [], adjacent: [] };
      groups.push(group);
    }
    const slot = seq - base;
    const span = Math.max(8, slot & -slot);
    const lo = base + Math.floor((slot - 1) / span) * span;
    group.edits.push([seq, seq]);
    group.adjacent.push([lo + 1, Math.min(lo + span, base + SLOTS, Number.MAX_SAFE_INTEGER)]);
  }
  return groups.map(({ writer, base, edits, adjacent }) =>
    ({ writer, base, edits: pgRanges(edits), adjacent: pgRanges(adjacent) }));
}
