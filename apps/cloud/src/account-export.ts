// Stream a POSIX ustar archive, one bounded page at a time.
// Generated entry paths never include user-controlled IDs or filenames.
import { legacyPage } from "./legacy-read";
import { exportPacks } from "./packs";
import type { CloudStore } from "./store";

async function* tarEntry(
  path: string, bytes: Uint8Array, open: () => void,
): AsyncGenerator<Uint8Array> {
  open();
  if (path.length > 100 || !/^[a-zA-Z0-9_./-]+$/.test(path) || path.startsWith("/") || path.includes("..")) throw Error("Invalid export path");
  const size = bytes.length;
  const header = Buffer.alloc(512);
  header.write(path, 0, 100, "ascii");
  header.write("0000600\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  if (size > 0o77777777777) throw new Error("Source is too large for this archive format");
  header.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header.fill(32, 148, 156);
  header[156] = 48;
  header.write("ustar\0" + "00", 257, "ascii");
  const sum = header.reduce((total, value) => total + value, 0);
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  yield header;
  open();
  yield bytes;
  if (size % 512) yield new Uint8Array(512 - size % 512);
}

export async function streamNotebookExport(live: CloudStore, user: string, finish: () => void) {
  const snapshot = await live.sql.reserve();
  let ended = false;
  let guard: ReturnType<typeof setInterval> | undefined;
  const close = async () => {
    if (ended) return;
    ended = true;
    clearInterval(guard);
    try { await snapshot`ROLLBACK`; }
    finally { snapshot.release(); finish(); }
  };
  let lsn: string;
  try {
    await snapshot`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    // Pin the snapshot before handing the response to the HTTP layer.
    lsn = (await snapshot`SELECT pg_current_wal_lsn()::text AS start FROM config WHERE key='schema'`)[0].start;
    if (await live.isAccountFenced(user)) throw Error("Account closed during export");
  } catch (error) { await close(); throw error; }

  const open = () => { if (ended) throw Error("Account export closed"); };
  const json = (v: unknown) => Buffer.from(JSON.stringify(v, null, 2));
  async function* entries() {
    const window = await snapshot`SELECT root,library,anchor,
      CASE WHEN state!='returning' THEN 'tablet' WHEN initial THEN 'initial' ELSE 'returning' END
      FROM sync_window WHERE user_id=${user} AND (state='returning' OR (state!='online' AND initial))
      ORDER BY library LIMIT 8193`.values();
    const legacyPending = await snapshot`SELECT root,library,anchor FROM legacy_activity
      WHERE user_id=${user} AND pending ORDER BY library LIMIT 8193`;
    if (window.length > 8192 || legacyPending.length > 8192) throw Error("Too many incomplete notebooks to describe");
    const returning = window.filter((row: string[]) => row[3] !== "tablet").length;
    yield* tarEntry("about.json", json({
      format: "weft-notebooks-v3", exportedAt: new Date().toISOString(),
      scope: "Encrypted saves, resources and retained originals at download start. Your library keys are required to read them.",
      ...(window.length && { coverage: `The relay reports ${window.length - returning} tablet-only notebooks with no uploads and ${returning} unfinished syncs. Check the tablet before relying on this export.` }),
      integrity: "If complete.json is missing, this download is incomplete. Request a new export.",
    }), open);
    yield* tarEntry("documents.json", json({ documents: [], ...(window.length && { window }), ...(legacyPending.length && { legacyPending }) }), open);
    let after: string | null = null;
    let sequence = 0;
    do {
      const page = await legacyPage(snapshot, user, after);
      for (const { bytes, seq, ...header } of page.rows) {
        const path = "encrypted/" + sequence++;
        yield* tarEntry(path + "/revision.json", json(header), open);
        yield* tarEntry(path + "/content", bytes, open);
      }
      after = page.next;
    } while (after);
    for await (const { path, bytes } of exportPacks(snapshot, user)) yield* tarEntry(path, bytes, open);
    const end: Uint8Array[] = [];
    for await (const part of tarEntry("complete.json", json({ complete: true }), open)) end.push(part);
    open();
    yield Buffer.concat([...end, Buffer.alloc(1024)]);
  }
  const generator = entries();
  const deadline = Date.now() + 15 * 60_000;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let busy = false;
      guard = setInterval(async () => {
        if (busy || ended) return;
        busy = true;
        try {
          // Check independently of the snapshot. Limit bloat from slow readers.
          const [status] = await live.sql.begin(async tx =>
            tx`SELECT pg_wal_lsn_diff(pg_current_wal_lsn(),${lsn}::pg_lsn)<134217728 AS ok`);
          if (Date.now() < deadline && status.ok && !await live.isAccountFenced(user)) return;
        } catch { /* A missing live store cannot authorize more data. */ }
        finally { busy = false; }
        if (ended) return;
        controller.error(new Error("Export snapshot expired; request a new export"));
        await close().catch(() => {});
        await generator.return(undefined).catch(() => {});
      }, 1_000);
      guard.unref?.();
    },
    async pull(controller) {
      try {
        const { done, value } = await generator.next();
        if (ended) return;
        if (done) { await close(); controller.close(); return; }
        if (await live.isAccountFenced(user)) throw Error("Account closed during export");
        open();
        controller.enqueue(value);
      } catch (error) {
        if (ended) return;
        await close();
        throw error;
      }
    },
    async cancel() {
      await close();
      await generator.return(undefined);
    },
  }, { highWaterMark: 0 });
}
