import { feed, seedRevision } from "./revision-fixture";
import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { CloudStore } from "../src/store";
import { startCloud } from "../src/server";
import { provisionLedger, recordDeletion, restoreWithLedger, RESTORE_LEDGER_KEY } from "../src/offline-restore-ledger";

function withStartupLedger<T>(config: { path: string; identity: string; generation: number } | null, run: () => T): T {
  const keys = ["WEFT_DELETION_LEDGER_PATH", "WEFT_DELETION_DEPLOYMENT", "WEFT_DELETION_MIN_GENERATION"];
  const before = keys.map(key => process.env[key]);
  const set = (key: string, value?: string) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  const values = config ? [config.path, config.identity, String(config.generation)] : [];
  try {
    keys.forEach((key, i) => set(key, values[i]));
    return run();
  } finally {
    keys.forEach((key, i) => set(key, before[i]));
  }
}

test("offline restore fails closed without its current external deletion ledger", async () => {
  const root = mkdtempSync(join(tmpdir(), "weft-restore-ledger-test-"));
  const store = new CloudStore(join(root, "live.db"));
  const ext = join(root, "external-only"); mkdirSync(ext);
  const ledger = join(ext, "ledger.sqlite");
  const stale = join(ext, "stale.sqlite");
  const foreign = join(ext, "foreign.sqlite");
  const target = "synthetic-target", peer = "synthetic-neighbor";
  const deployment = crypto.randomUUID();
  try {
    provisionLedger(ledger, deployment);
    cpSync(ledger, stale);
    provisionLedger(foreign, "other-" + deployment);
    const erased = seedRevision(store, target, 1);
    const retained = seedRevision(store, peer, 2);
    const envelope = JSON.stringify(["a".repeat(128), { recovery: "b".repeat(80) }]);
    store.encrypted.enroll(target, { root: erased.library, before: null, anchor: erased.id, envelope });
    store.encrypted.enroll(peer, { root: retained.library, before: null, anchor: retained.id, envelope });
    const targetToken = store.mintDeviceToken(target, "synthetic target");
    const peerToken = store.mintDeviceToken(peer, "synthetic peer");
    const legacyArchive = store.backup(join(root, "legacy-archives"));
    store["db"].run("INSERT INTO config (key,value) VALUES (?,?)", [RESTORE_LEDGER_KEY, deployment]);
    const archive = store.backup(join(root, "archives"));
    expect(readdirSync(archive).sort()).toEqual(["encrypted.sha256","files","weft.db"]);
    // Parent deliberately kills a real child after its external FULL commit
    // but before any live stage/drain or durable in-volume fence.
    const committed = join(ext,"committed");
    const child = Bun.spawn([process.execPath, "--eval", `
      import {recordDeletion} from ${JSON.stringify(import.meta.resolve("../src/offline-restore-ledger.ts"))};
      const generation=recordDeletion(${JSON.stringify(ledger)},${JSON.stringify(deployment)},${JSON.stringify(target)});
      await Bun.write(${JSON.stringify(committed)},String(generation));
      await new Promise(r=>setTimeout(r,15000));
    `], {stdout:"ignore",stderr:"inherit"});
    try {
      const deadline=Date.now()+3000;
      for (;;) {
        if ((await Bun.file(committed).exists()) && (await Bun.file(committed).size)>0) break;
        if (child.exitCode!==null || Date.now()>=deadline) throw Error("Ledger worker did not commit");
        await Bun.sleep(10);
      }
    } finally {
      if (child.exitCode===null) child.kill("SIGKILL");
      await child.exited;
    }
    expect(child.signalCode).toBe("SIGKILL");
    const generation=Number(await Bun.file(committed).text());
    expect(generation).toBe(1);
    expect(recordDeletion(ledger, deployment, target)).toBe(generation);
    expect([...store.encrypted.export(target)]).toEqual([erased]);
    expect(store.isAccountFenced(target)).toBe(false);
    const dest = join(root, "promoted");
    const guard = {archive,finalDir:dest,ledger,deployment,minimumGeneration:generation};
    // Even a valid file copied into the backup tree is not a trusted external ledger.
    const embedded = join(archive, "embedded-ledger.sqlite"); cpSync(ledger, embedded);
    expect(()=>restoreWithLedger({...guard,ledger:embedded})).toThrow("outside the restore image");
    const copyDb = new Database(join(archive,"weft.db"));
    copyDb.run("UPDATE config SET value=? WHERE key=?", ["foreign-archive", RESTORE_LEDGER_KEY]);
    copyDb.close();
    expect(()=>restoreWithLedger(guard)).toThrow("Wrong archive identity");
    const fixDb = new Database(join(archive,"weft.db"));
    fixDb.run("UPDATE config SET value=? WHERE key=?", [deployment, RESTORE_LEDGER_KEY]); fixDb.close();
    expect(existsSync(dest)).toBe(false);
    expect(readdirSync(root).some(name=>name.startsWith(".weft-restore-"))).toBe(false);

    const command = new URL("../src/restore-backup.ts", import.meta.url).pathname;
    const input = ["--archive", archive, "--destination", dest, "--ledger", ledger,
      "--deployment", deployment, "--minimum-generation", String(generation)];
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, command, ...args], {
      env: { CLOUD_DB: join(root, "live.db") }, stdout: "pipe", stderr: "pipe",
    });
    const fail = (args: string[], reason: string) => {
      const result = run(...args);
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(reason);
      expect(existsSync(dest)).toBe(false);
    };
    const standalone = ["--offline", "--no-ledger", "--archive", archive, "--destination", dest];
    fail(standalone, "Wrong archive identity");
    fail([...standalone, "--ledger", ledger], "without a deletion ledger");
    fail([], "every restore input");
    fail(input, "offline confirmation");
    fail(["--offline", ...input, "--ledger", join(ext, "absent.sqlite")], "existing external ledger");
    fail(["--offline", ...input, "--ledger", foreign], "Wrong ledger identity");
    fail(["--offline", ...input, "--ledger", stale], "Ledger is stale");
    fail(["--offline", ...input, "--archive", legacyArchive], "Wrong archive identity");
    fail(["--offline", ...input, "--destination", join(archive, "nested")], "cannot overlap");
    fail(["--offline", ...input, "--minimum-generation", "1.1"], "every restore input");

    const unexpected = join(archive, "files", "old-blob");
    fs.writeFileSync(unexpected, "unexpected");
    fail(["--offline", ...input], "Unexpected external files");
    fs.unlinkSync(unexpected);

    const rename = fs.renameSync;
    const sync = fs.fsyncSync;
    let published = false;
    const renaming = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (String(to).endsWith("/promoted")) published = true;
    });
    const syncing = spyOn(fs, "fsyncSync").mockImplementation(fd => {
      if (published) throw new Error("Injected restore parent sync failure");
      sync(fd);
    });
    try {
      expect(() => restoreWithLedger(guard)).toThrow("Injected restore parent sync failure");
      expect(published).toBe(true);
    } finally {
      syncing.mockRestore();
      renaming.mockRestore();
    }
    expect(existsSync(dest)).toBe(false);
    expect(readdirSync(root).some(name => name.startsWith(".weft-restore-"))).toBe(false);

    const originalDatabase = readFileSync(join(archive, "weft.db"));
    const originalLive = readFileSync(join(root, "live.db"));
    const output = run("--offline", ...input);
    expect(output.exitCode).toBe(0);
    const restored = output.stdout.toString().trim();
    expect(restored).toEndWith("/promoted/relay.db");
    expect(readFileSync(join(archive, "weft.db"))).toEqual(originalDatabase);
    expect(readFileSync(join(root, "live.db"))).toEqual(originalLive);
    const repeated = run("--offline", ...input);
    expect(repeated.exitCode).toBe(1);
    expect(repeated.stderr.toString()).toContain("fresh destination");
    expect(() => withStartupLedger(null, () => startCloud({ port: 0, testLocal: true, db: restored }))).toThrow("requires its configured external");
    expect(() => withStartupLedger({ path: stale, identity: deployment, generation }, () =>
      startCloud({ port: 0, testLocal: true, db: restored }))).toThrow("Ledger is stale");
    const relay = withStartupLedger({ path: ledger, identity: deployment, generation }, () =>
      startCloud({ port: 0, testLocal: true, db: restored }));
    try {
      const list = (token:string) => fetch("http://127.0.0.1:"+relay.port+feed,{headers:{"x-device-token":token}});
      expect((await list(targetToken)).status).toBe(401);
      expect((await list(peerToken)).status).toBe(401);
      expect((await list(relay.store.mintDeviceToken(peer, "new tablet"))).status).toBe(200);
      expect(relay.store.isAccountFenced(target)).toBe(true);
      expect(relay.store.encrypted.access(target)).toEqual({ existing: false });
      expect(relay.store.encrypted.access(peer).envelope).toBe(envelope);
      expect([...relay.store.encrypted.export(target)]).toEqual([]);
      expect([...relay.store.encrypted.export(peer)]).toEqual([retained]);
      expect(() => seedRevision(relay.store, target, 99)).toThrow("Account is fenced");
    } finally { relay.stop(); relay.store["db"].close(); }
    store.stageAccountPurge(peer);
    expect(() => restoreWithLedger({ ...guard, finalDir: join(root, "stale-replay"),
      currentPrimary: join(root, "live.db") })).toThrow("Deletion ledger predates");
  } finally { store["db"].close(); rmSync(root,{recursive:true,force:true}); }
});


