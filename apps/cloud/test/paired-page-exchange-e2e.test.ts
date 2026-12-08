import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pen, PenColor, RmDocument, crdtId } from "@weft/rm-format";
import { startCloud } from "../src/server";

const cli = join(import.meta.dir, "../../cli/src/cli.ts");
const daemon = process.env.WEFT_RMSYNCD ?? join(import.meta.dir, "../../../device/target/release/rmsyncd");
const account = "paired-exchange-fixture";
const doc = "11111111-1111-4111-8111-111111111111";
const page = "22222222-2222-4222-8222-222222222222";
const nearby = "33333333-3333-4333-8333-333333333333";
const startingAuthor = "44444444-4444-4444-8444-444444444444";
const stockAuthor = "55555555-5555-4555-8555-555555555555";
const weftAuthor = "66666666-6666-4666-8666-666666666666";

function edit(bytes: Uint8Array, x: number, authorUuid: string, nativeCounters = false): Uint8Array<ArrayBuffer> {
  const scene = RmDocument.parse(bytes);
  scene.appendLine({
    kind: "line", tool: Pen.BALLPOINT_2, color: PenColor.BLACK, thicknessScale: 2,
    startingLength: 0, timestamp: crdtId(0, 0), moveId: null,
    points: [{ x, y: 100, width: 30, speed: 0, direction: 0, pressure: 128 }],
  }, { authorUuid });
  if (nativeCounters) {
    const page = scene.blocks.find(block => block.type === "pageInfo")!;
    page.loadsCount += 1;
    page.mergesCount += 1;
  }
  return scene.serialize() as Uint8Array<ArrayBuffer>;
}

const hash = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

