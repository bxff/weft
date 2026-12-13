// Stream a POSIX ustar archive, at most one notebook page or resource resident.
// Generated entry paths never include user-controlled IDs or filenames.
import type { CloudStore } from "./store";

async function* tarEntry(
  path: string, bytes: Uint8Array | Blob, open: () => void, expectedHash?: string,
): AsyncGenerator<Uint8Array> {
  open();
  const size = bytes instanceof Uint8Array ? bytes.length : bytes.size;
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
  if (bytes instanceof Uint8Array) {
    open();
    yield bytes;
  } else {
    const hash = expectedHash ? new Bun.CryptoHasher("sha256") : null;
    let emitted = 0;
    const reader = bytes.stream().getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        open();
        hash?.update(value);
        emitted += value.byteLength;
        if (emitted > size) throw new Error("Archived file grew during download");
        yield value;
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    if (emitted !== size || (hash && hash.digest("hex") !== expectedHash)) {
      throw new Error("Archived file changed during download");
    }
  }
  if (size % 512) yield new Uint8Array(512 - size % 512);
}

interface ExportDocument {
  id: string;
  parent?: string;
  deleted?: boolean;
  pages?: { id: string }[];
}

function visibleLibrary(store: CloudStore, user: string): ExportDocument[] {
  if (store.encrypted?.only) return [];
  const { documents } = JSON.parse(store.visibleDocuments(user)) as { documents: ExportDocument[] };
  const parents = new Map(documents.map(doc => [doc.id, doc]));
  const unavailable = store.retentionStates(user);
  return documents.filter(doc => {
    if (Object.hasOwn(unavailable, doc.id)) return false;
    const seen = new Set<string>();
    let current: ExportDocument | undefined = doc;
    while (current) {
      if (current.deleted || current.parent === "trash" || seen.has(current.id)) return false;
      seen.add(current.id);
      current = current.parent ? parents.get(current.parent) : undefined;
    }
    return true;
  });
}

function* libraryPages(documents: ExportDocument[]) {
  for (const doc of documents) {
    for (const page of doc.pages ?? []) yield { doc: doc.id, page: page.id };
  }
}

/** Inspect one page at a time. Native bytes must be decoded to find image
 * references, but no image blobs, exports or archive bytes are kept here. */
export async function accountExportHasMissingImages(store: CloudStore, user: string, signal: AbortSignal) {
  for (const { doc, page } of libraryPages(visibleLibrary(store, user))) {
    signal.throwIfAborted();
    if (store.isAccountFenced(user)) throw new Error("Account closed during export");
    const recovery = store.readRecoveryPage(user, doc, page, null, null, { assetPresenceOnly: true })?.body;
    if (recovery?.missingAssets.length) return true;
    await Bun.sleep(0); // yield between pages; unrelated relay requests can progress
  }
  return false;
}

export function streamNotebookExport(live: CloudStore, user: string, finish: () => void): ReadableStream<Uint8Array> {
  const snapshot = live.openAccountExportSnapshot();
  const { reader: store } = snapshot;
  let ended = false;
  const open = () => {
    // The fence must be checked off the snapshot, where new closures are visible.
    if (ended || live.isAccountFenced(user)) throw new Error("Account closed during export");
  };
  const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v, null, 2));
  async function* entries() {
    yield* tarEntry("about.json", json({
      format: "weft-notebooks-v1", exportedAt: new Date().toISOString(),
      scope: "Visible synced library and account templates at download start. Excludes trashed, deleted, excluded, tablet-only and retained orphaned content, login data, and ordinary history. Encrypted libraries include their sealed revision history.",
      integrity: "If complete.json is missing, this download is incomplete. Request a new export.",
    }), open);
    const documents = visibleLibrary(store, user);
    const documentIds = new Set(documents.map(({ id }) => id));
    yield* tarEntry("documents.json", json({ documents }), open);
    let i = 0;
    for (const { doc, page } of libraryPages(documents)) {
      open();
      const path = "pages/" + i++;
      const recovery = store.readRecoveryPage(user, doc, page, null, null)?.body;
      if (recovery?.missingAssets.length) throw new Error("A referenced notebook image is missing");
      // Account storage may hold uploads that were never placed on this page,
      // or bytes once referenced by an image that has since been removed.
      const assets = recovery?.assets ?? [];
      const { nativeBase64, ...pageState } = recovery ?? {};
      yield* tarEntry(path + "/page.json", json({
        doc, page, assetFiles: assets.map(({ name }) => name), ...pageState,
        overlay: recovery?.overlay ?? JSON.parse(store.getOverlay(user, doc, page) ?? '{"shapes":[]}'),
      }), open);
      if (nativeBase64) yield* tarEntry(path + "/native.rm", Buffer.from(nativeBase64, "base64"), open);
      for (const [index, { name, sha256 }] of assets.entries()) {
        const bytes = store.getAsset(user, doc, page, name);
        if (!bytes || new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== sha256) {
          throw new Error("A notebook asset changed during export");
        }
        yield* tarEntry(path + "/assets/" + index, bytes, open);
      }
    }
    const sources = store.encrypted?.only ? [] : store.residentSources(user).filter(id => documentIds.has(id));
    for (const [i, doc] of sources.entries()) {
      open();
      const ref = store.getFileRef(user, doc);
      if (!ref) throw new Error("A source file changed during export");
      const path = "sources/" + i;
      yield* tarEntry(path + "/source.json", json({ doc, mime: ref.mime }), open);
      yield* tarEntry(path + "/content", Bun.file(ref.path), open, ref.etag.replace(/^"|"$/g, ""));
    }
    const templates = store.encrypted?.only ? [] : store.accountExportTemplates(user);
    for (const [i, template] of templates.entries()) {
      open();
      const bytes = store.getTemplate(user, template.name);
      if (!bytes) throw new Error("A template changed during export");
      yield* tarEntry("templates/" + i + "/template.json", json(template), open);
      yield* tarEntry("templates/" + i + "/content", bytes.bytes, open);
    }
    let sequence = 0;
    for (const { bytes, ...header } of store.encrypted?.export(user) ?? []) {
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
