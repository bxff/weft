import type { CloudStore } from "../src/store";

// Synthetic framing for relay tests. Client tests cover encryption and decryption.
export const libraryId = "21".repeat(16);
export const feed = "/api/encrypted/" + libraryId;
export function revision(n: number, parent = "new", size = 65) {
  const bytes = Buffer.alloc(size, n);
  bytes[0] = 1;
  const id = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  return { library: libraryId, branch: libraryId, parent, id, bytes };
}
export function seedRevision(store: CloudStore, user: string, n: number, parent = "new") {
  const row = revision(n, parent);
  const result = store.encrypted.append(user, row, () => null);
  if (!result || result instanceof Response) throw new Error("Fixture revision refused");
  return row;
}
