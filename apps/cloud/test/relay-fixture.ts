import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CloudStore } from "../src/store";
import { markBoundary, finishRecovery } from "../src/recovery";
import type { WitnessSnapshot } from "../src/offline-restore-ledger";
import { Usage } from "../src/usage";
import { appendPack } from "../src/packs";
import { attestBackup, archiveFile } from "../src/backup-proof";
import { bytes, hex, identity, save, sorted, type Save } from "./pack-fixture";
import { testDatabase } from "./postgres";

export const libraryId = "21".repeat(16);
export const feed = "/api/encrypted/v3/" + libraryId;
export const directory = "ab".repeat(16);
export const entryBytes = (value: Save) =>
  104 + 8 + 130 + 32 * value.objects.length + bytes(value.header).length + bytes(value.body).length;

export function sizedSave(scope: string, seq: number, target: number, writer = identity()) {
  const fixed = entryBytes(save(writer, scope, seq, 0, [], Buffer.alloc(0)));
  if (target < fixed) throw Error("Requested save size below framing");
  return save(writer, scope, seq, 0, [], Buffer.alloc(target - fixed));
}

export async function seed(store: CloudStore, user: string, scope = libraryId, row = save(identity(), scope, 1)) {
  const usage = await Usage.open(store, undefined, {capacity:0,quota507:0}, false);
  const ctx = usage.context({ userId: user, via: "selfhost" }, true);
  await ctx.transaction(true, (tx,admit,generation) => appendPack(tx,ctx,admit,generation,scope,[row]),scope);
  return row;
}

export function proof(nonce: string, saves: Save[], objects = new Map<string,Buffer>()) {
  const hash = new Bun.CryptoHasher("sha256").update(nonce);
  const frame = (value: Buffer) => {
    const n = Buffer.alloc(4);
    n.writeUInt32BE(value.length);
    hash.update(n).update(value);
  };
  for (const row of sorted(saves)) {
    hash.update(hex(row.commitment));
    frame(bytes(row.header));
    frame(bytes(row.body));
  }
  for (const id of [...objects.keys()].sort()) {
    hash.update(hex(id));
    frame(objects.get(id)!);
  }
  return hash.digest("hex");
}

/** A small, independent logical copy for account/Free tests. The recovery
 * drill separately exercises the physical encrypted base, incremental and WAL. */
export async function copyFixture(url: string, directory: string) {
  const copy = await testDatabase();
  const name = crypto.randomUUID() + ".dump";
  const file = join(directory, name);
  const run = (program: string, ...args: string[]) => {
    const brew = "/opt/homebrew/opt/libpq@18/bin";
    const bin = process.env.WEFT_TEST_PG_CLIENT_BIN || (existsSync(brew) ? brew : "");
    const cmd = Bun.spawnSync([join(bin, program), ...args]);
    if (!cmd.success) throw Error(cmd.stderr.toString());
  };
  try {
    run("pg_dump", "--no-owner", "--no-acl", "-Fc", "-d", url, "-f", file);
    run("pg_restore", "--exit-on-error", "--no-owner", "--no-acl", "-d", copy.url, file);
    return { ...copy, archive: archiveFile(directory, name) };
  } catch (error) { await copy.close(); throw error; }
}

export async function verifiedFixture(store: CloudStore, url: string, dir: string) {
  await using copy = await copyFixture(url, dir);
  await attestBackup(store.sql, copy.sql, [copy.archive]);
  return copy.archive;
}


/** Exercise the real post-replay policy on a small, private logical clone.
 * The isolated restore drill tests the actual WAL boundary and replay. */
export async function recoverFixture(copy: Awaited<ReturnType<typeof copyFixture>>,
                                     env: NodeJS.ProcessEnv, witness?: WitnessSnapshot) {
  await finishRecovery(copy.sql,await markBoundary(copy.sql),env,witness);
  return copy.url;
}
