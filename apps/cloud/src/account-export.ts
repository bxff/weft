// Stream a POSIX ustar archive, at most one encrypted revision resident.
// Generated entry paths never include user-controlled IDs or filenames.
import type { CloudStore } from "./store";

async function* tarEntry(
  path: string, bytes: Uint8Array, open: () => void,
): AsyncGenerator<Uint8Array> {
  open();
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

export function streamNotebookExport(live: CloudStore, user: string, finish: () => void): ReadableStream<Uint8Array> {
  const snapshot = live.openAccountExportSnapshot();
  let ended = false;
  const open = () => {
    // The fence must be checked off the snapshot, where new closures are visible.
    if (ended || live.isAccountFenced(user)) throw new Error("Account closed during export");
  };
  const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v, null, 2));
  async function* entries() {
    const window = snapshot.revisions.exportWindow(user);
    const returning = window.filter(row => row[3] !== 'tablet').length;
    yield* tarEntry("about.json", json({
      format: "weft-notebooks-v1", exportedAt: new Date().toISOString(),
      scope: "Encrypted notebook revision history at download start. Your notebook keys are required to read it.",
      ...(window.length && { coverage: `The relay reports ${window.length - returning} tablet-only notebooks with no uploads and ${returning} unfinished syncs. Check the tablet before relying on this export.` }),
      integrity: "If complete.json is missing, this download is incomplete. Request a new export.",
    }), open);
    // Required by the v1 archive format. The catalogue is itself encrypted.
    yield* tarEntry("documents.json", json({ documents: [], ...(window.length && { window }) }), open);
    let sequence = 0;
    for (const { bytes, ...header } of snapshot.revisions.export(user, live.recovery)) {
      open();
      const path = "encrypted/" + sequence++;
      yield* tarEntry(path + "/revision.json", json(header), open);
      yield* tarEntry(path + "/content", bytes, open);
    }
    const end: Uint8Array[] = [];
    for await (const part of tarEntry("complete.json", json({ complete: true }), open)) end.push(part);
    open();
    yield Buffer.concat([...end, Buffer.alloc(1024)]);
  }
  const generator = entries();
  const deadline = Date.now() + 15 * 60_000;
  let guard: ReturnType<typeof setInterval> | undefined;
  const close = () => {
    if (ended) return;
    ended = true;
    clearInterval(guard);
    try { snapshot.close(); } finally { finish(); }
  };
  return new ReadableStream({
    start(controller) {
      // A stalled client must not pin old WAL pages indefinitely, even if
      // the HTTP layer hasn't yet canceled its response body.
      guard = setInterval(() => {
        try {
          if (Date.now() < deadline && !live.isAccountFenced(user) && snapshot.canContinue()) return;
        } catch { /* release the snapshot if the backing volume is unavailable */ }
        controller.error(new Error("Export snapshot expired; request a new export"));
        close();
        void generator.return(undefined).catch(() => {});
      }, 1_000);
      guard.unref?.();
    },
    async pull(controller) {
      try {
        const { done, value } = await generator.next();
        if (ended) return;
        if (!done) { open(); controller.enqueue(value); }
        else { close(); controller.close(); }
      } catch (error) {
        if (ended) return;
        close();
        throw error;
      }
    },
    async cancel() {
      close();
      await generator.return(undefined);
    },
  }, { highWaterMark: 0 });
}
