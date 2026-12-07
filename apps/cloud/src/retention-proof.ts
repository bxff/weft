import { closeSync, openSync, readSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { CloudStore } from "./store";

export const RETENTION_WINDOW_MS = 50 * 24 * 60 * 60 * 1000;

export type RetentionDocument = {
  id: string;
  type?: string;
  parent?: string;
  deleted?: boolean;
  pdfPageMapVerified?: boolean;
  pages?: { id: string; fileIndex?: number; lastModified?: number }[];
};

export function canRestorePdfPages(archived: RetentionDocument, current: RetentionDocument): boolean {
  if (!archived.pages || !current.pages) return false;
  const archivedIds = new Set(archived.pages.map(page => page.id));
  const retained = [];
  for (const page of current.pages) {
    if (archivedIds.has(page.id)) retained.push(page);
    // Only a verified PDF map distinguishes a new note sheet from a PDF page.
    else if (archived.pdfPageMapVerified !== true || current.pdfPageMapVerified !== true || Object.hasOwn(page, "fileIndex")) return false;
  }
  const mapping = ({ lastModified, ...page }: NonNullable<RetentionDocument["pages"]>[number]) => page;
  return isDeepStrictEqual(archived.pages.map(mapping), retained.map(mapping));
}

function digest(value: unknown): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

export function retentionCatalogue(store: CloudStore, user: string) {
  const { documents } = JSON.parse(store.visibleDocuments(user)) as { documents: RetentionDocument[] };
  const byId = new Map(documents.map(doc => [doc.id, doc]));
  return documents.filter(doc => {
    if (doc.type !== "notebook" && doc.type !== "pdf") return false;
    const visited = new Set<string>();
    for (let row: RetentionDocument | undefined = doc; row; row = row.parent ? byId.get(row.parent) : undefined) {
      if (row.deleted || row.parent === "trash" || visited.has(row.id)) return false;
      visited.add(row.id);
    }
    return true;
  });
}

function sourceDigest(ref: NonNullable<ReturnType<CloudStore["getFileRef"]>>) {
  const hasher = new Bun.CryptoHasher("sha256");
  let size = 0;
  const fd = openSync(ref.path, "r");
  try {
    const buffer = new Uint8Array(128 * 1024);
    for (let read; (read = readSync(fd, buffer)) > 0;) {
      size += read;
      hasher.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  const sha = hasher.digest("hex");
  if (size !== ref.size || sha !== ref.etag.replace(/^"|"$/g, "")) throw new Error("Source integrity mismatch");
  return sha;
}

export type RetentionSyncProof = {
  pages: { id: string; sha256: string | null; assets: { name: string; sha256: string }[] }[];
  sourceSha256: string | null;
  openedAt: number | null;
  pendingEdits: false;
};

export function retentionProof(store: CloudStore, user: string, doc: RetentionDocument, sources: number,
  { verifySource = true } = {}) {
  if (!doc.pages?.length || new Set(doc.pages.map(page => page.id)).size !== doc.pages.length) return null;
  const ref = store.getFileRef(user, doc.id);
  const expectsSource = doc.type !== "notebook" || sources > 0;
  if (expectsSource && (!ref || ref.size <= 0 || ref.size !== sources)) return null;
  const source = ref ? (verifySource ? sourceDigest(ref) : ref.etag.replace(/^"|"$/g, "")) : null;
  const pages = [];
  for (const page of doc.pages) {
    const body = store.readRecoveryPage(user, doc.id, page.id, null, null, { omitNativeBytes: true })?.body;
    if (body?.missingAssets.length) return null;
    const required = new Map(body?.assets.map(asset => [asset.name, asset.sha256]));
    const assets: [string, string][] = [], assetMetadata = [];
    for (const asset of store.retainedAssets(user, doc.id, page.id)) {
      if (required.has(asset.name) && asset.sha256 !== required.get(asset.name)) throw new Error("Page asset integrity mismatch");
      assets.push([asset.name, asset.sha256]);
      assetMetadata.push(asset.metadata);
    }
    if (!body && assets.length) return null;
    pages.push({
      page: page.id, native: body?.nativeSha256 ?? null, assets,
      editable: [body?.revision, body?.overlay, assetMetadata],
    });
  }
  // Tablet receipt binds exactly the native bytes and all captured assets.
  // The independently restored relay copy must also match the editable overlay and history.
  const native = digest([doc.type, doc.pages, source, pages.map(page => [page.native, page.assets])]);
  const editable = digest([native, ref?.mime, pages.map(page => page.editable)]);
  return {
    native, editable, sourceSha256: source,
    pages: pages.map(page => ({
      id: page.page, sha256: page.native,
      assets: page.assets.map(([name, sha256]) => ({ name, sha256 })),
    })),
  };
}
