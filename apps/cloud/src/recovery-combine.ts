import { RmDocument, writeBlocks } from "@weft/rm-format";
import { decodeSnapshot, deviceLinesReproduced, mergeForSnapshot, type DocumentInfo, type OverlayDocument } from "@weft/sync-engine";
import { hash, ImportError, validateNative, type ImportPage } from "./document-import";
import { stagedInkAdditions } from "./native-branch";
import { parseRecoveryImport } from "./recovery-import";
import type { CloudStore } from "./store";

function combineInk(current: ImportPage, saved: ImportPage): Uint8Array | null {
  if (current.overlay || saved.overlay || current.assets?.length || saved.assets?.length) return null;
  const head = RmDocument.parse(current.native);
  const incoming = RmDocument.parse(saved.native);
  // The ink diff covers decoded strokes. Keep both full pages when native
  // text or line extensions would need their own preservation proof.
  const lineVersions = new Set<string>();
  for (const block of [...head.blocks, ...incoming.blocks]) {
    if (block.type === "rootText") return null;
    if (block.type !== "sceneLineItem") continue;
    if (block.extraData.length || block.extraValueData.length) return null;
    lineVersions.add(`${block.version.min}:${block.version.current}`);
  }
  if (lineVersions.size !== 1) return null;
  const structure = (page: RmDocument) => writeBlocks(page.blocks.filter(block =>
    block.type !== "authorIds" && block.type !== "pageInfo" && block.type !== "sceneLineItem"));
  if (Buffer.compare(structure(head), structure(incoming))) return null;
  try {
    const merged = mergeForSnapshot(current.native, saved.native, "never");
    return stagedInkAdditions(current.native, merged, head) &&
      deviceLinesReproduced(current.native, merged) &&
      deviceLinesReproduced(saved.native, merged) &&
      RmDocument.parse(merged).blocks.every(block => block.type !== "sceneLineItem" ||
        (!block.extraData.length && !block.extraValueData.length &&
          lineVersions.has(`${block.version.min}:${block.version.current}`))) ? merged : null;
  } catch {
    return null;
  }
}

function editableOverlay(overlay: OverlayDocument) {
  if (!Array.isArray(overlay.shapes) || overlay.shapes.some(shape =>
    !["text", "geo", "arrow", "line", "draw-native"].includes(shape.kind))) {
    throw new ImportError("This version contains unsupported browser shapes. Download the draft to keep a copy.", 409);
  }
  return overlay.shapes.length || overlay.tombstones ? { overlay: JSON.stringify(overlay) } : {};
}

type Draft = NonNullable<ReturnType<CloudStore["readLegacySnapshotRecovery"]>>;

export function combineRecoveryDraft(store: CloudStore, user: string, id: string, draft: Draft, expected: string,
  check: Parameters<CloudStore["importDocument"]>[2]) {
  const catalogue = JSON.parse(store.getDocuments(user)) as { documents: DocumentInfo[] };
  const digest = hash(JSON.stringify([draft.sha256, expected]));
  const key = `combine:${id}:${digest}`;
  const prior = store.importedDocument(user, key, digest);
  if (prior) {
    const copy = catalogue.documents.find(entry => entry.id === prior);
    if (!copy) throw new ImportError("The combined notebook was deleted.", 409);
    return { id: prior, created: false, pages: copy.pages.length };
  }
  const document = catalogue.documents.find(entry => entry.id === draft.doc);
  const page = document?.pages.find(entry => entry.id === draft.page);
  if (document?.type !== "notebook" || !page || (page.template && page.template !== "Blank")) {
    throw new ImportError("Combine is available for pages in blank notebooks.", 409);
  }
  const state = store.readRecoveryPage(user, draft.doc, draft.page, null, null);
  const live = state?.body;
  if (!live?.nativeBase64 || live.missingAssets.length || state?.etag !== expected) {
    throw new ImportError("The current page changed or has files still syncing. Close and reopen Saved drafts to review it again.", 409);
  }
  const native = Buffer.from(live.nativeBase64, "base64");
  const assets = store.importPageAssets(user, draft.doc, draft.page, validateNative(native, false));
  const expectedAssets = new Map(live.assets.map(asset => [asset.name, asset.sha256]));
  if (assets.some(asset => expectedAssets.get(asset.name) !== hash(asset.bytes))) {
    throw new ImportError("The current images changed. Close and reopen Saved drafts to review them again.", 409);
  }
  const current = { native, assets, ...editableOverlay(live.overlay) };
  let saved: ImportPage;
  try {
    if (draft.reason === "stock-notebook") {
      const bundle = parseRecoveryImport(JSON.parse(new TextDecoder().decode(draft.bytes)));
      const version = bundle.pages.find(entry => entry.id === draft.page);
      if (!version) throw new ImportError("This notebook copy doesn’t contain the selected page.", 409);
      validateNative(version.native, false);
      saved = { native: version.native, assets: version.assets, ...editableOverlay(version.overlay) };
    } else {
      const version = decodeSnapshot(draft.bytes);
      validateNative(version.rm, true);
      saved = { native: version.rm, ...editableOverlay(version.overlay) };
    }
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new ImportError("This draft couldn’t be opened for combining. Download it to keep a copy.");
  }
  const merged = combineInk(current, saved);
  const pages = merged ? [{ native: merged }] : [current, saved];
  const result = store.importDocument(user, {
    name: `${(document.name || "Notebook").slice(0, 245)} (combined)`, parent: "", key, digest,
    pageCount: pages.length,
    prepare: () => {
      if (store.readRecoveryPage(user, draft.doc, draft.page, null, null, { omitNativeBytes: true })?.etag !== expected) {
        throw new ImportError("The current page changed. Close and reopen Saved drafts to review it again.", 409);
      }
      return index => pages[index];
    },
  }, check);
  return { ...result, pages: pages.length };
}