test.skipIf(!process.env.WEFT_RMSYNCD && !existsSync(daemon))(
  "the real CLI exchanges native edits both ways and holds conflicting copies",
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "paired-exchange-")));
    const native = join(root, "native");
    const journal = join(root, "journal");
    const lifecycle = join(root, "lifecycle");
    const config = join(root, "cloud.json");
    const nativePage = (pageId: string) => join(native, doc, pageId + ".rm");
    const path = (pageId: string) => `/api/documents/${doc}/pages/${pageId}/rm`;
    mkdirSync(join(native, doc), { recursive: true });
    mkdirSync(journal, { mode: 0o700 });
    const relay = startCloud({ db: join(root, "relay.db"), port: 0 });
    const origin = `http://127.0.0.1:${relay.port}`;
    const token = relay.store.mintDeviceToken(account, "paired exchange fixture");
    const browserKey = relay.store.mintApiKey(account, "Weft edit fixture").key;
    const deviceHeaders = { "x-device-token": token };
    const readRelay = async (pageId: string) => {
      const response = await fetch(origin + path(pageId), { headers: deviceHeaders });
      expect(response.status).toBe(200);
      return { bytes: Buffer.from(await response.arrayBuffer()), revision: response.headers.get("x-rm-revision")! };
    };
    const writeWeft = async (pageId: string, bytes: Uint8Array<ArrayBuffer>, base: string) => {
      const response = await fetch(origin + path(pageId), {
        method: "PUT", headers: { "x-api-key": browserKey, "x-base-revision": base }, body: bytes,
      });
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    };
    const runCli = async (...args: string[]) => {
      const command = Bun.spawn([
        process.execPath, "--no-env-file", cli, "sync-closed-page", "--document", doc, "--page", page,
        "--cloud-config", config, "--state", lifecycle, "--native-dir", native,
        "--journal", journal, "--rmsyncd", daemon, ...args,
      ], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const timeout = setTimeout(() => command.kill(), 8_000);
      try {
        const [exit, stdout, stderr] = await Promise.all([
          command.exited, new Response(command.stdout).text(), new Response(command.stderr).text(),
        ]);
        expect(stderr).toBe("");
        return { exit, receipt: JSON.parse(stdout) };
      } finally { clearTimeout(timeout); }
    };
    try {
      writeFileSync(config, JSON.stringify({ url: origin, token }), { mode: 0o600 });
      const inventory = await fetch(origin + "/api/documents", {
        method: "PUT", headers: { ...deviceHeaders, "content-type": "application/json" },
        body: JSON.stringify({ documents: [{
          id: doc, name: "Paired fixture", parent: "", type: "notebook", pages: [{ id: page }, { id: nearby }],
        }] }),
      });
      expect(inventory.status).toBe(200);
      await inventory.arrayBuffer();
      const blank = RmDocument.empty(startingAuthor).serialize();
      const base = edit(blank, 10, startingAuthor);
      const otherBytes = edit(blank, 97, startingAuthor);
      for (const [pageId, bytes] of [[page, base], [nearby, otherBytes]] as const) {
        await writeWeft(pageId, bytes, "");
        writeFileSync(nativePage(pageId), bytes);
      }
      const index = join(native, ".tree");
      const metadata = join(native, doc + ".metadata");
      writeFileSync(index, "untouched index");
      const metadataBytes = JSON.stringify({ type: "DocumentType", parent: "", visibleName: "Fixture", deleted: false });
      const content = join(native, doc + ".content");
      const contentBytes = JSON.stringify({ fileType: "notebook", formatVersion: 2, cPages: {
        pages: [{ id: page, idx: { value: "a" } }, { id: nearby, idx: { value: "b" } }],
      } });
      writeFileSync(metadata, metadataBytes);
      writeFileSync(content, contentBytes);

      expect(await runCli("--enroll")).toEqual({ exit: 0, receipt: { status: "enrolled", sha256: hash(base) } });

      const fromStock = edit(base, 20, stockAuthor, true);
      writeFileSync(nativePage(page), fromStock);
      expect(await runCli()).toEqual({ exit: 0, receipt: { status: "exchanged", sha256: hash(fromStock) } });
      const afterStock = await readRelay(page);
      expect(afterStock.bytes).toEqual(Buffer.from(fromStock));
      expect(readFileSync(nativePage(page))).toEqual(Buffer.from(fromStock));

      const fromWeft = edit(fromStock, 30, weftAuthor);
      await writeWeft(page, fromWeft, afterStock.revision);
      expect(await runCli()).toEqual({ exit: 0, receipt: { status: "exchanged", sha256: hash(fromWeft) } });
      expect((await readRelay(page)).bytes).toEqual(Buffer.from(fromWeft));
      expect(readFileSync(nativePage(page))).toEqual(Buffer.from(fromWeft));
      expect(await runCli()).toEqual({ exit: 0, receipt: { status: "current", sha256: hash(fromWeft) } });

      // Both writers fork the same saved page and independently append to its
      // same layer. Keep the two original versions when the origins disagree.
      const conflictedStock = edit(fromWeft, 40, stockAuthor);
      const conflictedWeft = edit(fromWeft, 50, weftAuthor);
      writeFileSync(nativePage(page), conflictedStock);
      await writeWeft(page, conflictedWeft, (await readRelay(page)).revision);
      const held = await runCli();
      expect(held.exit).toBe(1);
      expect(held.receipt.status).toBe("held");
      expect(readFileSync(nativePage(page))).toEqual(Buffer.from(conflictedStock));
      expect((await readRelay(page)).bytes).toEqual(Buffer.from(conflictedWeft));
      const output = join(root, "versions");
      expect(await runCli("--export-conflicts", output)).toEqual({
        exit: 0, receipt: { status: "exported", directory: output, conflicts: 1, interrupted: 0 },
      });
      const report = JSON.parse(readFileSync(join(output, "versions.json"), "utf8"));
      expect(report).toMatchObject({
        page: doc + "/" + page,
        versions: [{ base: hash(fromWeft), stock: hash(conflictedStock), remote: hash(conflictedWeft) }],
      });
      for (const bytes of [fromWeft, conflictedStock, conflictedWeft]) {
        expect(readFileSync(join(output, hash(bytes) + ".rm"))).toEqual(Buffer.from(bytes));
      }

      expect(readFileSync(nativePage(nearby))).toEqual(Buffer.from(otherBytes));
      expect((await readRelay(nearby)).bytes).toEqual(Buffer.from(otherBytes));
      expect(readFileSync(index, "utf8")).toBe("untouched index");
      expect(readFileSync(metadata, "utf8")).toBe(metadataBytes);
      expect(readFileSync(content, "utf8")).toBe(contentBytes);
    } finally {
      relay.stop();
      (relay.store as unknown as { db: Database }).db.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 25_000,
);
