// Library import creates a new native document. The comparison token binds the
// reviewed PDF bytes, the visible page catalogue and every editable page head.
import { buildTree, bytesToUuidLE, readBlocks, type Group } from "@weft/rm-format";
import type { DocumentInfo } from "@weft/sync-engine";
import type { CloudStore } from "./store";
import { inspectPdf, MAX_PDF_BYTES, MAX_PDF_PAGES, PdfInspectionError, uniquePdfMatches } from "./pdf-pages";

export class ImportError extends Error {
  constructor(message: string, readonly status = 422) { super(message); }
}

export function hash(bytes: Uint8Array | string) {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** The editor tolerates partial files; the tablet import boundary requires a
 * complete, inspectable native scene and a known resource for each placement. */
export function validateNative(bytes: Uint8Array, standalone: boolean | "ordinary-ink"): Set<string> {
  try {
    const blocks = [...readBlocks(bytes, { strictFraming: true })];
    if (standalone === "ordinary-ink") {
      const kinds = new Set<string>(blocks.map(block => block.type));
      for (const kind of ["sceneTree", "treeNode", "sceneGroupItem", "authorIds"]) {
        if (!kinds.delete(kind)) throw Error();
      }
      for (const kind of kinds) {
        if (!["migrationInfo", "sceneLineItem", "pageInfo", "sceneInfo"].includes(kind)) throw Error();
      }
    }
    const images = new Map<string, string>();
    const placements = new Set<string>();
    if (!blocks.some(b => b.type === "treeNode" || b.type === "rootText")) throw Error();
    for (const block of blocks) {
      if (block.type === "raw") throw Error();
      if (block.type === "sceneImageInfo") {
        if (block.version.current > 3 || block.extraData.length) throw Error();
        for (const { uuid, filename } of block.images) {
          if (images.has(uuid) && images.get(uuid) !== filename.value) throw Error();
          images.set(uuid, filename.value);
        }
      }
      if (block.type === "sceneImageItem" && block.deletedLength === 0) {
        if (!block.image || block.image.uuid.value.length !== 16 || block.version.current > 2 ||
            block.extraData.length || block.extraValueData.length) throw Error();
        placements.add(bytesToUuidLE(block.image.uuid.value));
      }
    }
    if (standalone && (images.size || placements.size)) {
      throw new ImportError("This .rm page refers to image sidecars. Import a standalone page with no images.");
    }
    for (const uuid of placements) if (!images.has(uuid)) throw Error();
    // Prove the layer graph is traversable before passing it to xochitl or
    // a renderer. A repeated live group would recurse or multiply subtrees.
    const visited = new Set<Group>();
    const pending = [{ group: buildTree(blocks).root, depth: 0 }];
    while (pending.length) {
      const { group, depth } = pending.pop()!;
      if (visited.has(group) || depth > 128) throw Error();
      visited.add(group);
      for (const [, item] of group.children.entries()) {
        if (item.kind === "group") pending.push({ group: item, depth: depth + 1 });
      }
    }
    return new Set(images.values());
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new ImportError("The native page is incomplete or uses an unsupported .rm v6 block.");
  }
}

type Orientation = "landscape" | "portrait";
type PdfZoom = NonNullable<DocumentInfo["zoom"]> & { orientation?: Orientation };
type PdfBook = Omit<DocumentInfo, "zoom"> & {
  deleted?: boolean; pdfPageMapVerified?: boolean; zoom?: PdfZoom; orientation?: Orientation;
};
const validOrientation = (value: unknown) => value === undefined || value === "landscape" || value === "portrait";

export function validateImportParent(store: CloudStore, user: string, parent: string) {
  if (parent === "") return;
  const docs = JSON.parse(store.getDocuments(user)).documents as DocumentInfo[];
  const folders = new Map(docs.filter(d => d?.type === "folder").map(d => [d.id, d]));
  const seen = new Set<string>();
  for (let id = parent; id !== ""; ) {
    const folder = folders.get(id) as (DocumentInfo & { deleted?: boolean }) | undefined;
    if (!folder || folder.deleted || id === "trash" || seen.has(id) ||
        (folder.parent != null && typeof folder.parent !== "string")) {
      throw new ImportError("The destination folder has moved or is unavailable. Reopen the library.", 409);
    }
    seen.add(id);
    id = folder.parent ?? "";
  }
}

function sourceBook(store: CloudStore, user: string, id: string) {
  const book = (JSON.parse(store.getDocuments(user)).documents as PdfBook[])
    .find(book => book?.id === id);
  if (!book || book.type !== "pdf" || book.deleted || book.parent === "trash") {
    throw new ImportError("Choose a PDF in your library.", 404);
  }
  validateImportParent(store, user, book.parent ?? "");
  if (store.isDocExcluded(user, id)) throw new ImportError("This PDF is excluded from sync.", 403);
  if (book.pdfPageMapVerified !== true) {
    throw new ImportError("Sync the original PDF with the updated tablet companion to verify its page order.", 409);
  }
  if (!Array.isArray(book.pages) || !book.pages.length || book.pages.length > MAX_PDF_PAGES ||
      book.pages.some(p => !p || typeof p.id !== "string" || !p.id || p.id.length > 128) ||
      new Set(book.pages.map(p => p.id)).size !== book.pages.length) {
    throw new ImportError("The PDF page list is incomplete or unsupported.", 409);
  }
  if (!validOrientation(book.orientation)) throw new ImportError("Unsupported native PDF orientation.", 409);
  if (book.zoom != null) {
    const { mode, scale, centerX, centerY, pageWidth, pageHeight } = book.zoom;
    if (!validOrientation(book.zoom.orientation) || typeof mode !== "string" || !mode.length || mode.length > 64 ||
        ![scale, centerX, centerY, pageWidth, pageHeight].every(Number.isFinite) ||
        scale <= 0 || pageWidth <= 0 || pageHeight <= 0) {
      throw new ImportError("The PDF has unsupported page geometry.", 409);
    }
  }
  return { ...book, parent: book.parent ?? "" };
}

export interface ImportPage { native: Uint8Array; overlay?: string; assets?: { name: string; bytes: Uint8Array }[] }
export interface DocumentImport {
  key: string; digest: string; name: string; parent: string; pageCount: number;
  pdf?: { bytes: Uint8Array; sha256: string; zoom?: PdfZoom; orientation?: Orientation };
  prepare: () => (index: number) => ImportPage | undefined;
}

function copyPage(store: CloudStore, user: string, doc: string, page: string): ImportPage {
  const state = store.readRecoveryPage(user, doc, page, null, null)?.body;
  if (!state?.nativeBase64 || state.missingAssets.length) {
    throw new ImportError("Page data or a referenced image has not synced. Skip the page or sync it first.", 409);
  }
  const native = Buffer.from(state.nativeBase64, "base64");
  const registry = validateNative(native, false);
  const assets = store.importPageAssets(user, doc, page, registry);
  if (!Array.isArray(state.overlay?.shapes) || state.overlay.shapes.some(s =>
      !["text", "geo", "arrow", "line", "draw-native"].includes(s.kind))) {
    throw new ImportError("This page contains unsupported editable shapes. Skip it or keep reviewing the original.", 409);
  }
  return { native, assets, ...(state.overlay.shapes.length || state.overlay.tombstones
    ? { overlay: JSON.stringify(state.overlay) } : {}) };
}

export async function inspectImportPdf(bytes: Uint8Array) {
  try { return await inspectPdf(bytes); }
  catch (error) {
    if (error instanceof PdfInspectionError) throw new ImportError(error.message, error.status);
    throw error;
  }
}

export function revisionKey(source: string, token: string, choices: unknown, name: string) {
  return "revision:" + hash(JSON.stringify([source, token, choices, name]));
}

export async function preparePdfRevision(store: CloudStore, user: string, id: string, bytes: Uint8Array) {
  const digest = hash(bytes);
  sourceBook(store, user, id);
  const ref = store.getFileRef(user, id);
  if (!ref) throw new ImportError("The original PDF source has not synced. Open it on the tablet and try again.", 409);
  if (ref.size > MAX_PDF_BYTES) throw new ImportError("The original PDF exceeds the import limit.", 413);
  const originalHash = ref.etag;
  const original = store.getFile(user, id);
  if (!original || hash(original) !== ref.etag) throw new ImportError("The original PDF source changed. Try again.", 409);
  const oldPages = await inspectImportPdf(original);
  const newPages = await inspectImportPdf(bytes);
  const exact = uniquePdfMatches(oldPages, newPages);
  function preview() {
    const book = sourceBook(store, user, id);
    if (store.getFileRef(user, id)?.etag !== originalHash) throw new ImportError("The original PDF source changed. Preview again.", 409);
    const oldIndices = book.pages.map(({ fileIndex }) => typeof fileIndex === "number" && Number.isInteger(fileIndex) &&
      fileIndex >= 0 && fileIndex < oldPages.length ? fileIndex : null);
    const used = new Set<number>();
    const repeated = new Set<number>();
    for (const index of oldIndices) if (index !== null) {
      if (used.has(index)) repeated.add(index);
      used.add(index);
    }
    const heads = book.pages.map(p => store.importPageHead(user, id, p.id));
    const unavailable = heads.map(head => head.native === null);
    const pageIds = book.pages.map(p => p.id);
    const matches = oldIndices.map((index, i) =>
      index === null || repeated.has(index) || unavailable[i] ? null : exact[index] ?? null);
    const token = hash(JSON.stringify(["pdf-revision-1", user, id, originalHash, digest,
      book.parent, book.zoom ?? null, book.orientation ?? "portrait", pageIds, oldIndices, matches, heads]));
    return { token, matches, oldIndices, oldSourceSha256: originalHash, pageIds, pageCount: newPages.length, unavailable };
  }
  function apply(token: string, choices: unknown, name: string): DocumentImport {
    const book = sourceBook(store, user, id);
    return {
      key: revisionKey(id, token, choices, name), digest,
      name, parent: book.parent, pageCount: newPages.length,
      pdf: { bytes, sha256: digest, ...(book.zoom && { zoom: book.zoom }),
        ...(book.orientation && { orientation: book.orientation }) },
      prepare: () => {
        const reviewed = preview();
        if (reviewed.token !== token) throw new ImportError("The source pages changed. Preview again.", 409);
        if (!Array.isArray(choices) || choices.length !== reviewed.pageIds.length) {
          throw new ImportError("Choose a destination or skip for every old page.");
        }
        const byTarget = new Map<number, number>();
        for (const [i, target] of choices.entries()) {
          if (target === null) continue;
          if (!Number.isInteger(target) || target < 0 || target >= reviewed.pageCount || byTarget.has(target) ||
              reviewed.unavailable[i] || (reviewed.matches[i] !== null && reviewed.matches[i] !== target)) {
            throw new ImportError("A page destination is unavailable, repeated or outside the reviewed PDF.");
          }
          byTarget.set(target, i);
        }
        return index => {
          const from = byTarget.get(index);
          if (from === undefined) return undefined;
          try {
            return copyPage(store, user, id, reviewed.pageIds[from]!);
          } catch (error) {
            const detail = error instanceof ImportError ? error.message : "The native checkpoint could not be read. Sync it or skip this page.";
            throw new ImportError(`Original page ${from + 1}: ${detail}`, error instanceof ImportError ? error.status : 409);
          }
        };
      },
    };
  }
  return { preview, apply };
}