test("relay replays an externally committed intent before listening", () => {
  const root = mkdtempSync(join(tmpdir(), "weft-ledger-boot-"));
  const deployment = "synthetic-deployment";
  const ledger = join(root, "external.sqlite");
  const db = join(root, "relay.sqlite");
  const before = new CloudStore(db);
  try {
    before["db"].run("INSERT INTO config(key,value) VALUES (?,?)", [RESTORE_LEDGER_KEY, deployment]);
    seedRevision(before, "erase", 1);
    const peer = seedRevision(before, "retain", 2);
    const token = before.mintDeviceToken("erase", "synthetic");
    expect(before.userForDeviceToken(token)).toBe("erase");
    before["db"].close();

    provisionLedger(ledger, deployment);
    const generation = recordDeletion(ledger, deployment, "erase");
    const relay = withStartupLedger({ path: ledger, identity: deployment, generation }, () =>
      startCloud({ port: 0, testLocal: true, db }));
    try {
      expect(relay.store.isAccountFenced("erase")).toBe(true);
      expect(relay.store.userForDeviceToken(token)).toBe(null);
      expect([...relay.store.encrypted.export("erase")]).toEqual([]);
      expect([...relay.store.encrypted.export("retain")]).toEqual([peer]);
    } finally { relay.stop(); relay.store["db"].close(); }
  } finally {
    before["db"].close();
    rmSync(root, { recursive: true, force: true });
  }
});
