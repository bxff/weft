import {
  createCipheriv, createDecipheriv, createHash, generateKeyPairSync, randomBytes, sign, verify,
} from "node:crypto";

// Exercise the public wire contract independently of the relay's codecs.
// The relay should not depend on a particular client-side AEAD or clock.
export const digest = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
export const bytes = (s: string) => Buffer.from(s, "base64");
export const hex = (s: string) => Buffer.from(s, "hex");

export function identity() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const writer = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const message = (lines: (number | string)[]) => Buffer.from(lines.join("\n"));
  return {
    writer,
    sign: (...lines: (number | string)[]) => sign(null, message(lines), privateKey).toString("hex"),
    verify: (signature: string, ...lines: (number | string)[]) => verify(null, message(lines), publicKey, hex(signature)),
  };
}

const keys = new Map<number, Buffer>();
function encrypt(plaintext: Buffer, generation: number, aad: Buffer) {
  if (!keys.has(generation)) keys.set(generation, randomBytes(32));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keys.get(generation)!, iv);
  cipher.setAAD(aad);
  return Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]).toString("base64");
}

type Original = { writer: string; seq: number; commitment: string; signature: string };
type Identity = ReturnType<typeof identity>;
export type Save = ReturnType<typeof save>;
const binding = (stream: string, original: Original, generation: number, purpose: string) =>
  Buffer.from([purpose, stream, original.writer, original.seq, original.commitment, generation].join("\n"));

export function decrypt(stream: string, entry: Save, purpose: "header" | "body") {
  const data = bytes(entry[purpose]);
  const cipher = createDecipheriv("aes-256-gcm", keys.get(entry.generation)!, data.subarray(0, 12));
  cipher.setAAD(binding(stream, entry, entry.generation, purpose));
  cipher.setAuthTag(data.subarray(-16));
  return Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]);
}

function seal(key: Identity, stream: string, original: Original, generation: number,
              objects: string[], head: Buffer, payload: Buffer) {
  const { writer, seq, commitment, signature } = original;
  const header = encrypt(head, generation, binding(stream, original, generation, "header"));
  const body = encrypt(payload, generation, binding(stream, original, generation, "body"));
  const seal = key.sign("weft/seal/3", stream, writer, seq, commitment, generation,
    key.writer, digest(bytes(header)), digest(bytes(body)), objects.join(","));
  return { writer, seq, commitment, signature, generation, sealer: key.writer, seal, objects, header, body };
}

export function save(key: Identity, stream: string, seq: number, generation = 0,
                     objects: string[] = [], value: Buffer = Buffer.from("private native ink"),
                     header: Buffer = Buffer.from("private timestamp " + seq)) {
  const payload = Buffer.concat([randomBytes(32), value]);
  const commitment = digest(payload);
  const signature = key.sign("weft/save/3", stream, key.writer, seq, commitment);
  return seal(key, stream, { writer: key.writer, seq, commitment, signature }, generation, objects, header, payload);
}

export function reseal(key: Identity, stream: string, e: Save, generation: number, objects: string[] = []) {
  return seal(key, stream, e, generation, objects, decrypt(stream, e, "header"), decrypt(stream, e, "body"));
}

export function manifest(key: Identity, stream: string, id: string, objects: string[], generation = 0) {
  const signature = key.sign("weft/checkpoint/3", stream, key.writer, generation, id, objects.join(","));
  return { id, writer: key.writer, objects, generation, signature };
}

export function sorted(input: Save[]) {
  return [...input].sort((a, b) => Buffer.compare(hex(a.writer), hex(b.writer)) || a.seq - b.seq);
}

export function tag(stream: string, input: Save[]) {
  const root = createHash("sha256").update("weft/index/3\n" + stream + "\n");
  let part: ReturnType<typeof createHash> | undefined, last = "";
  for (const e of sorted(input)) {
    const bucket = e.writer + ":" + (BigInt(e.seq - 1) / 500n);
    if (last !== bucket) {
      if (part) root.update(part.digest());
      part = createHash("sha256").update("weft/block/3\n" + stream + "\n" + e.writer + "\n");
      last = bucket;
    }
    const n = Buffer.alloc(8);
    n.writeBigUInt64BE(BigInt(e.seq));
    part!.update(n).update(hex(e.commitment)).update(hex(e.signature));
  }
  if (part) root.update(part.digest());
  return root.digest("hex");
}
