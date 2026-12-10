/**
 * Cloud store: SQLite, per-user namespaces, CAS revisions identical to
 * rmsyncd (sha256 of bytes; missing page == empty revision '').
 */

import { ImportError, validateImportParent, type DocumentImport } from "./document-import";
import { editPageText, pageText, PageTextError, parseTextPage } from "./page-text";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { canRestorePdfPages, retentionCatalogue, retentionProof, RETENTION_WINDOW_MS, type RetentionDocument, type RetentionSyncProof } from "./retention-proof";
import { SourceProofBusy, sourceStamp, sourceStampsMatch, verifySourcePressure,
  type SourcePressureResult, type SourceStamp } from "./source-pressure";
import { withFullDurability } from "./sqlite-durability";
import { hasStorageHeadroom, isStorageCapacityError, requireStorageHeadroom, StorageHeadroomError } from "./storage-headroom";
import { publishBackup, verifyAndSyncBlob } from "./backup";
import { CAPSULE_BLOB_END, CAPSULE_CHUNK, CAPSULE_HEADER, CAPSULE_ROW, RETENTION_CAPSULE_STORAGE_KEY, capsulePath, readCapsule, writeCapsule,
  type Capsule, type CapsuleFrame } from "./retention-capsule";
import { mergeNotebookCatalogue, notebookPageIds } from "./notebook-catalogue";
import { opStorageColumn, opUsageSize, packOp, readStoredOp, storedOpSelect, type OpStorageColumn, type StoredOp } from "./op-storage";
import { ensureUsageTriggers } from "./usage-triggers";
import { guardDeletionLedgerStartup, type WitnessSnapshot } from "./offline-restore-ledger";
import { drainAccountPurge, durableAccountWrite, initAccountPurge, isAccountFenced, stageAccountPurge, withAccountBlobWrite } from "./account-purge";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  fsyncSync,
  openSync,
  mkdirSync,
  lstatSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  readSync,
  writeSync,
  realpathSync,
  statSync,
  existsSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from "node:path";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import type { DuplicateRecovery, RecoveryImport } from "./recovery-import";
import { BlockType, RmDocument, RootTextAuthorConflict, RootTextIdentityConflict, RootTextWireConflict, crdtIdKey, mergeRootTextInto, verifyOpaqueRootText, writeBlocks, crdtIdEquals, type RootTextLineage, type RootTextMergeLineage } from "@weft/rm-format";
import { createNativeInkOrigin, inspectNativeInkContinuation, mergeNativeInkOrigin } from "./native-ink-origin";
import { NATIVE_INK_GRANT_MS, type NativeInkEnrollment, type NativeInkOriginState,
  type NativeInkReceipt, type NativeInkWitness } from "./native-ink-origin-protocol";
import { preservesStagedInk, readExactStagedNative, stagedInkAdditions } from "./native-branch";
import { stagedNativeInkCheckpoint } from "./native-anchored-ink";
import {
  reconstructRm,
  reconstructInkState,
  isExplicitInkRef,
  contentBeyond,
  deviceLinesReproduced,
  rekeyCloneCollisions,
  diffDocuments,
  preserveSharedInkDeletes,
  verifyRemovedInkIdentity,
  verifyRetainedInkErase,
  InkIdentityConflict,
  gateTabletInkByBase,
  SceneEraseAuthorConflict,
  deviceRemovedTombstones,
  removeInferredUndoTombstones,
  mergeForSnapshot,
  sameNonTextWire,
  mergeOverlayDocuments,
  decodeSnapshot,
  encodeSnapshot,
  decodeOp,
  encodeOp,
  foldOverlayOps,
  itemRefKey,
  RefResolver,
  type Op,
  type OpRef,
  type OpVersion,
  type DocumentInfo,
  type OverlayDocument,
  type RenderedPart,
  type SnapshotBatch,
} from "@weft/sync-engine";

/** Author naming author-table index 1 when seeding an empty reconstructed doc
 *  for the device bridge; real ink ops carry their own authors. */
const DEVICE_BRIDGE_AUTHOR = "c10d0000-0000-4000-a000-000000000001";

/** Author of the no-op marker op a revert appends. The marker advances the op
 *  head so the revert is a distinct timeline point superseding (never deleting)
 *  earlier ops; materializers filter it by op type, so only the seq advances. */
const REVERT_AUTHOR = "c10d0000-0000-4000-a000-000000000002";

const ASSET_LINEAGE_KEEP = 32;
type DeviceMetadataReport = {
  name?: string | undefined;
  parent?: string | undefined;
  templates?: Record<string, string>;
  lastModified: number;
  agreedParent?: { parent: string; sha256?: string };
  parentOffers?: { source: string; destination: string; stamp: number }[];
  notebookOrder?: { observed?: string[]; agreed?: string[]; sha256?: string; offers?: { etag: string; order: string[] }[] };
};

const pairedCatalogueId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const samePageOrder = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((id, index) => id === right[index]);
const pairedContentDigest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

type LibraryParent = { parent: string; stamp: number; ancestors: string[] };
const parentStamp = (doc: { fieldStamps?: Record<string, number>; lastModified?: unknown }): number => {
  const value = doc.fieldStamps?.parent ?? Number(doc.lastModified);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
};

function pairedNotebookOrder(doc: { type?: unknown; pages?: unknown }) {
  const ids = notebookPageIds(doc);
  if (!ids?.every(pairedCatalogueId) || (doc.pages as { deleted?: unknown }[]).some(page => page.deleted)) return null;
  return ids;
}

type AssetGeneration = { generation: number; token: string };
type AssetGenerationRecord = AssetGeneration & { fingerprint: string; root: string };
export type AssetLineageRequest = { predecessor: string | null; fingerprint: string | null; deviceToken: string };

function assetFingerprint(digests: Record<string, string>): string {
  const files = Object.keys(digests).filter(validAssetFilename).sort();
  return sha256hex(Buffer.from(JSON.stringify(files.map(file => [file, digests[file]]))));
}

/** The op-log marker a revert appends. Opaque to both materializers (unknown op
 *  type, filtered out), so it only occupies a seq. `toSeq` records the restored
 *  target. */
function revertMarkerOp(toSeq: number): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({ op: "revert-marker", toSeq }),
  );
}

export interface CloudPage {
  bytes: Uint8Array;
  revision: string;
}

export interface ChangeRow {
  seq: number;
  doc: string;
  page: string;
  revision: string;
  originClientId: string | null;
}

/** Max ops returned per opsSince() page; callers page using the head cursor. */
export const OPS_PAGE_LIMIT = 5000;

/** Recent snapshots retained per page (older pruned on each putSnapshot to
 *  bound disk/quota; leaves headroom for history/bootstrap). */
export const SNAPSHOT_KEEP = 10;

// ----- log compaction / retention -----
// Compaction folds ops <= a head H into a fresh checkpoint pinned at H, so
// reconstruct(latest snapshot + opsSince) reads a small tail, not the whole log.
// Two knobs so retention can be enabled later by config, no rewrite:
//  - RETENTION_KEEP_ALL (default true): checkpoint but never delete page_ops;
//    full history retained so history/time-travel/revert reach the oldest state.
//  - RETENTION_KEEP_RECENT_OPS: the window compact() keeps once truncation is on
//    (deletes ops strictly older than max(0, checkpointHead - window)).
// Truncation is safe: (1) a persisted per-page truncation floor
// (page_floors.floor_seq) is set atomically with the DELETE, and /ops answers
// 410 to a cursor below it so a gapped log never silently diverges; (2) compact
// pins a boundary checkpoint at the floor before deleting, keeping
// stateAt/revertTo byte-correct for every target >= floor (below refuses with
// BelowFloorError). Trigger: a per-page un-compacted op-count threshold
// (COMPACT_EVERY_N_OPS) checked in appendOps; compact() is also callable directly.
export const RETENTION_KEEP_ALL = true;

/** Ops kept behind the compaction head when truncation is enabled. Ops strictly
 *  older are eligible for deletion. Enabling truncation refuses time-travel/revert
 *  below the resulting floor (BelowFloorError / HTTP 410); at/above stays
 *  byte-identical. */
export const RETENTION_KEEP_RECENT_OPS = 2000;

/**
 * A time-travel/revert target below the page's truncation floor: the ops to
 * reconstruct it were deleted by retention, so a reconstruct would be wrong.
 * The /at and /revert routes map this to HTTP 410 { error, floorSeq }.
 */
export class BelowFloorError extends Error {
  constructor(
    readonly floorSeq: number,
    target: number,
  ) {
    super(
      `op seq ${target} is below the truncation floor ${floorSeq} (ops truncated by retention)`,
    );
  }
}

/** A shared tablet write must not guess which ink the tablet has seen. */
export class SharedTabletBaseUnavailable extends Error {}
/** The same observed native ID now names materially different ink. */
export class SharedTabletInkConflict extends Error {}

/** A known checkpoint cannot be read safely. */
export class CheckpointUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("required checkpoint is unavailable", { cause });
  }
}

/** A relay checkpoint cannot claim to have materialized opaque data. */
export class UnsupportedEraseFold extends Error {}

export class NativeBranchConflict extends Error {
  constructor(readonly reason: "native-head-changed" | "native-base-unproven" | "unsupported-native-branch" | "native-authority-changed" | "native-authority-required") {
    super(reason);
  }
}

export type NativeBranchProof = {
  head: string; baseSha256: string; deviceDigest: string;
  authority?: { expected: string; current: string };
  parents?: readonly string[];
};

/** Auto-compact a page once it has this many un-compacted ops of its own (seq >
 *  its latest snapshot's op_seq). Per-page count, independent of the store-wide
 *  page_ops autoincrement. 0 disables the auto trigger (compact() stays callable). */
export const COMPACT_EVERY_N_OPS = 1000;
const UNSUPPORTED_COMPACTION_RETRY_MS = 30_000;
const MAX_DEFERRED_COMPACTIONS = 128;

/** The device-facing revision marker. One producer: the daemon's is_op_mode()
 *  keys off the exact "ops:" prefix and the reconcile sweep compares these
 *  strings verbatim, so never inline the format. */
function opMarker(opSeq: number, snapSeq: number): string {
  return `ops:${opSeq}+${snapSeq}`;
}

function parseOpMarker(marker: string): { opSeq: number; snapSeq: number | undefined } | null {
  const match = /^ops:(\d+)(?:\+(\d+))?$/.exec(marker);
  if (!match) return null;
  const opSeq = Number(match[1]);
  const snapSeq = match[2] === undefined ? undefined : Number(match[2]);
  if (!Number.isSafeInteger(opSeq) || (snapSeq !== undefined && !Number.isSafeInteger(snapSeq))) return null;
  return { opSeq, snapSeq };
}

/** Stable ordering across equivalent restored schemas with different column order. */
function retainedFields(row: Record<string, unknown>, except?: string) {
  return Object.keys(row).filter(key => key !== except).sort().map(key => [key, row[key]]);
}

function parseTextLineage(encoded: string | null | undefined): RootTextLineage | undefined {
  if (!encoded) return;
  try {
    return JSON.parse(encoded) as RootTextLineage;
  } catch (cause) {
    throw new CheckpointUnavailableError(cause);
  }
}

function sha256hex(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

export function validAssetFilename(name: string): boolean {
  return name.trim() === name && /^[A-Za-z0-9_-]{1,64}\.(?:png|jpe?g)$/.test(name);
}

function referencedImageFiles(document: RmDocument) {
  const required = new Set<string>();
  const missingAssets = new Set<string>();
  for (const [, item] of document.tree().walk()) {
    if (item.kind !== "image") continue;
    if (item.filename) required.add(item.filename);
    else missingAssets.add("<unresolved image>");
  }
  return { required, missingAssets };
}

export interface SnapshotPublication {
  /** Old process authorities can confirm an exact receipt, never publish. */
  mayPublish?: boolean;
  /** Text protocol discriminator persisted in the receipt identity. */
  nativeTextRequired?: boolean;
  /** Full native ancestor of a recoverable ordinary browser batch. */
  ordinaryBase?: string;
  id: string;
  baseSeq: number;
}

type GuardedTextBasis = Pick<RootTextMergeLineage, "ancestor" | "publisher">;
type StaleRootText = { ancestor: RmDocument; text: RmDocument; lineage: RootTextLineage | undefined };
type CheckpointMetadata = {
  unmatchedErases?: readonly OpRef[] | undefined;
  textLineage?: RootTextLineage | undefined;
};

type StoredNativeInkOrigin = NativeInkOriginState & { textLineageDigest?: string };

function nativeInkTextLineageDigest(lineage: RootTextLineage | undefined): string {
  const projections = Object.keys(lineage ?? {}).sort().map(key =>
    [key, retainedFields({ ...lineage?.[key] })]);
  return sha256hex(Buffer.from(JSON.stringify(projections)));
}

function understoodRootText(doc: RmDocument) {
  const roots = doc.blocks.filter(block => block.type === "rootText" ||
    (block.type === "raw" && block.blockType === BlockType.RootText));
  return roots.length === 1 && roots[0]?.type === "rootText" ? roots[0] : null;
}

// Keep the guarded endpoint's error response while letting all strict
// checkpoint reads bypass ordinary snapshot publication's opaque fallback.
export class SnapshotUnavailable extends CheckpointUnavailableError {}

type SnapshotPublicationResult<T> =
  | { kind: "accepted"; seq: number; merged: boolean; duplicate: boolean }
  | { kind: "stale"; currentSeq: number }
  | { kind: "unproven-basis" }
  | { kind: "reused" }
  | { kind: "wrong-epoch" }
  | { kind: "blocked"; response: T };

class ConcurrentNativeSceneConflict extends Error {}
class LegacySnapshotFoldConflict extends UnsupportedEraseFold {}

export function snapshotRefusalReason(error: unknown) {
  if (error instanceof ConcurrentNativeSceneConflict) return "concurrent-native-scene";
  if (error instanceof LegacySnapshotFoldConflict) return "unresolved-checkpoint-fold";
  if (error instanceof RootTextWireConflict) return "unsupported-native-text-value";
  if (error instanceof RootTextIdentityConflict) return "unresolved-text-identity";
  if (error instanceof RootTextAuthorConflict) return "unresolved-text-author";
}

type SnapshotRefusalReason = NonNullable<ReturnType<typeof snapshotRefusalReason>>;
type LegacySnapshotRecovery = {
  id: string;
  doc: string;
  page: string;
  baseRevision: string;
  sha256: string;
  reason: SnapshotRefusalReason | "stock-native-branch" | "stock-weft-head";
  size: number;
  createdAt: number;
};

/**
 * The two storage classes. `created` is the user's own irreplaceable output
 * (pages, ops, snapshots, overlays, assets, thumbnails, templates). `sources`
 * is replaceable document source files (PDF/EPUB) the tablet still holds: large,
 * cacheable, the only class that can be tablet-only.
 */
export type StorageClass = "created" | "sources";

// Budget for the receipt ID, request digest, integer fields and SQLite row
// overhead. The user, notebook and page key bytes are counted separately.
const SAVE_RECEIPT_OVERHEAD = 256;
export const saveReceiptBytes = (...key: string[]): number =>
  SAVE_RECEIPT_OVERHEAD + key.reduce((sum, value) => sum + Buffer.byteLength(value), 0);

function storageBytes(column: string | null, row = ""): string {
  if (column === "size") return row + column;
  if (column !== null) return "length(" + row + column + ")";
  const keyBytes = ["user_id", "doc", "page"].map((key) => "length(CAST(" + row + key + " AS BLOB))");
  return [SAVE_RECEIPT_OVERHEAD, ...keyBytes].join(" + ");
}

// The file size remains its exact wire length. Charge both SQLite sidecars.
function snapshotUsageSize(prefix: "" | "OLD." | "NEW." = ""): string {
  return `(${prefix}size + COALESCE(length(CAST(${prefix}text_lineage AS BLOB)), 0)
    + COALESCE(length(CAST(${prefix}unmatched_ink_erases AS BLOB)), 0))`;
}

/** [table, size column, storage class] for the usage triggers + backfill.
 *  `size` means the table stores a byte count; anything else is measured with
 *  length(). A null column accounts for a retained save receipt. */
const USAGE_TABLES: [string, string | null, StorageClass][] = [
  ["pages", "bytes", "created"],
  ["overlays", "json", "created"],
  ["assets", "bytes", "created"],
  ["thumbnails", "bytes", "created"],
  ["templates", "bytes", "created"],
  ["files", "size", "sources"],
  // op-log + snapshots count toward quota too; ops reclaimed by compaction,
  // snapshots by prune.
  ["page_ops", "op", "created"],
  ["page_snapshots", "size", "created"],
  ["page_legacy_snapshot_recovery", "bytes", "created"],
  ["page_op_batch_receipts", null, "created"],
  ["page_snapshot_receipts", null, "created"],
  ["page_native_branch_receipts", null, "created"],
  ["page_native_ink_origins", "size", "created"],
  ["page_native_ink_origin_bases", "marked", "created"],
  ["page_native_ink_origin_receipts", "size", "created"],
  ["page_native_ink_origin_seen", null, "created"],
  ["page_native_ink_reanchors", "size", "created"],
];

function storedUnmatchedErases(raw: string | null | undefined): OpRef[] {
  if (raw === null || raw === undefined) return [];
  try {
    const refs: unknown = JSON.parse(raw);
    if (Array.isArray(refs) && refs.every(isExplicitInkRef)) return refs;
    throw new Error("invalid unmatched ink erase metadata");
  } catch (cause) {
    throw new CheckpointUnavailableError(cause);
  }
}

function eraseKeys(refs: readonly OpRef[]): Set<string> {
  return new Set(refs.filter(isExplicitInkRef).map(ref => `${ref.author.toLowerCase()}:${ref.clock}`));
}

function legacyCheckpoint(bytes: Uint8Array, overlayJson: string | null): Uint8Array {
  const overlay: OverlayDocument = overlayJson ? JSON.parse(overlayJson) : { shapes: [] };
  return encodeSnapshot(bytes, overlay);
}

function checkpointInk(bytes: Uint8Array): { rm: Uint8Array; document: RmDocument; overlay: OverlayDocument } | undefined {
  try {
    const { rm, overlay } = decodeSnapshot(bytes);
    if (!Array.isArray(overlay?.shapes)) return undefined;
    return { rm, document: RmDocument.parse(rm), overlay };
  } catch {
    // Legacy raw snapshot bytes remain valid relay payloads. They cannot
    // supply native ink evidence, but any prior verified evidence survives.
    return undefined;
  }
}

function canFoldVersion(version: OpVersion): boolean {
  return !!version && Number.isFinite(version.ts) && typeof version.actor === "string";
}

function canFoldRenderedParts(parts: RenderedPart[]): boolean {
  return Array.isArray(parts) && parts.every(part => part && typeof part.partKey === "string"
    && typeof part.contentHash === "string" && Array.isArray(part.items) && part.items.every(item =>
      item && typeof item.authorUuid === "string" && Number.isSafeInteger(item.clock) && item.clock >= 0));
}

function canFoldOverlay(overlay: OverlayDocument): boolean {
  const { shapes, tombstones } = overlay;
  return shapes.every(shape => shape && typeof shape.shapeId === "string" && typeof shape.kind === "string"
    && [shape.x, shape.y, shape.rotation].every(Number.isFinite) && canFoldRenderedParts(shape.rendered)
    && [shape.version, shape.opacityVersion, shape.browserIndexVersion].every(version => version === undefined || canFoldVersion(version)))
    && (tombstones === undefined || (!!tombstones && typeof tombstones === "object" && !Array.isArray(tombstones)
      && Object.values(tombstones).every(canFoldVersion)));
}

const projectedOverlayKinds = new Set(["text", "geo", "arrow", "line", "draw-native", "draw", "note"]);

/** Confirm that each stored projection reference names a live native line. */
function hasLiveOverlayInkRefs(document: RmDocument, overlay: OverlayDocument): boolean {
  if (!Array.isArray(overlay.shapes) || !canFoldOverlay(overlay)) return false;
  if (!overlay.shapes.length) return true;
  const expected = new Set<string>();
  const shapes = new Set<string>();
  for (const shape of overlay.shapes) {
    if ((shape.state !== "live" && shape.state !== "detached") || !projectedOverlayKinds.has(shape.kind) ||
        shapes.has(shape.shapeId) || !shape.rendered.length) return false;
    shapes.add(shape.shapeId);
    for (const part of shape.rendered) {
      if (!part.items.length) return false;
      for (const item of part.items) {
        const key = itemRefKey(item);
        if (expected.has(key)) return false;
        expected.add(key);
      }
    }
  }
  const resolver = new RefResolver(document);
  const groups = [document.tree().root];
  const visited = new Set<string>();
  const found = new Set<string>();
  for (const group of groups) {
    const key = crdtIdKey(group.nodeId);
    if (visited.has(key)) return false;
    visited.add(key);
    for (const [id, item] of group.children.entries()) {
      if (item?.kind === "group") groups.push(item);
      if (item?.kind !== "line" || !item.points.length) continue;
      const ref = resolver.toRef(id);
      if (!ref) continue;
      const line = itemRefKey(ref);
      if (!expected.has(line)) continue;
      if (found.has(line)) return false;
      found.add(line);
    }
  }
  return found.size === expected.size;
}

function canFoldOperation(op: Op | { op: "revert-marker"; toSeq: number }): boolean {
  const isReference = (ref: OpRef) => isExplicitInkRef(ref) ||
    (ref?.author === null && Number.isSafeInteger(ref.clock) && ref.clock >= 0);
  switch (op?.op) {
    case "add": return op.payload?.kind === "line" && Array.isArray(op.payload.points)
      && isReference(op.id) && isReference(op.parent) && isReference(op.left) && isReference(op.right)
      && (!op.payload.moveId || isReference(op.payload.moveId))
      && [op.payload.tool, op.payload.color, op.payload.thicknessScale, op.payload.startingLength].every(Number.isFinite)
      && op.payload.points.every(point => point
        && [point.x, point.y, point.speed, point.direction, point.width, point.pressure].every(Number.isFinite));
    case "tombstone": return isReference(op.id);
    case "upsert-object": return typeof op.id === "string" && typeof op.objType === "string"
      && !!op.transform && [op.transform.x, op.transform.y, op.transform.rotation].every(Number.isFinite)
      && canFoldRenderedParts(op.rendered)
      && [op.version, op.opacityVersion, op.browserIndexVersion].every(version => version === undefined || canFoldVersion(version));
    case "delete-object": return typeof op.id === "string" && canFoldVersion(op.version);
    case "revert-marker": return Number.isSafeInteger(op.toSeq) && op.toSeq >= 0;
    default: return false;
  }
}

function decodeFoldableOperation(bytes: Uint8Array): Op {
  try {
    const op = decodeOp(bytes);
    if (canFoldOperation(op)) return op;
  } catch (cause) {
    throw new UnsupportedEraseFold("cannot decode checkpoint operation", { cause });
  }
  throw new UnsupportedEraseFold("cannot fold checkpoint operation");
}

function hasLiveUnmatchedInk(doc: RmDocument, refs: readonly OpRef[]): boolean {
  const unresolved = eraseKeys(refs);
  const authors = doc.authorTable();
  return doc.blocks.some(block => {
    if (!("itemId" in block) || !block.itemId || !("deletedLength" in block) || block.deletedLength !== 0) return false;
    const author = authors.get(block.itemId.part1)?.toLowerCase();
    return !!author && unresolved.has(`${author}:${block.itemId.part2}`);
  });
}

export type RetentionState = "on-tablet" | "fetching" | "ready";

type RetentionRow = {
  status: RetentionState;
  last_opened: number | null;
  observed_open: number | null;
  native: string | null;
  verified_at: number | null;
  pending_open_at: number | null;
  pending_open_digest: string | null;
  capsule_id: string | null;
  capsule_key: string | null;
  capsule_size: number | null;
  capsule_digest: string | null;
};

const RETENTION_PROOF_FRESH_MS = 5 * 60 * 1000;
const RETENTION_PRESSURE_BATCH = 12;
const RETENTION_QUOTA_ERROR = "weft-retention-quota";

function hasCapsuleMetadata(row: RetentionRow): boolean {
  return row.capsule_id !== null || row.capsule_key !== null || row.capsule_size !== null || row.capsule_digest !== null;
}

function liveSourceDatabaseIdentity(path: string): string {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile()) throw new SourceProofBusy("Source database identity changed");
  return `${stat.dev}/${stat.ino}`;
}

export function isRetentionQuotaError(error: unknown): boolean {
  return error instanceof Error && error.message === RETENTION_QUOTA_ERROR;
}

// Keep causal metadata such as device observations, recovery floors and
// change cursors in place. Receipt triggers need the captured receipts
// restored after their corresponding op and snapshot rows.
const RETAINED_PAYLOAD_TABLES = [
  "pages", "overlays", "assets", "thumbnails", "page_ops", "page_snapshots",
  "page_legacy_snapshot_recovery", "files", "page_snapshot_receipts",
  "page_op_batch_receipts", "page_native_branch_receipts",
] as const;
type RetainedPayloadTable = typeof RETAINED_PAYLOAD_TABLES[number];
type RetainedPayloadRow = Record<string, SQLQueryBindings>;

type NativeOriginCatalogueEntry = {
  id: string; type: string; parent: string; deleted?: boolean;
  pages: { id: string; deleted?: boolean; template?: string }[];
};

function nativeOriginCatalogue(json: string) {
  const entries = new Map<string, NativeOriginCatalogueEntry | null>();
  let docs: NativeOriginCatalogueEntry[] | undefined;
  try {
    docs = (JSON.parse(json) as { documents?: NativeOriginCatalogueEntry[] } | null)?.documents;
  } catch { return entries; }
  if (!Array.isArray(docs)) return entries;
  for (const entry of docs) {
    if (typeof entry?.id === "string") entries.set(entry.id, entries.has(entry.id) ? null : entry);
  }
  return entries;
}

function pairedCatalogueChain(entries: ReturnType<typeof nativeOriginCatalogue>, id: string,
  excluded: ReadonlySet<string>, unavailable: object,
) {
  if (!pairedCatalogueId(id)) return null;
  const visited = new Set<string>();
  for (let current = id; current !== ""; ) {
    const entry = entries.get(current);
    if (!pairedCatalogueId(current) || !entry || entry.deleted || excluded.has(current) ||
        Object.hasOwn(unavailable, current) || (current !== id && entry.type !== "folder") ||
        visited.has(current) || typeof entry.parent !== "string") return null;
    visited.add(current);
    current = entry.parent;
  }
  return [...visited];
}

function pairedCatalogueDepth(entries: ReturnType<typeof nativeOriginCatalogue>, id: string,
  excluded: ReadonlySet<string>, unavailable: object,
) {
  return pairedCatalogueChain(entries, id, excluded, unavailable)?.length ?? null;
}

function nativeOriginLivePages(entries: ReturnType<typeof nativeOriginCatalogue>, doc: string) {
  const notebook = entries.get(doc);
  if (notebook?.type !== "notebook" || notebook.deleted || !Array.isArray(notebook.pages)) return null;
  const visited = new Set([doc]);
  for (let parent = notebook.parent; parent; ) {
    const folder = entries.get(parent);
    if (folder?.type !== "folder" || folder.deleted || visited.has(parent)) return null;
    visited.add(parent);
    parent = folder.parent;
  }
  const pages = new Set<string>();
  const ambiguous = new Set<string>();
  for (const page of notebook.pages) {
    if (typeof page?.id !== "string") continue;
    if (page.deleted || pages.has(page.id)) ambiguous.add(page.id);
    pages.add(page.id);
  }
  for (const id of ambiguous) pages.delete(id);
  return pages;
}

export class CloudStore {
  private readonly readOnly: boolean;
  private readonly dbPath: string;
  private storageReserve = 0;
  private readonly deletionHolds = new Set<string>();
  private readonly revisionInventoryScope = crypto.randomUUID();
  private readonly hasAssetLineage: boolean;
  private readonly hasRetention: boolean;
  private retentionCapsConfigured = false;
  private pressureVerificationActive = false;
  private retentionArchive: { directory: string; identity: string } | null = null;
  private retentionArchiveRequested = false;
  private readonly hasDocumentImports: boolean;
  private readonly deferredCompactions = new Map<string, number>();
  private db: Database;
  private readonly opColumn: OpStorageColumn;
  private stagedPageFiles: string[] | null = null;
  private retiredPageFiles: string[] | null = null;
  /** Directory for large blobs (document source files) kept off the DB. */
  private filesDir: string;
  private readonly nativeTextConvergence: boolean;
  constructor(path = ":memory:", { readOnly = false, nativeTextConvergence = false } = {}) {
    if (readOnly && path === ":memory:") throw new Error("Export snapshot requires a file-backed database");
    this.readOnly = readOnly;
    this.dbPath = path;
    this.db = new Database(path, readOnly ? { readonly: true } : undefined);
    this.nativeTextConvergence = nativeTextConvergence;
    this.opColumn = opStorageColumn(this.db);
    // Large source files (PDF/EPUB->PDF, tens of MB) live on disk, not SQLite:
    // keeps the DB small and lets reads stream (HTTP Range) instead of buffering.
    // A :memory: DB (tests) gets a throwaway temp dir.
    this.filesDir =
      path === ":memory:"
        ? mkdtempSync(join(tmpdir(), "weft-files-"))
        : join(dirname(resolve(path)), `${basename(path)}-files`);
    if (readOnly) {
      this.hasDocumentImports = !!this.db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='document_imports'").get();
      this.hasRetention = !!this.db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='document_retention'").get();
      this.hasAssetLineage = !!this.db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='page_asset_lineage'").get();
      return;
    }
    this.hasDocumentImports = true;
    this.hasAssetLineage = true;
    this.hasRetention = true;
    // Inspect both tables before the additive migrations erase their age.
    // Guarded image publication was introduced with both receipt columns.
    const snapshotColumns = this.db.query<{ name: string }, []>("PRAGMA table_info(page_snapshots)").all();
    const floorColumns = this.db.query<{ name: string }, []>("PRAGMA table_info(page_floors)").all();
    const predatesGuardedImages = snapshotColumns.length > 0 && floorColumns.length > 0 &&
      !snapshotColumns.some(({ name }) => name === "publication") &&
      !floorColumns.some(({ name }) => name === "publication_floor");
    mkdirSync(this.filesDir, { recursive: true });
    // Required for the usage counters: `files` is written INSERT OR REPLACE, and
    // SQLite fires a replaced row's AFTER DELETE trigger only with
    // recursive_triggers ON (defaults OFF). Without it a source re-push runs
    // AFTER INSERT but not AFTER DELETE, so the sources meter drifts up unbounded.
    this.db.run("PRAGMA recursive_triggers = ON");
    // Durability/concurrency for a file-backed DB (no-ops on :memory:).
    if (path !== ":memory:") {
      this.db.run("PRAGMA journal_mode = WAL");
      this.db.run("PRAGMA synchronous = NORMAL");
      this.db.run("PRAGMA busy_timeout = 5000");
      // ~64MB page cache (negative = KiB) + 256MB mmap for zero-copy reads.
      this.db.run("PRAGMA cache_size = -64000");
      this.db.run("PRAGMA mmap_size = 268435456");
    }
    this.db.run(`
            CREATE TABLE IF NOT EXISTS pages (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL,
                bytes BLOB NOT NULL, revision TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (user_id, doc, page)
            );
            CREATE TABLE IF NOT EXISTS overlays (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL,
                json TEXT NOT NULL,
                PRIMARY KEY (user_id, doc, page)
            );
            CREATE TABLE IF NOT EXISTS assets (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL,
                file TEXT NOT NULL, bytes BLOB NOT NULL, etag TEXT,
                guarded_write INTEGER NOT NULL DEFAULT 1,
                PRIMARY KEY (user_id, doc, page, file)
            );
            CREATE TABLE IF NOT EXISTS page_asset_lineage (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL,
                head TEXT NOT NULL, history TEXT NOT NULL,
                PRIMARY KEY (user_id, doc, page)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS page_asset_observations (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL, device TEXT NOT NULL,
                root TEXT NOT NULL, confirmed_token TEXT, offered_token TEXT NOT NULL,
                legacy_fingerprint TEXT,
                PRIMARY KEY (user_id, doc, page, device)
            ) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS page_asset_observations_device ON page_asset_observations(user_id, device);
            CREATE TABLE IF NOT EXISTS recovery_epochs (
                user_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS recovery_imports (
                user_id TEXT PRIMARY KEY, digest TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS document_imports (
                user_id TEXT NOT NULL, request_id TEXT NOT NULL, request_hash TEXT NOT NULL,
                doc TEXT NOT NULL, pdf_sha256 TEXT, pdf_pages INTEGER,
                PRIMARY KEY (user_id, request_id), UNIQUE (user_id, doc)
            );
            CREATE TABLE IF NOT EXISTS duplicate_recoveries (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, source_doc TEXT NOT NULL,
                digest TEXT NOT NULL, PRIMARY KEY (user_id, doc)
            );
            CREATE TABLE IF NOT EXISTS thumbnails (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL,
                bytes BLOB NOT NULL,
                etag TEXT,
                PRIMARY KEY (user_id, doc, page)
            );
            CREATE TABLE IF NOT EXISTS files (
                user_id TEXT NOT NULL, doc TEXT NOT NULL,
                path TEXT NOT NULL, size INTEGER NOT NULL, mime TEXT NOT NULL,
                etag TEXT,
                PRIMARY KEY (user_id, doc)
            );
            CREATE TABLE IF NOT EXISTS templates (
                user_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL,
                PRIMARY KEY (user_id, name)
            );
            CREATE TABLE IF NOT EXISTS documents (
                user_id TEXT NOT NULL PRIMARY KEY,
                json TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                retired_notebook_pages TEXT NOT NULL DEFAULT '{}'
            );
            CREATE TABLE IF NOT EXISTS device_tokens (
                token TEXT PRIMARY KEY,
                id TEXT,
                user_id TEXT NOT NULL,
                label TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                last_used_at INTEGER,
                inventory_revision TEXT NOT NULL DEFAULT '0'
            );
            CREATE TABLE IF NOT EXISTS config (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS api_keys (
                id TEXT PRIMARY KEY,
                key TEXT NOT NULL UNIQUE,
                user_id TEXT NOT NULL,
                label TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                last_used_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS api_keys_user ON api_keys(user_id);
            CREATE TABLE IF NOT EXISTS changes (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL,
                revision TEXT NOT NULL, origin_client TEXT,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS changes_document ON changes(user_id, doc);
            CREATE TABLE IF NOT EXISTS failure_reports (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                tag TEXT NOT NULL,
                message TEXT NOT NULL,
                app_version TEXT NOT NULL,
                source TEXT NOT NULL,
                doc_hash TEXT,
                page_hash TEXT,
                context TEXT,
                occurred_at INTEGER NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS failure_reports_user ON failure_reports(user_id, created_at);
            -- op + snapshot channels. The cloud is an opaque relay: op/snapshot
            -- bytes are never parsed here.
            CREATE TABLE IF NOT EXISTS page_ops (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL,
                op BLOB NOT NULL, author TEXT, ts INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS page_ops_page ON page_ops(user_id, doc, page, seq);
            CREATE TABLE IF NOT EXISTS page_op_batch_receipts (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL,
                batch_id TEXT NOT NULL, request_hash TEXT NOT NULL,
                first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL,
                PRIMARY KEY (user_id, doc, page, batch_id)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS page_snapshots (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL,
                path TEXT NOT NULL, size INTEGER NOT NULL, ts INTEGER NOT NULL,
                -- the page_ops head folded into this snapshot; reconstruct =
                -- snapshot bytes + opsSince(op_seq). 0 = a pre-op-log snapshot
                -- (replay every op).
                op_seq INTEGER NOT NULL DEFAULT 0,
                -- 1 = a revert head-rewrite: pinned at the current head, its bytes
                -- are a past state superseding intervening ops without deleting
                -- them. Live and time-travel treat it as authoritative for targets
                -- at/after its op_seq, so stateAt(head)==live
                -- after a revert; targets before op_seq exclude it and raw-replay.
                -- Also exempts revert markers from SNAPSHOT_KEEP pruning.
                revert INTEGER NOT NULL DEFAULT 0,
                sha256 TEXT
            );
            CREATE INDEX IF NOT EXISTS page_snapshots_page ON page_snapshots(user_id, doc, page, seq);
            CREATE TABLE IF NOT EXISTS page_legacy_snapshot_recovery (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL, id TEXT NOT NULL,
                base_revision TEXT NOT NULL, sha256 TEXT NOT NULL, reason TEXT NOT NULL,
                created_at INTEGER NOT NULL, bytes BLOB NOT NULL,
                UNIQUE (user_id, id), UNIQUE (user_id, doc, page, base_revision, sha256)
            );
            CREATE INDEX IF NOT EXISTS page_legacy_snapshot_recovery_account
                ON page_legacy_snapshot_recovery(user_id, seq);
            -- A receipt must outlive snapshot pruning: a browser may restart
            -- and retry an already accepted upload long after it was pruned.
            CREATE TABLE IF NOT EXISTS page_snapshot_receipts (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL,
                publication_id TEXT NOT NULL, request_hash TEXT NOT NULL,
                base_seq INTEGER NOT NULL, seq INTEGER NOT NULL, merged INTEGER NOT NULL,
                PRIMARY KEY (user_id, doc, page, publication_id)
            ) WITHOUT ROWID;
            -- Pruning retains a head. Removing the entire snapshot stream
            -- ends the page's lifetime and must also remove its receipts.
            CREATE TRIGGER IF NOT EXISTS page_snapshot_receipts_after_delete
            AFTER DELETE ON page_snapshots WHEN NOT EXISTS (
                SELECT 1 FROM page_snapshots
                WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page
            ) BEGIN
                DELETE FROM page_snapshot_receipts
                WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page;
            END;
            -- History pruning retains a page stream. Clear append receipts
            -- only when both its ops and its snapshots have been removed.
            CREATE TRIGGER IF NOT EXISTS page_op_batches_after_ops_delete
            AFTER DELETE ON page_ops WHEN NOT EXISTS (
                SELECT 1 FROM page_ops WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page
            ) AND NOT EXISTS (
                SELECT 1 FROM page_snapshots WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page
            ) BEGIN
                DELETE FROM page_op_batch_receipts
                WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page;
            END;
            CREATE TRIGGER IF NOT EXISTS page_op_batches_after_snapshot_delete
            AFTER DELETE ON page_snapshots WHEN NOT EXISTS (
                SELECT 1 FROM page_snapshots WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page
            ) AND NOT EXISTS (
                SELECT 1 FROM page_ops WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page
            ) BEGIN
                DELETE FROM page_op_batch_receipts
                WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page;
            END;
            CREATE TABLE IF NOT EXISTS page_native_branch_receipts (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL,
                capture_id TEXT NOT NULL, request_hash TEXT NOT NULL,
                op_seq INTEGER NOT NULL, snapshot_seq INTEGER NOT NULL, merged INTEGER NOT NULL,
                PRIMARY KEY (user_id, doc, page, capture_id)
            ) WITHOUT ROWID;
            CREATE TRIGGER IF NOT EXISTS page_native_branch_receipts_after_ops_delete
            AFTER DELETE ON page_ops WHEN NOT EXISTS (
                SELECT 1 FROM page_ops WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page
            ) AND NOT EXISTS (
                SELECT 1 FROM page_snapshots WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page
            ) BEGIN
                DELETE FROM page_native_branch_receipts
                WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page;
            END;
            CREATE TRIGGER IF NOT EXISTS page_native_branch_receipts_after_snapshot_delete
            AFTER DELETE ON page_snapshots WHEN NOT EXISTS (
                SELECT 1 FROM page_snapshots WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page
            ) AND NOT EXISTS (
                SELECT 1 FROM page_ops WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page
            ) BEGIN
                DELETE FROM page_native_branch_receipts
                WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page;
            END;
            CREATE TABLE IF NOT EXISTS page_native_ink_origins (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL, device TEXT NOT NULL,
                enrollment TEXT NOT NULL, active INTEGER NOT NULL, state TEXT NOT NULL, size INTEGER NOT NULL,
                PRIMARY KEY (user_id, doc, page, device, enrollment)
            ) WITHOUT ROWID;
            CREATE UNIQUE INDEX IF NOT EXISTS one_active_native_ink_origin
                ON page_native_ink_origins(user_id, doc, page, device) WHERE active=1;
            CREATE TABLE IF NOT EXISTS page_native_ink_origin_bases (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL, device TEXT NOT NULL,
                enrollment TEXT NOT NULL, marked BLOB NOT NULL,
                PRIMARY KEY (user_id, doc, page, device, enrollment)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS page_native_ink_origin_receipts (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL, device TEXT NOT NULL,
                enrollment TEXT NOT NULL, capture TEXT NOT NULL, receipt TEXT NOT NULL, size INTEGER NOT NULL,
                PRIMARY KEY (user_id, doc, page, device, enrollment, capture)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS page_native_ink_origin_seen (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL, device TEXT NOT NULL,
                enrollment TEXT NOT NULL, ink_id TEXT NOT NULL, geometry TEXT, erased INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (user_id, doc, page, device, enrollment, ink_id)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS page_native_ink_reanchors (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL, source TEXT NOT NULL,
                author TEXT NOT NULL, clock INTEGER NOT NULL, size INTEGER NOT NULL,
                PRIMARY KEY (user_id, doc, page, source, author, clock)
            ) WITHOUT ROWID;
            CREATE TRIGGER IF NOT EXISTS prune_inactive_native_ink_origin
            AFTER UPDATE OF active ON page_native_ink_origins WHEN OLD.active=1 AND NEW.active=0
            BEGIN
                DELETE FROM page_native_ink_origin_bases
                WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page
                    AND device=OLD.device AND enrollment=OLD.enrollment;
                DELETE FROM page_native_ink_origin_seen
                WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page
                    AND device=OLD.device AND enrollment=OLD.enrollment;
            END;
            CREATE TRIGGER IF NOT EXISTS native_ink_origins_after_snapshot_delete
            AFTER DELETE ON page_snapshots WHEN NOT EXISTS (
                SELECT 1 FROM page_snapshots WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page
            ) BEGIN
                UPDATE page_native_ink_origins SET active=0
                    WHERE user_id=OLD.user_id AND doc=OLD.doc AND page=OLD.page AND active=1;
            END;
            CREATE TRIGGER IF NOT EXISTS native_ink_origins_on_explicit_revert
            AFTER INSERT ON page_snapshots WHEN NEW.revert != 0
            BEGIN
                UPDATE page_native_ink_origins SET active=0
                    WHERE user_id=NEW.user_id AND doc=NEW.doc AND page=NEW.page AND active=1;
            END;
            -- Keep the confirmed tablet base and the most recently offered
            -- head independently of checkpoint retention.
            CREATE TABLE IF NOT EXISTS page_native_observations (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL, device TEXT NOT NULL,
                confirmed_revision TEXT, confirmed_sha256 TEXT,
                offered_revision TEXT NOT NULL, offered_sha256 TEXT NOT NULL,
                PRIMARY KEY (user_id, doc, page, device)
            ) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS page_native_observations_device
                ON page_native_observations(user_id, device);
            CREATE TRIGGER IF NOT EXISTS page_native_observations_revoked
              AFTER DELETE ON device_tokens BEGIN
                DELETE FROM page_native_observations WHERE user_id=OLD.user_id AND device=OLD.id;
              END;
            CREATE TRIGGER IF NOT EXISTS page_asset_observations_revoked
              AFTER DELETE ON device_tokens BEGIN
                DELETE FROM page_asset_observations WHERE user_id=OLD.user_id AND device=OLD.id;
              END;
            -- Truncation floor: the highest op seq retention deleted for a page
            -- (absent/0 = nothing truncated). Persisted explicitly, never derived
            -- from MIN(page_ops.seq), which cannot distinguish "truncated below X"
            -- from "the log starts at X".
            CREATE TABLE IF NOT EXISTS page_floors (
                user_id TEXT NOT NULL, doc TEXT NOT NULL, page TEXT NOT NULL,
                floor_seq INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (user_id, doc, page)
            );
            -- Multi-tablet doc manifests: the doc ids each device (sha256 of its
            -- token) last reported having. A device's authoritative push may only
            -- delete docs in its manifest; "absent from my tree" from a tablet
            -- that never had the doc means "not synced to me yet", never "deleted".
            CREATE TABLE IF NOT EXISTS device_doc_manifests (
                user_id TEXT NOT NULL, device TEXT NOT NULL, doc TEXT NOT NULL,
                page_catalogue TEXT, reported_metadata TEXT,
                PRIMARY KEY (user_id, device, doc)
            );
            -- Per-user per-class quota overrides (bytes; 0 = explicitly
            -- unlimited; NULL = deployment default WEFT_QUOTA_*_BYTES). Set via
            -- PUT /api/admin/quota.
            CREATE TABLE IF NOT EXISTS user_quotas (
                user_id TEXT NOT NULL PRIMARY KEY,
                created_bytes INTEGER,
                sources_bytes INTEGER
            );
            -- "Last opened on the web" per doc: the daemon folds these into
            -- xochitl .metadata as a max-register so lastOpened means "last opened
            -- anywhere". One row per doc.
            CREATE TABLE IF NOT EXISTS web_opens (
                user_id TEXT NOT NULL, doc TEXT NOT NULL,
                page TEXT NOT NULL, opened_at INTEGER NOT NULL,
                PRIMARY KEY (user_id, doc)
            );
            CREATE TABLE IF NOT EXISTS document_retention (
                user_id TEXT NOT NULL, doc TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('on-tablet', 'fetching', 'ready')),
                last_opened INTEGER, observed_open INTEGER, native TEXT,
                verified_at INTEGER, last_proof_requested INTEGER,
                pending_open_at INTEGER, pending_open_digest TEXT, pressure_requested_at INTEGER,
                capsule_id TEXT, capsule_key TEXT, capsule_size INTEGER, capsule_digest TEXT,
                source_missing INTEGER NOT NULL DEFAULT 0, source_requested INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (user_id, doc)
            ) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS document_retention_due
                ON document_retention(user_id, last_opened, doc) WHERE status='ready';
            CREATE UNIQUE INDEX IF NOT EXISTS document_retention_capsule
                ON document_retention(capsule_id) WHERE capsule_id IS NOT NULL;
            -- Selective sync: doc/folder ids the user chose to keep off the cloud.
            -- The daemon skips pushing them (and descendants); the server refuses
            -- writes for them as a backstop.
            CREATE TABLE IF NOT EXISTS sync_exclusions (
                user_id TEXT NOT NULL, doc TEXT NOT NULL,
                PRIMARY KEY (user_id, doc)
            );
            -- Which excluded docs each device still physically has (from the
            -- excludedInfo sidecar of its doc-list push). An exclusion row whose
            -- doc no paired device still has is a ghost: deleted on-tablet while
            -- excluded (daemon filters excluded docs, so the deletion is otherwise
            -- invisible), and must be pruned.
            CREATE TABLE IF NOT EXISTS device_excluded_present (
                user_id TEXT NOT NULL, device TEXT NOT NULL, doc TEXT NOT NULL,
                PRIMARY KEY (user_id, device, doc)
            );
        `);
    if (!this.db.query("SELECT 1 FROM pragma_table_info('device_excluded_present') WHERE name='verified_ancestry'").get()) {
      this.db.run("ALTER TABLE device_excluded_present ADD COLUMN verified_ancestry INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('page_native_ink_origin_seen') WHERE name='geometry'").get()) {
      this.db.run("ALTER TABLE page_native_ink_origin_seen ADD COLUMN geometry TEXT");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('page_native_ink_origin_seen') WHERE name='erased'").get()) {
      this.db.run("ALTER TABLE page_native_ink_origin_seen ADD COLUMN erased INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('device_tokens') WHERE name='inventory_revision'").get()) {
      this.db.run("ALTER TABLE device_tokens ADD COLUMN inventory_revision TEXT NOT NULL DEFAULT '0'");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('device_doc_manifests') WHERE name='page_catalogue'").get()) {
      this.db.run("ALTER TABLE device_doc_manifests ADD COLUMN page_catalogue TEXT");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('device_doc_manifests') WHERE name='reported_metadata'").get()) {
      this.db.run("ALTER TABLE device_doc_manifests ADD COLUMN reported_metadata TEXT");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('documents') WHERE name='retired_notebook_pages'").get()) {
      this.db.run("ALTER TABLE documents ADD COLUMN retired_notebook_pages TEXT NOT NULL DEFAULT '{}'");
    }

    for (const column of ["notebook_title_generations", "notebook_title_receipts", "parent_move_receipts"]) {
      if (!this.db.query("SELECT 1 FROM pragma_table_info('documents') WHERE name=?").get(column)) {
        this.db.run(`ALTER TABLE documents ADD COLUMN ${column} TEXT NOT NULL DEFAULT '{}'`);
      }
    }
    // A title can leave and return to the same value and public field stamp
    // through legacy merges or restoration. Track enrolled titles separately
    // without changing the catalogue's winning rules or its public JSON.
    this.db.run(`CREATE TRIGGER IF NOT EXISTS notebook_title_generation_after_update
      AFTER UPDATE OF json ON documents
      WHEN OLD.json IS NOT NEW.json AND OLD.notebook_title_generations <> '{}'
      BEGIN
        UPDATE documents SET notebook_title_generations = (
          WITH versions(id, before, after, generation) AS (
            SELECT json_extract(value, '$.id'),
                   json_array(json_extract(value, '$.name'), json_extract(value, '$.fieldStamps.name'),
                              json_extract(value, '$.deleted'), json_extract(value, '$.parent') = 'trash',
                              json_extract(value, '$.type')), NULL, NULL
            FROM json_each(CASE WHEN json_valid(OLD.json) THEN OLD.json ELSE '{}' END, '$.documents')
            WHERE type='object'
            UNION ALL
            SELECT json_extract(value, '$.id'), NULL,
                   json_array(json_extract(value, '$.name'), json_extract(value, '$.fieldStamps.name'),
                              json_extract(value, '$.deleted'), json_extract(value, '$.parent') = 'trash',
                              json_extract(value, '$.type')), NULL
            FROM json_each(CASE WHEN json_valid(NEW.json) THEN NEW.json ELSE '{}' END, '$.documents')
            WHERE type='object'
            UNION ALL
            SELECT key, NULL, NULL, value FROM json_each(OLD.notebook_title_generations)
          ), titles AS (
            SELECT id, MAX(before) AS before, MAX(after) AS after, MAX(generation) AS generation,
                   COUNT(before) AS prior_count, COUNT(after) AS next_count
            FROM versions WHERE id IS NOT NULL GROUP BY id
          )
          SELECT json_group_object(id, CASE WHEN prior_count <> 1 OR before IS NOT after
            THEN lower(hex(randomblob(16))) ELSE generation END)
          FROM titles WHERE generation IS NOT NULL AND next_count = 1
        ) WHERE user_id=NEW.user_id;
      END`);

    // Retain each excluded doc's display info: excluding drops it from
    // GET /api/documents (the list the exclusion tree is built from), so without
    // a remembered name/type/parent the doc could never be re-included from the
    // web. Guarded ALTERs add the columns once to an existing DB.
    for (const col of ["name TEXT", "type TEXT", "parent TEXT"]) {
      try {
        this.db.run(`ALTER TABLE sync_exclusions ADD COLUMN ${col}`);
      } catch {
        // column already present
      }
    }
    this.db.run(
      "CREATE INDEX IF NOT EXISTS device_tokens_user ON device_tokens(user_id)",
    );
    if (!(this.db.query<{ name: string }, []>("PRAGMA table_info(assets)").all())
      .some((column) => column.name === "etag")) {
      this.db.run("ALTER TABLE assets ADD COLUMN etag TEXT");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('assets') WHERE name='guarded_write'").get()) {
      // Later historical rows may have come from either route. Protect those
      // bytes unless a writer proves the predecessor.
      this.db.run(`ALTER TABLE assets ADD COLUMN guarded_write INTEGER NOT NULL DEFAULT ${predatesGuardedImages ? 0 : 1}`);
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('page_snapshots') WHERE name='sha256'").get()) {
      this.db.run("ALTER TABLE page_snapshots ADD COLUMN sha256 TEXT");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('page_snapshots') WHERE name='publication'").get()) {
      this.db.run("ALTER TABLE page_snapshots ADD COLUMN publication TEXT");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('page_snapshots') WHERE name='text_lineage'").get()) {
      this.db.run("ALTER TABLE page_snapshots ADD COLUMN text_lineage TEXT");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('page_snapshots') WHERE name='unmatched_ink_erases'").get()) {
      this.db.run("ALTER TABLE page_snapshots ADD COLUMN unmatched_ink_erases TEXT");
    }
    if (!nativeTextConvergence && this.db.query(
      "SELECT 1 FROM page_snapshots WHERE text_lineage IS NOT NULL LIMIT 1",
    ).get()) {
      this.db.close();
      throw new Error("This store contains native text lineage and requires the experimental native text option");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('page_floors') WHERE name='publication_floor'").get()) {
      this.db.run("ALTER TABLE page_floors ADD COLUMN publication_floor INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('page_floors') WHERE name='shared_tablet_merge'").get()) {
      this.db.run("ALTER TABLE page_floors ADD COLUMN shared_tablet_merge INTEGER NOT NULL DEFAULT 0");
    }

    // Existing change sequence covers normal page writes. Track independent
    // changes transactionally (including DELETE and same-name replacement), so
    // an unchanged recovery sweep does not have to scan a user's library.
    for (const table of ["assets", "overlays", "page_snapshots"]) {
      for (const [event, row] of [["INSERT", "NEW"], ["UPDATE", "NEW"], ["DELETE", "OLD"]]) {
        this.db.run(`
          CREATE TRIGGER IF NOT EXISTS recovery_epoch_${table}_${event}
          AFTER ${event} ON ${table} BEGIN
            INSERT INTO recovery_epochs (user_id, epoch) VALUES (${row}.user_id, 1)
            ON CONFLICT(user_id) DO UPDATE SET epoch=epoch+1;
          END;
        `);
      }
    }
    this.initUsageTracking();
    initAccountPurge(this.db);
    this.reclaimOrphanBlobs();
  }

  isAccountFenced(userId: string): boolean {
    return this.deletionHolds.has(userId) || isAccountFenced(this.db, userId);
  }

  holdAccountDeletion(userId: string): void {
    this.deletionHolds.add(userId);
  }

  releaseAccountDeletion(userId: string): void {
    this.deletionHolds.delete(userId);
  }

  guardDeletionLedgerStartup(dbPath: string, env: NodeJS.ProcessEnv, witness?: WitnessSnapshot): void {
    try {
      guardDeletionLedgerStartup(this.db, dbPath, this.filesDir, env, witness);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  stageAccountPurge(userId: string, providerTag?: string): void {
    stageAccountPurge(this.db, userId, providerTag);
  }

  close(): void {
    this.db.close();
  }

  setStorageHeadroom(reserve: number): void {
    this.storageReserve = reserve;
  }

  hasDatabaseHeadroom(incoming = 0): boolean {
    return this.dbPath === ":memory:" || (
      hasStorageHeadroom(this.dbPath, this.storageReserve, incoming) &&
      hasStorageHeadroom(dirname(this.dbPath), this.storageReserve, incoming)
    );
  }

  private requireDatabaseHeadroom(incoming = 0): void {
    if (!this.hasDatabaseHeadroom(incoming)) throw new StorageHeadroomError(this.dbPath);
  }

  manualDeletion(user: string, providerTag: string): { completed: boolean } | null {
    const row = this.db.query<{ completed_at: number | null }, [string, string]>(
      "SELECT completed_at FROM account_manual_deletions WHERE user_id=? AND provider_tag=?",
    ).get(user, providerTag);
    return row ? { completed: row.completed_at !== null } : null;
  }

  drainAccountPurge(userId: string): { removed: number; remaining: number } {
    const capsules = this.retentionArchiveRequested ? this.externalCapsuleDirectory() ?? false : this.capsuleDirectory();
    return drainAccountPurge(this.db, this.filesDir, userId, capsules);
  }

  dueManualDeletions(providerTag: string, now: number): string[] {
    return this.db.query<{ user_id: string }, [string, number]>(
      "SELECT user_id FROM account_manual_deletions WHERE provider_tag=? AND completed_at IS NULL AND due_at<=? ORDER BY due_at LIMIT 4",
    ).all(providerTag, now).map(({ user_id }) => user_id);
  }

  claimManualDeletion(user: string, providerTag: string, now: number, base: number): boolean {
    // Claim only an explicitly pending, fenced subject. The timed claim keeps
    // concurrent or restarted workers bounded; provider deletion is idempotent.
    return this.db.query<{ attempts: number }, [number, number, string, number, string]>(`
      UPDATE account_manual_deletions
      SET due_at = ?1 + min(3600000, ?2 * (1 << min(attempts, 7))), attempts=attempts+1
      WHERE user_id=?3 AND completed_at IS NULL AND due_at<=?4 AND provider_tag=?5
      AND EXISTS (SELECT 1 FROM account_purge_fences WHERE user_id=?3)
      RETURNING attempts
    `).get(now, base, user, now, providerTag) !== null;
  }

  continueManualDeletion(user: string, providerTag: string): void {
    this.db.run("UPDATE account_manual_deletions SET attempts=0, due_at=? WHERE user_id=? AND provider_tag=? AND completed_at IS NULL",
      [Date.now(), user, providerTag]);
  }

  completeManualDeletion(user: string, providerTag: string): void {
    durableAccountWrite(this.db, () => this.db.run(
      "UPDATE account_manual_deletions SET completed_at=? WHERE user_id=? AND provider_tag=? AND completed_at IS NULL",
      [Date.now(), user, providerTag],
    ));
  }

  // ----- per-user storage usage (two classes) -----

  /**
   * Maintain a per-user per-class byte counter in `user_usage` via triggers on
   * the blob tables, so quota checks are O(1) instead of summing every blob per
   * write. Each table feeds one class (USAGE_TABLES): files -> sources, else
   * created. Backfilled once from existing rows. INSERT OR REPLACE fires
   * DELETE+INSERT, so the AFTER triggers stay exact across overwrites.
   */
  private initUsageTracking(): void {
    this.db.transaction(() => {
      this.db.run(
        `CREATE TABLE IF NOT EXISTS user_usage (
                user_id TEXT NOT NULL, class TEXT NOT NULL,
                bytes INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (user_id, class)
            )`,
      );
      // Older triggers omit snapshot metadata or the native stroke fingerprint.
      for (const event of ["ai", "ad", "au"]) {
        this.db.run(`DROP TRIGGER IF EXISTS page_snapshots_usage_${event}`);
        this.db.run(`DROP TRIGGER IF EXISTS page_native_ink_origin_seen_usage_${event}`);
      }
      for (const [table, column, cls] of USAGE_TABLES) {
        ensureUsageTriggers(this.db, table, cls,
          this.usageSize(table, column, "OLD."), this.usageSize(table, column, "NEW."));
      }
      this.recomputeUsage();
    }).immediate();
  }

  private usageSize(table: string, column: string | null, prefix: "" | "OLD." | "NEW." = ""): string {
    if (table === "page_ops") return opUsageSize(this.opColumn, prefix);
    if (table === "page_snapshots") return snapshotUsageSize(prefix);
    if (table === "page_native_ink_origin_seen") {
      return `(${storageBytes(null, prefix)} + COALESCE(length(${prefix}geometry), 0))`;
    }
    return storageBytes(column, prefix);
  }

  /** Rebuild every user_usage counter from the actual table sums. */
  private recomputeUsage(): void {
    this.db.transaction(() => {
      this.db.run("DELETE FROM user_usage");
      for (const [table, column, cls] of USAGE_TABLES) {
        this.db.run(
          `INSERT INTO user_usage(user_id, class, bytes)
             SELECT user_id, '${cls}', COALESCE(SUM(${this.usageSize(table, column)}), 0)
             FROM ${table} GROUP BY user_id
           ON CONFLICT(user_id, class) DO UPDATE SET bytes = bytes + excluded.bytes`,
        );
      }
    })();
  }

  /** Bytes a user currently stores in ONE class ('created' = pages, ops,
   *  snapshots, overlays, assets, thumbnails, templates; 'sources' = document
   *  source files). */
  usageBytes(user: string, cls: StorageClass): number {
    const row = this.db
      .query("SELECT bytes FROM user_usage WHERE user_id=? AND class=?")
      .get(user, cls) as { bytes: number } | null;
    return row?.bytes ?? 0;
  }

  private storedDocumentIds(user: string) {
    const queries = USAGE_TABLES.filter(([table]) => table !== "templates")
      .map(([table]) => `SELECT doc FROM ${table} WHERE user_id=?1`);
    return new Set(this.db.query<{ doc: string }, [string]>(queries.join(" UNION ")).all(user).map(row => row.doc));
  }

  /** Hash payloads one at a time. The tablet can confirm image bytes while
   * only another relay copy can confirm the write state for that filename. */
  *retainedAssets(user: string, doc: string, page: string) {
    type Asset = Record<string, unknown> & { file: string; bytes: Uint8Array; etag: string | null };
    for (const row of this.db.query<Asset, [string, string, string]>(
      "SELECT * FROM assets WHERE user_id=? AND doc=? AND page=? ORDER BY file",
    ).iterate(user, doc, page)) {
      const sha256 = sha256hex(row.bytes);
      if (row.etag !== null && row.etag !== sha256) throw new Error("Page asset integrity mismatch");
      yield { name: row.file, sha256, metadata: retainedFields(row, "bytes") };
    }
  }

  /** Exact editable history of a captured document. Absolute blob names do
   * not belong to the fingerprint because a restore can relocate them. */
  documentHistoryDigest(user: string, doc: string): string {
    const hash = new Bun.CryptoHasher("sha256");
    const include = (value: unknown) => hash.update(JSON.stringify(value) + "\n");
    for (const row of this.db.query<StoredOp & { page: string; seq: number; author: string | null; ts: number }, [string, string]>(
      `SELECT page, seq, author, ts, ${storedOpSelect(this.opColumn)}
       FROM page_ops WHERE user_id=? AND doc=? ORDER BY seq`,
    ).iterate(user, doc)) {
      include(["op", row.page, row.seq, row.author, row.ts, sha256hex(readStoredOp(row))]);
    }
    type Checkpoint = Record<string, unknown> & { page: string; seq: number; unmatched_ink_erases: string | null };
    for (const row of this.db.query<Checkpoint, [string, string]>(
      "SELECT * FROM page_snapshots WHERE user_id=? AND doc=? ORDER BY seq",
    ).iterate(user, doc)) {
      const bytes = this.getSnapshotBytes(user, doc, row.page, row.seq, true);
      if (!bytes) throw new CheckpointUnavailableError();
      storedUnmatchedErases(row.unmatched_ink_erases);
      // Future checkpoint fields can change replay without changing the blob.
      // Only the on-disk location is specific to this copy.
      include(["snapshot", retainedFields(row, "path"), sha256hex(bytes)]);
    }
    // These rows govern which historical heads may be published, retried or
    // pulled, and whether a tablet may retire pages during reconciliation.
    for (const [table, order] of [
      ["page_floors", "page"],
      ["changes", "seq"],
      ["device_doc_manifests", "device"],
      ["sync_exclusions", "doc"],
      ["device_excluded_present", "device"],
      ["web_opens", "doc"],
      ["page_native_branch_receipts", "page, capture_id"],
      ["page_snapshot_receipts", "page, publication_id"],
      ["page_op_batch_receipts", "page, batch_id"],
      ["duplicate_recoveries", "doc"],
    ] as const) {
      for (const row of this.db.query<Record<string, unknown>, [string, string]>(
        `SELECT * FROM ${table} WHERE user_id=? AND doc=? ORDER BY ${order}`,
      ).iterate(user, doc)) {
        include([table, retainedFields(row)]);
      }
    }
    if (this.hasDocumentImports) {
      const receipt = this.db.query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM document_imports WHERE user_id=? AND doc=?",
      ).get(user, doc);
      if (receipt) include(["document_imports", retainedFields(receipt)]);
    }
    const retired = this.db.query<{ pages: string }, [string]>(
      "SELECT retired_notebook_pages AS pages FROM documents WHERE user_id=?",
    ).get(user);
    include(["retired", JSON.parse(retired?.pages ?? "{}")[doc] ?? []]);
    // A checkpoint may supersede a legacy page or overlay in the current
    // projection. Recovery still needs to preserve those rows.
    for (const table of ["pages", "thumbnails"] as const) {
      for (const row of this.db.query<Record<string, unknown> & { bytes: Uint8Array; etag?: string | null }, [string, string]>(
        `SELECT * FROM ${table} WHERE user_id=? AND doc=? ORDER BY page`,
      ).iterate(user, doc)) {
        const content = sha256hex(row.bytes);
        const expected = table === "pages" ? row.revision : row.etag;
        if (expected != null && expected !== content) throw new Error("Retained page data integrity mismatch");
        include([table, retainedFields(row, "bytes"), content]);
      }
    }
    for (const row of this.db.query<{ page: string; json: string }, [string, string]>(
      "SELECT page, json FROM overlays WHERE user_id=? AND doc=? ORDER BY page",
    ).iterate(user, doc)) include(["overlay", row.page, row.json]);
    return hash.digest("hex");
  }

  setRetentionArchiveDirectory(directory: string): void {
    this.retentionArchiveRequested = true;
    if (!isAbsolute(directory) || !lstatSync(directory).isDirectory()) {
      throw new Error("Cold archive directory must be an existing absolute directory");
    }
    const archive = realpathSync(directory);
    const overlaps = (left: string, right: string) => {
      const within = (parent: string, child: string) => {
        const path = relative(parent, child);
        return !path || path !== ".." && !path.startsWith("../") && !isAbsolute(path);
      };
      return within(left, right) || within(right, left);
    };
    if (overlaps(archive, realpathSync(this.filesDir)) ||
      this.dbPath !== ":memory:" && overlaps(archive, realpathSync(dirname(this.dbPath)))) {
      throw new Error("Cold archive directory must be separate from primary relay data");
    }
    const owner = join(archive, ".weft-retention-owner");
    const identity = this.db.transaction(() => {
      const current = this.db.query<{ value: string }, [string]>("SELECT value FROM config WHERE key=?").get(RETENTION_CAPSULE_STORAGE_KEY);
      if (current) return current.value;
      if (existsSync(owner)) throw new Error("Cold archive directory belongs to another relay");
      const value = crypto.randomUUID();
      this.db.run("INSERT INTO config(key,value) VALUES (?,?)", [RETENTION_CAPSULE_STORAGE_KEY, value]);
      return value;
    }).immediate();
    if (!existsSync(owner)) {
      const capsules = new Map(this.db.query<{ id: string; size: number; digest: string }, []>(
        "SELECT capsule_id AS id,capsule_size AS size,capsule_digest AS digest FROM document_retention WHERE capsule_id IS NOT NULL",
      ).all().map(row => [row.id, row]));
      if (readdirSync(archive).some(name => /^[0-9a-f]{64}$/.test(name) && !capsules.has(name))) {
        throw new Error("Unowned cold archive directory contains unrelated capsules");
      }
      const buffer = new Uint8Array(128 * 1024);
      for (const { id, size, digest } of capsules.values()) {
        const path = capsulePath(archive, id);
        const blob = lstatSync(path, { throwIfNoEntry: false });
        if (!blob?.isFile()) throw new Error("Cold archive directory is missing a referenced capsule");
        verifyAndSyncBlob(path, size, digest, buffer);
      }
      try {
        writeFileSync(owner, identity, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    if (!lstatSync(owner).isFile() || readFileSync(owner, "utf8") !== identity) {
      throw new Error("Cold archive directory belongs to another relay");
    }
    this.syncPath(owner);
    this.syncPath(archive);
    this.reclaimOrphanRetentionCapsules(archive);
    this.retentionArchive = { directory: archive, identity };
  }

  private reclaimOrphanRetentionCapsules(directory: string): void {
    this.db.transaction(() => {
      const known = new Set(this.db.query<{ name: string }, []>(
        `SELECT capsule_id AS name FROM document_retention WHERE capsule_id IS NOT NULL
          UNION SELECT name FROM account_purge_files WHERE folder='capsules'`,
      ).all().map(({ name }) => name));
      for (const file of readdirSync(directory)) {
        if (/^[0-9a-f]{64}$/.test(file) && !known.has(file)) this.removeRetentionCapsule(directory, file);
      }
    }).immediate();
  }

  private capsuleDirectory(): string | null {
    const external = this.externalCapsuleDirectory();
    if (external) return external;
    const restored = join(this.filesDir, "capsules");
    return lstatSync(restored, { throwIfNoEntry: false })?.isDirectory() ? restored : null;
  }

  private externalCapsuleDirectory(): string | null {
    const archive = this.retentionArchive;
    if (!archive) return null;
    const owner = join(archive.directory, ".weft-retention-owner");
    try {
      if (lstatSync(archive.directory).isDirectory() && lstatSync(owner).isFile() &&
        readFileSync(owner, "utf8") === archive.identity) return archive.directory;
    } catch {}
    return null;
  }

  private removeRetentionCapsule(directory: string, id: string): void {
    try {
      rmSync(capsulePath(directory, id), { force: true });
      this.syncPath(directory);
    } catch {
      // A missing key already makes the leftover ciphertext unusable.
      console.error("weft-cloud: cold capsule cleanup deferred");
    }
  }

  requestRetentionSource(user: string, doc: string): boolean {
    return this.db.run(`UPDATE document_retention SET source_requested=1
      WHERE user_id=? AND doc=? AND status='ready' AND source_missing=1`, [user, doc]).changes > 0;
  }

  retentionSourceRequests(user: string, eligible?: ReadonlySet<string>): string[] {
    if (!this.hasRetention || eligible?.size === 0) return [];
    const filtered = eligible ? JSON.stringify([...eligible]) : null;
    return this.db.query<{ doc: string }, [string, string | null]>(
      `SELECT doc FROM document_retention WHERE user_id=?1 AND status='ready' AND source_requested=1
       AND (?2 IS NULL OR doc IN (SELECT value FROM json_each(?2))) ORDER BY doc LIMIT 12`,
    ).all(user, filtered).map(({ doc }) => doc);
  }

  setRetentionCaps(accounts: Iterable<string>, bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error("Retention cap must be a positive safe integer");
    this.db.transaction(() => {
      this.db.run("CREATE TEMP TABLE IF NOT EXISTS retention_caps(user_id TEXT PRIMARY KEY, bytes INTEGER NOT NULL)");
      this.db.run("DELETE FROM retention_caps");
      const insert = this.db.query("INSERT OR IGNORE INTO retention_caps(user_id,bytes) VALUES (?,?)");
      for (const account of accounts) insert.run(account, bytes);
      for (const [event, growth] of [["INSERT", "NEW.bytes>0"], ["UPDATE OF bytes", "NEW.bytes>OLD.bytes"]]) {
        const trigger = event === "INSERT" ? "insert" : "update";
        this.db.run(`CREATE TEMP TRIGGER IF NOT EXISTS retention_cap_${trigger}
          AFTER ${event} ON main.user_usage WHEN ${growth} AND (
            SELECT COALESCE(SUM(bytes), 0) FROM main.user_usage WHERE user_id=NEW.user_id
          ) > (SELECT bytes FROM retention_caps WHERE user_id=NEW.user_id)
          BEGIN SELECT RAISE(ABORT, '${RETENTION_QUOTA_ERROR}'); END`);
      }
    }).immediate();
    this.retentionCapsConfigured = true;
  }

  private retentionCap(user: string): number | null {
    return this.retentionCapsConfigured
      ? this.db.query<{ bytes: number }, [string]>("SELECT bytes FROM retention_caps WHERE user_id=?").get(user)?.bytes ?? null
      : null;
  }

  retentionState(user: string, doc: string): RetentionState | null {
    return this.retentionRow(user, doc)?.status ?? null;
  }

  private retentionRow(user: string, doc: string): RetentionRow | null {
    if (!this.hasRetention) return null;
    return this.db.query<RetentionRow, [string, string]>(
      "SELECT status, last_opened, observed_open, native, verified_at, pending_open_at, pending_open_digest, capsule_id, capsule_key, capsule_size, capsule_digest FROM document_retention WHERE user_id=? AND doc=?",
    ).get(user, doc);
  }

  retentionStates(user: string): Record<string, "on-tablet" | "fetching"> {
    if (!this.hasRetention) return {};
    return Object.fromEntries(this.db.query<{ doc: string; status: "on-tablet" | "fetching" }, [string]>(
      "SELECT doc, status FROM document_retention WHERE user_id=? AND status!='ready'",
    ).all(user).map(({ doc, status }) => [doc, status]));
  }

  seedRetentionDocuments(user: string, docs: readonly { id: string; lastOpened?: unknown }[], now: number): void {
    if (!docs.length) return;
    this.db.transaction(() => {
      if (this.isAccountFenced(user)) return;
      const catalogue = new Set(retentionCatalogue(this, user).map(doc => doc.id));
      const stored = this.storedDocumentIds(user);
      const insert = this.db.query(
        "INSERT OR IGNORE INTO document_retention(user_id, doc, status, last_opened, observed_open) VALUES (?,?,?,?,?)",
      );
      for (const { id, lastOpened } of docs) {
        if (!catalogue.has(id) || stored.has(id) ||
          this.db.query("SELECT 1 FROM document_imports WHERE user_id=? AND doc=?").get(user, id)) continue;
        const opened = typeof lastOpened === "number" && Number.isSafeInteger(lastOpened) &&
          lastOpened >= 0 && lastOpened <= now ? lastOpened : null;
        const status = opened !== null && now - opened < RETENTION_WINDOW_MS ? "fetching" : "on-tablet";
        insert.run(user, id, status, status === "fetching" ? opened : null, opened);
      }
    }).immediate();
  }

  requestRetentionOpen(user: string, doc: string, page: string, now: number): boolean {
    return this.db.transaction(() => {
      const row = this.retentionRow(user, doc);
      if (this.isAccountFenced(user) || row && row.status !== "ready") return false;
      const entry = retentionCatalogue(this, user).find(item => item.id === doc);
      if (!entry?.pages?.some(item => item.id === page)) return false;
      const sources = this.sourceRow(user, doc)?.size ?? 0;
      const proof = retentionProof(this, user, entry, sources, { verifySource: false });
      if (!proof) return false;
      this.db.run(`INSERT INTO document_retention(user_id,doc,status,pending_open_at,pending_open_digest)
        VALUES (?,?,'ready',?,?) ON CONFLICT(user_id,doc) DO UPDATE SET
        pending_open_at=excluded.pending_open_at, pending_open_digest=excluded.pending_open_digest`,
      [user, doc, now, proof.editable]);
      return true;
    }).immediate();
  }

  recordRetentionSync(user: string, doc: string, proof: RetentionSyncProof, now: number): boolean {
    if (proof?.pendingEdits !== false || !Array.isArray(proof.pages)) return false;
    return this.db.transaction(() => {
      const row = this.retentionRow(user, doc);
      if (this.isAccountFenced(user) || row && (row.status === "on-tablet" || hasCapsuleMetadata(row))) return false;
      const entry = retentionCatalogue(this, user).find(item => item.id === doc);
      if (!entry) return false;
      const sources = this.sourceRow(user, doc)?.size ?? 0;
      const expected = retentionProof(this, user, entry, sources, { verifySource: false });
      if (!expected || expected.sourceSha256 !== proof.sourceSha256 || expected.pages.length !== proof.pages.length) {
        return false;
      }
      const observed = new Map(proof.pages.map(page => [page?.id, page]));
      for (const page of expected.pages) {
        const tablet = observed.get(page.id);
        if (!tablet || tablet.sha256 !== page.sha256 || !Array.isArray(tablet.assets) ||
          tablet.assets.length !== page.assets.length) return false;
        const assets = new Map(tablet.assets.map(asset => [asset?.name, asset?.sha256]));
        if (page.assets.some(asset => assets.get(asset.name) !== asset.sha256)) return false;
      }

      // A fresh online open must advance the tablet's monotone local marker.
      // Resending the last acknowledgement or a background inventory cannot
      // extend the window. A successful explicitly requested fetch starts it.
      const openedAt = proof.openedAt;
      const freshOpen = typeof openedAt === "number" && Number.isSafeInteger(openedAt) &&
        openedAt >= 0 && openedAt <= now && now - openedAt <= RETENTION_PROOF_FRESH_MS &&
        openedAt > (row?.observed_open ?? -1);
      const webOpened = row?.pending_open_at != null && row.pending_open_at <= now &&
        now - row.pending_open_at <= RETENTION_PROOF_FRESH_MS && row.pending_open_digest === expected.editable;
      const fetched = row?.status === "fetching" && row.last_opened === null;
      const completedAt = freshOpen || webOpened || fetched ? now : row?.last_opened ?? null;
      this.db.run(`INSERT INTO document_retention(user_id, doc, status, last_opened, observed_open, native, verified_at)
        VALUES (?,?,'ready',?,?,?,?) ON CONFLICT(user_id,doc) DO UPDATE SET
        status='ready', last_opened=excluded.last_opened, observed_open=excluded.observed_open,
        native=excluded.native, verified_at=excluded.verified_at, pending_open_at=NULL, pending_open_digest=NULL, pressure_requested_at=NULL`,
      [user, doc, completedAt, freshOpen ? openedAt : row?.observed_open ?? null, expected.native, now]);
      return true;
    }).immediate();
  }

  retentionNeedsProof(user: string, now: number, limit = 10, eligible?: ReadonlySet<string>): string[] {
    if (eligible?.size === 0) return [];
    const filtered = eligible ? JSON.stringify([...eligible]) : null;
    return this.db.transaction(() => {
      const stale = this.db.query<{ doc: string }, [string, number, number, number, string | null, number]>(
        `SELECT doc FROM document_retention WHERE user_id=?1 AND status='ready'
         AND ((last_opened<=?2 AND (verified_at IS NULL OR verified_at NOT BETWEEN ?3 AND ?4))
           OR pending_open_at BETWEEN ?3 AND ?4 OR pressure_requested_at BETWEEN ?3 AND ?4)
         AND (?5 IS NULL OR doc IN (SELECT value FROM json_each(?5)))
         ORDER BY last_proof_requested NULLS FIRST, last_opened, doc LIMIT ?6`,
      ).all(user, now - RETENTION_WINDOW_MS, now - RETENTION_PROOF_FRESH_MS, now, filtered,
        Math.min(Math.max(0, Math.trunc(limit) || 0), 100));
      const touch = this.db.query("UPDATE document_retention SET last_proof_requested=? WHERE user_id=? AND doc=?");
      if (this.isAccountFenced(user)) return [];
      return stale.map(({ doc }) => {
        touch.run(now, user, doc);
        return doc;
      });
    }).immediate();
  }

  private independentRetentionStore(other: CloudStore): boolean {
    if (!other.readOnly || other === this || this.dbPath === ":memory:") return false;
    const distinct = (a: string, b: string) => {
      const left = statSync(realpathSync(a));
      const right = statSync(realpathSync(b));
      return left.dev !== right.dev || left.ino !== right.ino;
    };
    return distinct(this.dbPath, other.dbPath) && distinct(this.filesDir, other.filesDir);
  }

  private *retentionPayloadRows(table: RetainedPayloadTable, user: string, doc: string) {
    if (table === "page_ops") {
      for (const row of this.db.query<StoredOp & RetainedPayloadRow, [string, string]>(
        `SELECT seq,user_id,doc,page,author,ts,${storedOpSelect(this.opColumn)} FROM page_ops
         WHERE user_id=? AND doc=? ORDER BY seq`,
      ).iterate(user, doc)) {
        const { op, rawLength, ...fields } = row;
        yield { ...fields, op: readStoredOp({ op, rawLength }) };
      }
      return;
    }
    yield* this.db.query<RetainedPayloadRow, [string, string]>(
      `SELECT * FROM ${table} WHERE user_id=? AND doc=? ORDER BY ${{
        pages: "page", overlays: "page", assets: "page, file", thumbnails: "page",
        page_snapshots: "seq", page_legacy_snapshot_recovery: "seq", files: "doc",
        page_snapshot_receipts: "page, publication_id", page_op_batch_receipts: "page, batch_id",
        page_native_branch_receipts: "page, capture_id",
      }[table]}`,
    ).iterate(user, doc);
  }

  private retentionPayloadDigest(user: string, entry: RetentionDocument) {
    const doc = entry.id;
    const sourceBytes = this.sourceRow(user, doc)?.size ?? 0;
    const proof = retentionProof(this, user, entry, sourceBytes);
    if (!proof) return null;
    const hash = new Bun.CryptoHasher("sha256");
    const include = (value: unknown) => hash.update(JSON.stringify(value) + "\n");
    include([entry, proof.editable, this.documentHistoryDigest(user, doc)]);
    const pages = new Set(entry.pages?.map(page => page.id));
    for (const [table, order] of [
      ["page_native_observations", "page, device"],
      ["page_asset_observations", "page, device"],
      ["page_asset_lineage", "page"],
    ]) {
      for (const row of this.db.query<Record<string, unknown>, [string, string]>(
        `SELECT * FROM ${table} WHERE user_id=? AND doc=? ORDER BY ${order}`,
      ).iterate(user, doc)) {
        if (!pages.has(String(row.page))) return null;
        include([table, retainedFields(row)]);
      }
    }
    // Match the exact rows that will be deleted and restored. This also
    // checks legacy recovery bytes not included in the current page view.
    for (const table of RETAINED_PAYLOAD_TABLES) {
      for (const row of this.retentionPayloadRows(table, user, doc)) {
        if (row.page !== undefined && table !== "page_legacy_snapshot_recovery" && !pages.has(String(row.page))) return null;
        for (const value of Object.keys(row)) {
          const bytes = row[value];
          if (bytes instanceof Uint8Array) row[value] = sha256hex(bytes);
        }
        include([table, retainedFields(row, "path")]);
      }
    }
    return { native: proof.native, digest: hash.digest("hex") };
  }

  private compareRetentionArchive(user: string, doc: string, archive: CloudStore, native: string, proofFiles?: SourceStamp[]) {
    const current = retentionCatalogue(this, user).find(entry => entry.id === doc);
    const captured = retentionCatalogue(archive, user).find(entry => entry.id === doc);
    if (!current || !captured || !isDeepStrictEqual(current, captured)) return false;
    const files: SourceStamp[] = [];
    for (const table of ["files", "page_snapshots"] as const) {
      const archived = [...archive.retentionPayloadRows(table, user, doc)];
      const liveRows = [...this.retentionPayloadRows(table, user, doc)];
      for (const [index, row] of liveRows.entries()) {
        const folder = table === "page_snapshots" ? "snapshots" : "";
        const thisPath = this.storedBlobPath(String(row.path), folder);
        const copyPath = archive.storedBlobPath(String(archived[index]?.path), folder);
        if (!thisPath || !copyPath) return false;
        const a = statSync(thisPath);
        const b = statSync(copyPath);
        if (a.dev === b.dev && a.ino === b.ino) return false;
        if (proofFiles) {
          if (proofFiles.length + files.length + 2 > 4096) return false;
          files.push(sourceStamp(thisPath), sourceStamp(copyPath));
        }
      }
    }
    const live = this.retentionPayloadDigest(user, current);
    const copy = archive.retentionPayloadDigest(user, captured);
    if (!live || live.native !== native || copy?.digest !== live.digest) return false;
    if (proofFiles) {
      if (!sourceStampsMatch(files)) return false;
      proofFiles.push(...files);
    }
    return true;
  }

  private *retentionCapsuleFrames(user: string, entry: RetentionDocument): Generator<CapsuleFrame> {
    const doc = entry.id;
    const tabletPdf = entry.type === "pdf" && !this.importedPdf(user, doc);
    yield { kind: CAPSULE_HEADER, bytes: Buffer.from(JSON.stringify(entry)) };
    for (const table of RETAINED_PAYLOAD_TABLES) {
      // Expiry just proved this PDF exists on the tablet byte-for-byte. Keep
      // editable relay history here and let the device re-upload its source.
      // Browser-imported originals still travel with their recovery rows.
      if (table === "files" && tabletPdf) continue;
      for (const row of this.retentionPayloadRows(table, user, doc)) {
        const snapshot = table === "page_snapshots";
        const blob = snapshot || table === "files";
        const path = blob ? this.storedBlobPath(String(row.path), snapshot ? "snapshots" : "") : null;
        if (blob && !path) throw new Error("Invalid cold capsule blob path");
        delete row.path;
        const fields = Object.entries(row).map(([name, value]) => [
          name, value instanceof Uint8Array ? { base64: Buffer.from(value).toString("base64") } : value,
        ]);
        yield { kind: CAPSULE_ROW, bytes: Buffer.from(JSON.stringify([table, fields])) };
        if (!path) continue;
        const fd = openSync(path, "r");
        try {
          const buffer = Buffer.alloc(128 * 1024);
          for (let count; (count = readSync(fd, buffer)) > 0;) {
            yield { kind: CAPSULE_CHUNK, bytes: buffer.subarray(0, count) };
          }
        } finally {
          closeSync(fd);
        }
        yield { kind: CAPSULE_BLOB_END, bytes: Buffer.alloc(0) };
      }
    }
  }

  private restoreCapsuleRows(user: string, doc: string, frames: Generator<CapsuleFrame>, retired: ReadonlySet<string>,
    staged: { path: string; snapshot: boolean }[]) {
    for (const frame of frames) {
      if (frame.kind !== CAPSULE_ROW) throw new Error("Invalid cold capsule row");
      const [table, fields] = JSON.parse(frame.bytes.toString()) as [
        RetainedPayloadTable, [string, SQLQueryBindings | { base64: string }][],
      ];
      if (!RETAINED_PAYLOAD_TABLES.includes(table)) throw new Error("Invalid archived table");
      const data: RetainedPayloadRow = Object.fromEntries(fields.map(([key, value]) => [
        key, value !== null && typeof value === "object" && "base64" in value && typeof value.base64 === "string"
          ? Buffer.from(value.base64, "base64") : value as SQLQueryBindings,
      ]));
      if (data.user_id !== user || data.doc !== doc) throw new Error("Cold capsule row ownership mismatch");
      const skip = data.page !== undefined && retired.has(String(data.page));
      const snapshot = table === "page_snapshots";
      if (snapshot || table === "files") {
        let fd: number | undefined;
        let size = 0;
        const hash = new Bun.CryptoHasher("sha256");
        try {
          if (!skip) {
            const dir = snapshot ? join(this.filesDir, "snapshots") : this.filesDir;
            mkdirSync(dir, { recursive: true });
          if (typeof data.size !== "number" || !Number.isSafeInteger(data.size) || data.size < 0) throw new Error("Invalid cold capsule blob size");
          requireStorageHeadroom(dir, this.storageReserve, data.size);
            const path = join(dir, sha256hex(Buffer.from(crypto.randomUUID())));
            fd = openSync(path, "wx", 0o600);
            data.path = path;
            staged.push({ path, snapshot });
          }
          for (;;) {
            const blob = frames.next().value;
            if (!blob || blob.kind === CAPSULE_BLOB_END && blob.bytes.length) throw new Error("Invalid cold capsule blob");
            if (blob.kind === CAPSULE_BLOB_END) break;
            if (blob.kind !== CAPSULE_CHUNK) throw new Error("Invalid cold capsule chunk");
            hash.update(blob.bytes);
            size += blob.bytes.length;
          if (typeof data.size !== "number" || size > data.size) throw new Error("Cold capsule blob exceeds its saved size");
            if (fd !== undefined) {
              let offset = 0;
              while (offset < blob.bytes.length) offset += writeSync(fd, blob.bytes, offset, blob.bytes.length - offset);
            }
          }
          const expected = snapshot ? data.sha256 : data.etag;
          if (data.size !== size || expected && expected !== hash.digest("hex")) throw new Error("Cold capsule blob mismatch");
          if (fd !== undefined) fsyncSync(fd);
        } finally {
          if (fd !== undefined) closeSync(fd);
        }
      }
      if (skip) continue;
      this.requireDatabaseHeadroom(frame.bytes.length);
      if (table === "page_ops") {
        if (!(data.op instanceof Uint8Array)) throw new Error("Cold capsule operation is invalid");
        if (this.opColumn === "stored_op") {
          const stored = packOp(this.opColumn, data.op);
          delete data.op;
          data.stored_op = stored.op;
          data.op_raw_len = stored.rawLength;
        }
      }
      const keys = Object.keys(data).map(key => '"' + key.replaceAll('"', '""') + '"');
      this.db.run(`INSERT INTO ${table}(${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`, Object.values(data));
    }
  }

  private expiryEvidence(user: string, doc: string, now: number): string | null {
    const row = this.retentionRow(user, doc);
    return row?.native && row.status === "ready" && !hasCapsuleMetadata(row) && row.last_opened !== null &&
      now - row.last_opened >= RETENTION_WINDOW_MS && row.verified_at !== null && row.verified_at <= now &&
      now - row.verified_at <= RETENTION_PROOF_FRESH_MS ? row.native : null;
  }

  retentionCanExpire(user: string, doc: string, now: number): boolean {
    return this.expiryEvidence(user, doc, now) !== null;
  }

  expireRetentionDocument(user: string, doc: string, now: number, archive: CloudStore) {
    const directory = this.externalCapsuleDirectory();
    if (!directory || !hasStorageHeadroom(directory, this.storageReserve)) return null;
    let capsule: Capsule | undefined;
    const retired: { path: string; snapshot: boolean }[] = [];
    let result;
    try {
      result = withFullDurability(this.db, () => this.db.transaction(() => {
        const native = this.expiryEvidence(user, doc, now);
        if (!native || this.isAccountFenced(user)) return null;
        try {
          if (!this.independentRetentionStore(archive) ||
            !archive.db.transaction(() => this.compareRetentionArchive(user, doc, archive, native))()) return null;
        } catch {
          return null;
        }
        const hasBytes = USAGE_TABLES.some(([table, column]) => table !== "templates" && this.db.query(
          `SELECT 1 FROM ${table} WHERE user_id=? AND doc=? AND ${this.usageSize(table, column)} > 0 LIMIT 1`,
        ).get(user, doc));
        if (!hasBytes) return null;
        const entry = retentionCatalogue(this, user).find(item => item.id === doc);
        if (!entry) return null;
        capsule = writeCapsule(directory, user, doc, this.retentionCapsuleFrames(user, entry), this.storageReserve);
        for (const _frame of readCapsule(directory, user, doc, capsule)) { /* authenticate the complete capsule */ }
        const before = { created: this.usageBytes(user, "created"), sources: this.usageBytes(user, "sources") };
        for (const table of RETAINED_PAYLOAD_TABLES) {
          if (table === "files" || table === "page_snapshots") {
            for (const row of this.retentionPayloadRows(table, user, doc)) {
              retired.push({ path: String(row.path), snapshot: table === "page_snapshots" });
            }
          }
          this.db.run(`DELETE FROM ${table} WHERE user_id=? AND doc=?`, [user, doc]);
        }
        const reclaimed = {
          created: before.created - this.usageBytes(user, "created"),
          sources: before.sources - this.usageBytes(user, "sources"),
        };
        this.db.run(`UPDATE document_retention SET status='on-tablet', capsule_id=?, capsule_key=?,
          capsule_size=?, capsule_digest=?, source_requested=0 WHERE user_id=? AND doc=?`,
          [capsule.id, capsule.key, capsule.size, capsule.digest, user, doc]);
        return reclaimed;
      }).immediate());
    } catch {
      if (capsule) {
        try {
          if (this.retentionRow(user, doc)?.capsule_id !== capsule.id) this.removeRetentionCapsule(directory, capsule.id);
        } catch {}
      }
      return null;
    }
    if (result) this.cleanupRetiredBlobs(retired);
    return result;
  }

  startRetentionFetch(user: string, doc: string, limits?: Record<StorageClass, number>) {
    const staged: { path: string; snapshot: boolean }[] = [];
    const directory = this.capsuleDirectory();
    let consumed: string | undefined;
    try {
      const status = withFullDurability(this.db, () => this.db.transaction((): RetentionState | null => {
        const row = this.retentionRow(user, doc);
        if (!row || this.isAccountFenced(user)) return null;
        if (row.status !== "on-tablet") return row.status;
        const current = retentionCatalogue(this, user).find(entry => entry.id === doc);
        if (!current) return null;
        // An expired document keeps its last successful open. Any capsule
        // fields, even a partial record, must also take the recovery path.
        if (row.last_opened !== null || hasCapsuleMetadata(row)) {
          if (!directory || !row.capsule_id || !row.capsule_key || row.capsule_size === null || !row.capsule_digest) {
            return row.status;
          }
          const capsule: Capsule = { id: row.capsule_id, key: row.capsule_key, size: row.capsule_size, digest: row.capsule_digest };
          const frames = readCapsule(directory, user, doc, capsule);
          try {
            const header = frames.next().value;
            if (!header || header.kind !== CAPSULE_HEADER) return row.status;
            const entry = JSON.parse(header.bytes.toString()) as RetentionDocument;
            if (entry.id !== doc || !entry.pages || !current.pages || entry.type !== current.type) return row.status;
            if (entry.type === "pdf" && !canRestorePdfPages(entry, current)) return row.status;
            const activePages = new Set(current.pages.map(page => page.id));
            if (!activePages.size || activePages.size !== current.pages.length) return row.status;
            const stored = this.db.query<{ retired: string }, [string]>(
              "SELECT retired_notebook_pages AS retired FROM documents WHERE user_id=?",
            ).get(user);
            const retired: Record<string, string[]> = JSON.parse(stored?.retired ?? "{}");
            const retiredPages = new Set(Object.hasOwn(retired, doc) ? retired[doc] : []);
            if (entry.pages.some(({ id }) => !activePages.has(id) && !retiredPages.has(id))) return row.status;
            if (RETAINED_PAYLOAD_TABLES.some(table => !this.retentionPayloadRows(table, user, doc).next().done)) return row.status;
            this.restoreCapsuleRows(user, doc, frames, retiredPages, staged);
            if (limits && (["created", "sources"] as const).some(cls =>
              limits[cls] > 0 && this.usageBytes(user, cls) > limits[cls])) throw new Error(RETENTION_QUOTA_ERROR);
            if (staged.some(blob => blob.snapshot)) this.syncSnapshotDirectories();
            if (staged.some(blob => !blob.snapshot)) this.syncPath(this.filesDir);
            consumed = capsule.id;
          } finally {
            frames.return(undefined);
          }
        }
        this.db.run(`UPDATE document_retention SET status='fetching', last_opened=NULL,
          capsule_id=NULL, capsule_key=NULL, capsule_size=NULL, capsule_digest=NULL WHERE user_id=? AND doc=?`, [user, doc]);
        return "fetching";
      }).immediate());
      if (directory && consumed) this.removeRetentionCapsule(directory, consumed);
      return status;
    } catch (error) {
      // Never unlink a staged file when commit state cannot be established.
      for (const { path, snapshot } of staged) {
        try {
          const table = snapshot ? "page_snapshots" : "files";
          if (this.db.query(`SELECT 1 FROM ${table} WHERE path=?`).get(path)) continue;
          if (snapshot) this.removeSnapshotFile(path);
          else this.unlinkSource(path);
        } catch {}
      }
      if (isRetentionQuotaError(error) || isStorageCapacityError(error)) throw error;
      return this.retentionState(user, doc);
    }
  }

  /** Bytes a user stores across both classes (admin stats, new-user capacity
   *  check). */
  usageTotal(user: string): number {
    const row = this.db
      .query(
        "SELECT COALESCE(SUM(bytes), 0) AS total FROM user_usage WHERE user_id=?",
      )
      .get(user) as { total: number };
    return row.total;
  }

  /**
   * Per-document storage breakdown. Grouped into created blobs (pages +
   * overlays + assets + thumbnails), op log, snapshots, and the source file
   * (pdf/epub), kept separate because sources have their own quota class.
   * Byte totals are not evidence that a file can be read. Descending by total.
   * Per-user items with no doc (templates,
   * failure reports) aren't listed, so the sum can be slightly below the usage
   * counters.
   */
  usageByDoc(user: string): {
    doc: string;
    blobBytes: number;
    opsBytes: number;
    snapshotBytes: number;
    sourceBytes: number;
    totalBytes: number;
  }[] {
    const rows = this.db
      .query<
        { doc: string; blob: number; ops: number; snaps: number; src: number },
        [string, string, string, string, string, string, string]
      >(
        `SELECT doc,
                SUM(CASE WHEN src NOT IN ('ops','snaps','files') THEN n ELSE 0 END) AS blob,
                SUM(CASE WHEN src = 'ops' THEN n ELSE 0 END) AS ops,
                SUM(CASE WHEN src = 'snaps' THEN n ELSE 0 END) AS snaps,
                SUM(CASE WHEN src = 'files' THEN n ELSE 0 END) AS src
         FROM (
            SELECT doc, 'pages' AS src, COALESCE(SUM(LENGTH(bytes)),0) AS n FROM pages WHERE user_id=? GROUP BY doc
            UNION ALL
            SELECT doc, 'overlays', COALESCE(SUM(LENGTH(json)),0) FROM overlays WHERE user_id=? GROUP BY doc
            UNION ALL
            SELECT doc, 'assets', COALESCE(SUM(LENGTH(bytes)),0) FROM assets WHERE user_id=? GROUP BY doc
            UNION ALL
            SELECT doc, 'thumbs', COALESCE(SUM(LENGTH(bytes)),0) FROM thumbnails WHERE user_id=? GROUP BY doc
            UNION ALL
            SELECT doc, 'files', COALESCE(SUM(size),0) FROM files WHERE user_id=? GROUP BY doc
            UNION ALL
            SELECT doc, 'ops', COALESCE(SUM(${opUsageSize(this.opColumn)}),0) FROM page_ops WHERE user_id=? GROUP BY doc
            UNION ALL
            SELECT doc, 'snaps', COALESCE(SUM(${snapshotUsageSize()}),0) FROM page_snapshots WHERE user_id=? GROUP BY doc
         )
         GROUP BY doc ORDER BY (blob + ops + snaps + src) DESC`,
      )
      .all(user, user, user, user, user, user, user);
    return rows.map((r) => ({
      doc: r.doc,
      blobBytes: r.blob,
      opsBytes: r.ops,
      snapshotBytes: r.snaps,
      sourceBytes: r.src,
      totalBytes: r.blob + r.ops + r.snaps + r.src,
    }));
  }

  /**
   * User-facing "Clear history" for one page. A truncating compact with a
   * zero-op window raises the persisted floor to just below the head (live
   * bytes stay identical; lagging clients re-bootstrap via 410), then every
   * snapshot pinned below the floor (unreachable by stateAt, revert markers
   * included) is retired in that transaction. Files are removed after commit
   * and usage triggers refund the bytes. Checkpoints at/above the floor can
   * share an op seq (notably tablet text edits at seq 0). Keep them: offline
   * tablets can still name an older checkpoint as the base of their edits.
   */
  clearPageHistory(
    user: string,
    doc: string,
    page: string,
  ): { opsDeleted: number; snapshotsDeleted: number; floor: number; olderCheckpointsRetained: boolean } {
    return this.publishPage(user, doc, page, () => {
      // After a successful clear only the head operation remains. Do not
      // create another checkpoint (and revision) when there is nothing to clear.
      const older = this.db.query(
        "SELECT 1 FROM page_ops WHERE user_id=? AND doc=? AND page=? LIMIT 1 OFFSET 1",
      ).get(user, doc, page);
      const opsDeleted = older
        ? this.compact(user, doc, page, { keepAll: false, keepRecentOps: 0 }).opsTruncated
        : 0;
      const floor = this.truncationFloor(user, doc, page);
      const retired = this.db.query<{ path: string; seq: number; publication: string | null }, [string, string, string, number]>(
        `DELETE FROM page_snapshots
         WHERE user_id=? AND doc=? AND page=? AND op_seq < ? RETURNING path, seq, publication`,
      ).all(user, doc, page, floor);
      this.notePrunedPublications(user, doc, page, retired);
      for (const row of retired) this.retiredPageFiles!.push(row.path);
      const latest = this.db.query<{ op_seq: number }, [string, string, string]>(
        `SELECT op_seq FROM page_snapshots
         WHERE user_id=? AND doc=? AND page=? ORDER BY seq DESC LIMIT 2`,
      ).all(user, doc, page);
      // A sole checkpoint is also restorable if newer ops follow it.
      const olderCheckpointsRetained = latest.length > 1 ||
        (latest[0] !== undefined && latest[0].op_seq < this.latestOpSeq(user, doc, page));
      return { opsDeleted, snapshotsDeleted: retired.length, floor, olderCheckpointsRetained };
    });
  }

  // ----- selective sync -----

  getSyncExclusions(user: string): string[] {
    return this.db
      .query<{ doc: string }, [string]>(
        "SELECT doc FROM sync_exclusions WHERE user_id=? ORDER BY doc",
      )
      .all(user)
      .map((r) => r.doc);
  }

  syncExclusionsRevision(user: string): string {
    return new Bun.CryptoHasher("sha256").update(JSON.stringify(this.getSyncExclusions(user))).digest("hex");
  }

  /** Excluded docs WITH their remembered display info, so the settings UI can
   *  render (and re-include) a doc even after the daemon dropped it from the
   *  cloud list. name/type/parent may be null for pre-migration rows. */
  getExcludedDocInfo(
    user: string,
  ): { id: string; name: string | null; type: string | null; parent: string | null }[] {
    return this.db
      .query<
        { doc: string; name: string | null; type: string | null; parent: string | null },
        [string]
      >(
        "SELECT doc, name, type, parent FROM sync_exclusions WHERE user_id=? ORDER BY doc",
      )
      .all(user)
      .map((r) => ({ id: r.doc, name: r.name, type: r.type, parent: r.parent }));
  }

  /** Record which excluded docs this device still has, then prune ghost
   *  exclusion rows: docs no device has (excluded-present or manifest) were
   *  deleted on-tablet while excluded, nothing left to re-include. */
  reconcileExcludedPresence(
    user: string,
    deviceKey: string,
    presentIds: string[],
    preserveAbsent = false,
  ): void {
    this.db.transaction(() => {
      const ins = this.db.query(
        "INSERT OR IGNORE INTO device_excluded_present (user_id, device, doc) VALUES (?,?,?)",
      );
      for (const d of presentIds) ins.run(user, deviceKey, d);
      if (preserveAbsent) return;

      const roots = new Set(this.getSyncExclusions(user));
      const knownHidden = this.catalogueExclusions(
        JSON.parse(this.getDocuments(user)).documents ?? [],
        new Set(roots),
      );
      // Retain a device's last positive observation of a descendant while
      // the relay still holds it behind the fence. An empty sidecar carries
      // no evidence that the device moved it back into view.
      const prior = this.db.query<{ doc: string; verified_ancestry: number }, [string, string]>(
        "SELECT doc, verified_ancestry FROM device_excluded_present WHERE user_id=? AND device=?",
      ).all(user, deviceKey);
      const remove = this.db.query(
        "DELETE FROM device_excluded_present WHERE user_id=? AND device=? AND doc=?",
      );
      const present = new Set(presentIds);
      for (const { doc, verified_ancestry } of prior) {
        if (!present.has(doc) && !(verified_ancestry && !roots.has(doc) && knownHidden.has(doc))) {
          remove.run(user, deviceKey, doc);
        }
      }
      this.db.run(
        `DELETE FROM sync_exclusions WHERE user_id=?
           AND doc NOT IN (SELECT doc FROM device_excluded_present WHERE user_id=?)
           AND doc NOT IN (SELECT doc FROM device_doc_manifests WHERE user_id=?)
           AND NOT EXISTS (
             SELECT 1 FROM documents, json_each(CASE WHEN json_valid(documents.json) THEN documents.json ELSE '{}' END, '$.documents') AS child
             WHERE documents.user_id=sync_exclusions.user_id AND child.type='object'
               AND json_extract(child.value, '$.parent')=sync_exclusions.doc
               AND json_extract(child.value, '$.deleted') IS NOT 1
           )`,
        [user, user, user],
      );
    })();
  }

  /** Forget everything keyed to a revoked device: its manifest (deletion
   *  authority) and excluded-present rows, else an unpaired tablet pins ghost
   *  exclusions and phantom deletion authority forever. */
  dropDeviceState(user: string, deviceKey: string): void {
    this.db.transaction(() => {
      this.db.run(
        "DELETE FROM device_doc_manifests WHERE user_id=? AND device=?",
        [user, deviceKey],
      );
      this.db.run(
        "DELETE FROM device_excluded_present WHERE user_id=? AND device=?",
        [user, deviceKey],
      );
    })();
  }

  backfillExclusionInfo(
    user: string,
    infos: { id: string; name: string; type?: string; parent?: string }[],
  ): void {
    if (infos.length === 0) return;
    this.db.transaction(() => {
      for (const i of infos) {
        this.db.run(
          `UPDATE sync_exclusions SET name=?, type=COALESCE(?, type),
                  parent=COALESCE(?, parent)
             WHERE user_id=? AND doc=?`,
          [i.name, i.type ?? null, i.parent ?? null, user, i.id],
        );
      }
    })();
  }

  setSyncExclusions(user: string, docs: string[]): void {
    // Capture each excluded doc's display info now, while it is still in the
    // cloud list, so it survives the daemon dropping it. A doc already excluded
    // (no longer in the list) keeps its previously-stored info.
    const current = new Map<string, { name?: unknown; type?: unknown; parent?: unknown }>();
    try {
      const list = JSON.parse(this.getDocuments(user)) as {
        documents?: { id?: unknown; name?: unknown; type?: unknown; parent?: unknown }[];
      };
      for (const d of list.documents ?? []) {
        if (typeof d.id === "string") current.set(d.id, d);
      }
    } catch {
      // no/garbage list — fall back to remembered info only
    }
    const remembered = new Map(
      this.getExcludedDocInfo(user).map((e) => [e.id, e]),
    );
    const infoFor = (id: string) => {
      const c = current.get(id);
      const r = remembered.get(id);
      return {
        name: (typeof c?.name === "string" ? c.name : null) ?? r?.name ?? null,
        type: (typeof c?.type === "string" ? c.type : null) ?? r?.type ?? null,
        parent:
          (typeof c?.parent === "string" ? c.parent : null) ?? r?.parent ?? null,
      };
    };
    this.db.transaction(() => {
      this.db.run("DELETE FROM sync_exclusions WHERE user_id=?", [user]);
      for (const doc of new Set(docs)) {
        const i = infoFor(doc);
        this.db.run(
          "INSERT INTO sync_exclusions (user_id, doc, name, type, parent) VALUES (?,?,?,?,?)",
          [user, doc, i.name, i.type, i.parent],
        );
      }
    })();
  }

  /**
   * Is this doc excluded from sync, directly or via any ancestor folder in the
   * stored doc tree? (Excluding a folder covers everything under it.)
   * Server-side backstop so a stale daemon cannot leak content.
   */
  isDocExcluded(user: string, doc: string, excluded = new Set(this.getSyncExclusions(user))): boolean {
    if (excluded.size === 0) return false;
    if (excluded.has(doc)) return true;
    let parents: Map<string, string>;
    try {
      const list = JSON.parse(this.getDocuments(user)) as {
        documents?: { id?: unknown; parent?: unknown }[];
      };
      parents = new Map(
        (list.documents ?? [])
          .filter((d) => typeof d.id === "string")
          .map((d) => [
            d.id as string,
            typeof d.parent === "string" ? (d.parent as string) : "",
          ]),
      );
    } catch {
      return false;
    }
    const seen = new Set<string>();
    let p = parents.get(doc) ?? "";
    while (p !== "" && p !== "trash" && !seen.has(p)) {
      if (excluded.has(p)) return true;
      seen.add(p);
      p = parents.get(p) ?? "";
    }
    return false;
  }

  catalogueExclusions(docs: readonly { id?: unknown; parent?: unknown }[], excluded: Set<string>) {
    if (!excluded.size) return excluded;
    const children = new Map<string, string[]>();
    for (const doc of docs) {
      if (typeof doc.id !== "string" || typeof doc.parent !== "string" || !doc.parent) continue;
      const siblings = children.get(doc.parent);
      if (siblings) siblings.push(doc.id);
      else children.set(doc.parent, [doc.id]);
    }
    // Set iteration includes descendants added while walking the tree.
    for (const id of excluded) {
      for (const child of children.get(id) ?? []) excluded.add(child);
    }
    return excluded;
  }

  /** The browser filters an excluded folder and all its descendants immediately. */
  visibleDocuments(user: string): string {
    const raw = this.getDocuments(user);
    const excluded = new Set(this.getSyncExclusions(user));
    if (!excluded.size) return raw;
    const docs: { id?: unknown; parent?: unknown }[] = JSON.parse(raw).documents ?? [];
    this.catalogueExclusions(docs, excluded);
    return JSON.stringify({ documents: docs.filter(d => typeof d.id === "string" && !excluded.has(d.id)) });
  }

  /** Every user's stored bytes (both classes), descending — the #59 admin
   *  stats input. */
  usageAllUsers(): { user: string; bytes: number }[] {
    return this.db
      .query<{ user: string; bytes: number }, []>(
        `SELECT user_id AS user, SUM(bytes) AS bytes FROM user_usage
                 GROUP BY user_id ORDER BY bytes DESC`,
      )
      .all();
  }

  /** Bytes stored across ALL users — the #58 capacity-watermark input. Sums
   *  every (user, class) row, so this is the true grand total. */
  totalUsageBytes(): number {
    const row = this.db
      .query("SELECT COALESCE(SUM(bytes), 0) AS total FROM user_usage")
      .get() as { total: number };
    return row.total;
  }

  /** Per-user per-class quota override (bytes; 0 = explicitly unlimited), or
   *  null to use the deployment default (WEFT_QUOTA_*_BYTES). The "request
   *  more space" bump, set via PUT /api/admin/quota without redeploying. */
  userQuotaOverride(user: string, cls: StorageClass): number | null {
    const col = cls === "sources" ? "sources_bytes" : "created_bytes";
    const row = this.db
      .query(`SELECT ${col} AS v FROM user_quotas WHERE user_id=?`)
      .get(user) as { v: number | null } | null;
    return row?.v ?? null;
  }

  /** Set (or clear with null) one class's override; a row with both classes
   *  cleared is removed so "no overrides" stays representable as "no row". */
  setUserQuota(user: string, cls: StorageClass, bytes: number | null): void {
    const col = cls === "sources" ? "sources_bytes" : "created_bytes";
    this.db.run(
      `INSERT INTO user_quotas (user_id, ${col}) VALUES (?,?)
             ON CONFLICT(user_id) DO UPDATE SET ${col}=excluded.${col}`,
      [user, bytes],
    );
    this.db.run(
      "DELETE FROM user_quotas WHERE user_id=? AND created_bytes IS NULL AND sources_bytes IS NULL",
      [user],
    );
  }

  // ----- web opens (STORAGE-PLAN §3: lastOpened = "last opened anywhere") -----

  /** Record that the user opened doc/page on the web just now. Monotonic:
   *  an out-of-order write can never move a doc's open time backwards. */
  recordWebOpen(user: string, doc: string, page: string): void {
    this.db.run(
      `INSERT INTO web_opens (user_id, doc, page, opened_at) VALUES (?,?,?,?)
             ON CONFLICT(user_id, doc) DO UPDATE SET
               page = excluded.page, opened_at = max(opened_at, excluded.opened_at)`,
      [user, doc, page, Date.now()],
    );
  }

  /** The per-doc web-open map the daemon folds into xochitl .metadata each
   *  tick (max-register merge on its side). */
  webOpens(user: string): { doc: string; page: string; at: number }[] {
    return this.db
      .query<{ doc: string; page: string; at: number }, [string]>(
        "SELECT doc, page, opened_at AS at FROM web_opens WHERE user_id=?",
      )
      .all(user);
  }

  /** Saved paths include the writer's absolute directory, which can change
   * on restore. Retain only the generated digest within the current tree. */
  private storedBlobPath(stored: string, folder: "" | "snapshots" = ""): string | null {
    const name = win32.basename(stored);
    if (name.length !== 64 || /[^0-9a-f]/.test(name)) return null;
    return join(this.filesDir, folder, name);
  }

  getPage(userId: string, doc: string, page: string): CloudPage | null {
    const row = this.db
      .query(
        "SELECT bytes, revision FROM pages WHERE user_id=? AND doc=? AND page=?",
      )
      .get(userId, doc, page) as { bytes: Uint8Array; revision: string } | null;
    return row
      ? { bytes: new Uint8Array(row.bytes), revision: row.revision }
      : null;
  }

  hasLegacyPage(user: string, doc: string, page: string): boolean {
    return !!this.db.query(
      "SELECT 1 FROM pages WHERE user_id=? AND doc=? AND page=?",
    ).get(user, doc, page);
  }

  /** CAS write; returns new revision or {conflict} with the current one. */
  putPage(
    userId: string,
    doc: string,
    page: string,
    baseRevision: string,
    bytes: Uint8Array,
    originClient: string,
    requireLegacyMode = false,
    historyToken?: string,
  ): { revision: string } | { conflict: string; modeChanged?: true; authorizationChanged?: true } {
    return this.publishPage(userId, doc, page, () => {
      const historyDevice = historyToken ? this.observationDevice(userId, historyToken) : null;
      if (historyToken && !historyDevice) return { conflict: "", authorizationChanged: true } as const;
      if (requireLegacyMode && this.isOpModePage(userId, doc, page)) {
        return { conflict: this.deviceRevision(userId, doc, page), modeChanged: true } as const;
      }
      const current = this.getPage(userId, doc, page);
      const currentRev = current?.revision ?? "";
      if (currentRev !== baseRevision) return { conflict: currentRev };
      const revision = sha256hex(bytes);
      if (revision !== currentRev) this.requireDatabaseHeadroom(bytes.length);
      this.db.run(
        `INSERT INTO pages (user_id, doc, page, bytes, revision, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(user_id, doc, page) DO UPDATE SET bytes=excluded.bytes,
                  revision=excluded.revision, updated_at=excluded.updated_at`,
        [userId, doc, page, bytes, revision, Date.now()],
      );
      this.db.run(
        "INSERT INTO changes (user_id, doc, page, revision, origin_client, created_at) VALUES (?,?,?,?,?,?)",
        [userId, doc, page, revision, originClient, Date.now()],
      );
      // Keep the migration seed FRESH: if an op-mode reader already seeded this
      // still-zero-op page (snapshot exists, no ops), a blob write (tablet edit
      // via the daemon, or a kill-switch web client) must be re-seeded — else op
      // clients would keep bootstrapping the stale seed, and their first stroke
      // would flip the page op-mode WITHOUT this blob update (device ink loss).
      // Once the page has ops, the blob path is no longer authoritative and the
      // seed is never touched again. SNAPSHOT_KEEP prunes old seeds.
      if (
        this.latestOpSeq(userId, doc, page) === 0 &&
        this.latestSnapshot(userId, doc, page) !== null
      ) {
        this.seedBase(userId, doc, page, bytes);
      }
      if (historyDevice) {
        // The acknowledged blob and its CAS predecessor can outlive the feed rows.
        this.offerNativeObservation(userId, doc, page, historyDevice,
          { revision, sha256: revision },
          currentRev ? { revision: currentRev, sha256: currentRev } : undefined);
      }
      return { revision };
    });
  }

  getOverlay(userId: string, doc: string, page: string): string | null {
    const row = this.db
      .query("SELECT json FROM overlays WHERE user_id=? AND doc=? AND page=?")
      .get(userId, doc, page) as { json: string } | null;
    return row?.json ?? null;
  }

  // ----- device bridge (#45 step 5b): op log <-> .rm for the codec-dumb daemon
  // The cloud runs the merge engine server-side for the device peer only
  // (SYNC-ARCHITECTURE §8/§12). A page is "op-mode" once it has any op; until
  // then the daemon keeps using the legacy blob path unchanged.

  /** True when a page is served from the op log rather than the legacy blob.
   *  A SNAPSHOT alone qualifies: a text-only web edit publishes a snapshot
   *  with zero ink ops, and judging op-mode by ops>0 made /rm fall back to
   *  a blob that does not exist (404 to the daemon AND the web). */
  isOpModePage(user: string, doc: string, page: string): boolean {
    return !!this.db.query(
      `SELECT 1 FROM page_ops WHERE user_id=?1 AND doc=?2 AND page=?3
       UNION ALL SELECT 1 FROM page_snapshots WHERE user_id=?1 AND doc=?2 AND page=?3
       LIMIT 1`,
    ).get(user, doc, page);
  }

  /** Highest snapshot seq for a page (0 if none) — a LIGHT query (no file
   *  read). Monotonic: seq is a global AUTOINCREMENT and pruning always keeps
   *  the newest row, so MAX(seq) only ever grows for a page. */
  latestSnapshotSeq(user: string, doc: string, page: string): number {
    const row = this.db
      .query<
        { s: number | null },
        [string, string, string]
      >("SELECT MAX(seq) AS s FROM page_snapshots WHERE user_id=? AND doc=? AND page=?")
      .get(user, doc, page);
    return row?.s ?? 0;
  }

  /** The device-facing revision marker for an op-mode page: op head AND
   *  snapshot head. The old `ops:N` marker ignored snapshots, so a
   *  snapshot-only edit (every device-TEXT edit publishes a snapshot with
   *  ZERO ops) produced change rows whose revision equaled the daemon's
   *  remembered one — pull_changes deduped them away and web text edits
   *  never reached the tablet again after the first pull (weft-cal15,
   *  live-confirmed: changes 668/669 consumed, tablet file untouched).
   *  Including the snapshot seq makes ANY server-side content change
   *  produce a fresh marker. Keeps the `ops:` prefix — the daemon's
   *  is_op_mode() and blob/op regime split key off it. */
  deviceRevision(user: string, doc: string, page: string): string {
    return opMarker(
      this.latestOpSeq(user, doc, page),
      this.latestSnapshotSeq(user, doc, page),
    );
  }

  /** Publish a validated restore to an empty account under one writer lock.
   * New checkpoint files are retired on rollback by the normal publisher. */
  restoreRecoveryNotebook(
    user: string, data: RecoveryImport, digest: string,
    storageCheck: (stage: "before" | "after") => void,
  ): "created" | "replay" | "not-empty" | "unverified" {
    const { notebook, pages } = data;
    return this.publishPage(user, notebook.id, pages[0]!.id, () => {
      const receipt = this.db.query<{ digest: string }, [string]>(
        "SELECT digest FROM recovery_imports WHERE user_id=?",
      ).get(user);
      const list = JSON.parse(this.getDocuments(user)) as { documents?: { id?: unknown; deleted?: unknown; pages?: { id?: unknown }[] }[] };
      if (!Array.isArray(list.documents)) return "not-empty";
      const current = list.documents.find(d => d.id === notebook.id && d.deleted !== true);
      if (receipt?.digest === digest && current) {
        if (!Array.isArray(current.pages) ||
            !current.pages.every(p => p && typeof p.id === "string")) return "unverified";
        const retained = new Set(current.pages.map(p => p.id));
        return pages.every(p => !retained.has(p.id) || this.verifyRecoveredPage(user, notebook.id, p.id))
          ? "replay" : "unverified";
      }
      const hasRows = USAGE_TABLES.some(([table]) =>
        !!this.db.query(`SELECT 1 FROM ${table} WHERE user_id=? LIMIT 1`).get(user));
      if (receipt || list.documents.length || hasRows ||
          this.db.query("SELECT 1 FROM device_tokens WHERE user_id=? LIMIT 1").get(user)) {
        return "not-empty";
      }
      storageCheck("before");
      // Mark the account before generating checkpoint files so every snapshot
      // written by this restore (and future edits) records an integrity hash.
      this.db.run("INSERT INTO recovery_imports (user_id, digest) VALUES (?,?)", [user, digest]);
      const timestamp = Date.now();
      this.putDocuments(user, JSON.stringify({
        documents: [{ ...notebook, type: "notebook", parent: "", createdTime: timestamp, lastModified: timestamp }],
      }));
      for (const page of pages) {
        for (const { name, bytes } of page.assets) {
          this.putAsset(user, notebook.id, page.id, name, bytes);
        }
        this.putSnapshot(user, notebook.id, page.id, encodeSnapshot(page.native, page.overlay), false, 0);
        if (page.currentNative) {
          const base = this.deviceRevision(user, notebook.id, page.id);
          const { changed } = this.applyDevicePut(user, notebook.id, page.id, page.currentNative, base, "recovery");
          if (changed) continue; // the existing merge already recorded the head
        }
        this.recordOpChange(user, notebook.id, page.id, "recovery");
      }
      storageCheck("after");
      return "created";
    });
  }

  recoverDuplicate(
    user: string, { source, target, checkpoint }: DuplicateRecovery,
    storageCheck: (stage: "before" | "after") => void,
  ) {
    type Notebook = {
      id: string; type: string; deleted?: boolean; parent?: string; lastModified?: number;
      pages?: { id: string; template?: string; deleted?: boolean }[];
    };
    const conflict = (error: string, targetUnavailable?: true) => ({ error, targetUnavailable });
    const plan = () => {
      const receipt = this.db.query<{ source_doc: string; digest: string }, [string, string]>(
        "SELECT source_doc, digest FROM duplicate_recoveries WHERE user_id=? AND doc=?",
      ).get(user, target);
      if (receipt) {
        return receipt.source_doc === source && receipt.digest === checkpoint
          ? { status: "applied" as const, pages: [] }
          : conflict("This duplicate already has a recovery receipt", true);
      }
      const { documents } = JSON.parse(this.getDocuments(user)) as { documents: Notebook[] };
      const sourceBook = documents.find(d => d.id === source);
      const targetBook = documents.find(d => d.id === target);
      const livePages = (doc: Notebook | undefined) => {
        if (doc?.type !== "notebook" || doc.deleted || doc.parent === "trash" || !Array.isArray(doc.pages)) return null;
        const pages = doc.pages.filter(p => !p?.deleted);
        if (pages.some(p => typeof p?.id !== "string" || !p.id || (p.template && p.template !== "Blank")) ||
            new Set(pages.map(p => p.id)).size !== pages.length) return null;
        return pages;
      };
      const sourcePages = livePages(sourceBook);
      const targetPages = livePages(targetBook);
      if (!sourcePages?.length || sourcePages.length > 32 || sourcePages.length !== targetPages?.length) {
        return conflict("Choose two live, synced blank-template notebooks with the same 1–32 pages");
      }
      if (this.isDocExcluded(user, source) || this.isDocExcluded(user, target)) {
        return conflict("Both notebooks must be included in sync");
      }
      const byNative = new Map<string, { page: string; bytes: Uint8Array; seq: number }>();
      let bytes = 0;
      const maxBytes = 16 * 1024 * 1024;
      for (const { id } of targetPages) {
        const current = this.getPage(user, target, id);
        if (!current || this.isOpModePage(user, target, id) || this.getOverlay(user, target, id) !== null ||
            this.listAssets(user, target, id).length) {
          return conflict("Duplicate pages must be synced as untouched native pages with no assets", true);
        }
        bytes += current.bytes.byteLength;
        if (bytes > maxBytes) return conflict("Duplicate recovery is limited to 16 MiB of native pages", true);
        if (sha256hex(current.bytes) !== current.revision || byNative.has(current.revision)) {
          return conflict("Duplicate pages cannot be matched uniquely by their native bytes", true);
        }
        const seq = this.db.query<{ seq: number | null }, [string, string, string]>(
          "SELECT MAX(seq) AS seq FROM changes WHERE user_id=? AND doc=? AND page=?",
        ).get(user, target, id)?.seq ?? 0;
        byNative.set(current.revision, { page: id, bytes: current.bytes, seq });
      }
      let checkpointBytes = 0;
      let hasOverlay = false;
      const entries = [];
      for (const { id } of sourcePages) {
        const row = this.latestSnapshotRow(user, source, id);
        checkpointBytes += row?.size ?? 0;
        if (!row?.sha256 || checkpointBytes > maxBytes || row.op_seq !== this.latestOpSeq(user, source, id) ||
            this.listAssets(user, source, id).length) {
          return conflict("Source pages need complete checksummed checkpoints without images or pending operations");
        }
        const state = this.readRecoveryPage(user, source, id, null, null, { assetPresenceOnly: true });
        if (!state?.body || state.body.missingAssets.length ||
            state.body.overlay.shapes.some(s => !["text", "geo", "arrow", "line", "draw-native"].includes(s.kind))) {
          return conflict("Source checkpoints must contain supported editable shapes and no images");
        }
        const match = byNative.get(state.body.nativeSha256);
        if (!match) return conflict("Every duplicate page must match one source checkpoint byte for byte");
        byNative.delete(state.body.nativeSha256);
        const overlay = state.body.overlay;
        hasOverlay ||= overlay.shapes.length > 0;
        entries.push({ sourcePage: id, targetPage: match.page, sourceRevision: state.body.revision,
          nativeSha256: state.body.nativeSha256, targetSeq: match.seq, overlay, native: match.bytes });
      }
      if (!hasOverlay) return conflict("The selected source has no editable shapes to recover");
      const pages = entries.map(({ sourcePage, targetPage, sourceRevision }) =>
        ({ sourcePage, targetPage, sourceRevision }));
      const generations = entries.map(({ nativeSha256, targetSeq, overlay }) =>
        [nativeSha256, targetSeq, sha256hex(Buffer.from(JSON.stringify(overlay)))]);
      const digest = sha256hex(Buffer.from(JSON.stringify([
        "duplicate-recovery-v1", user, source, target, targetBook, pages, generations,
      ])));
      if (checkpoint === undefined) return { status: "preview" as const, checkpoint: digest, pages };
      if (digest !== checkpoint) return conflict("The source checkpoint or duplicate changed; preview again");
      storageCheck("before");
      for (const { targetPage, native, overlay } of entries) {
        this.putSnapshot(user, target, targetPage, encodeSnapshot(native, overlay), false, 0);
        this.recordOpChange(user, target, targetPage, "recovery");
      }
      this.db.run("INSERT INTO duplicate_recoveries VALUES (?,?,?,?)", [user, target, source, digest]);
      storageCheck("after");
      return { status: "applied" as const, pages };
    };
    // Preview reads one consistent version. Apply validates the entire notebook
    // again in the same durable publisher that writes every destination page.
    return checkpoint === undefined ? this.db.transaction(plan)()
      : this.publishPage(user, target, "", plan);
  }

  /** Snapshot filenames and both relay-created directories must survive
   * before committing rows that refer to them. */
  private syncSnapshotDirectories(): void {
    this.syncPath(join(this.filesDir, "snapshots"));
    this.syncPath(this.filesDir);
    this.syncPath(dirname(this.filesDir));
  }

  private syncPath(path: string): void {
    const fd = openSync(path, "r");
    try { fsyncSync(fd); }
    finally { closeSync(fd); }
  }

  private verifyRecoveredPage(user: string, doc: string, page: string): boolean {
    try {
      const snapshot = this.latestSnapshotRow(user, doc, page);
      if (!snapshot?.sha256 || snapshot.op_seq < this.truncationFloor(user, doc, page)) return false;
      const path = this.existingSnapshotPath(snapshot.path);
      if (!path) return false;
      const bytes = readFileSync(path);
      if (sha256hex(bytes) !== snapshot.sha256) return false;
      const base = decodeSnapshot(bytes);
      const ops = this.opsInRange(user, doc, page, snapshot.op_seq, this.latestOpSeq(user, doc, page));
      const current = reconstructRm(base.rm, ops, DEVICE_BRIDGE_AUTHOR, storedUnmatchedErases(snapshot.unmatched_ink_erases));
      for (const [, item] of RmDocument.parse(current).tree().walk()) {
        if (item.kind !== "image") continue;
        if (!item.filename) return false;
        const stored = this.db.query<{ bytes: Uint8Array; etag: string | null }, [string, string, string, string]>(
          "SELECT bytes, etag FROM assets WHERE user_id=? AND doc=? AND page=? AND file=?",
        ).get(user, doc, page, item.filename);
        if (!stored?.etag || sha256hex(stored.bytes) !== stored.etag) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Use a durable commit for acknowledged page writes: synchronize new checkpoint
   * files before the outer durable SQLite commit. Unlink old files only
   * after a durable transaction has removed their rows. */
  publishPage<T>(user: string, doc: string, page: string, write: () => T): T {
    const transaction = () => this.publishPageTransaction(user, doc, page, write);
    return this.stagedPageFiles ? transaction() : withFullDurability(this.db, transaction, "at-least-FULL");
  }

  /** Check retained checkpoint metadata and optionally the whole publication. */
  publishWithCheckpointMetadataQuota<T>(
    user: string,
    doc: string,
    page: string,
    write: () => T,
    checkStorage: (before: number, after: number) => void,
  ): T {
    return this.publishPage(user, doc, page, () => this.withCheckpointMetadataQuota(user, doc, page, write, checkStorage));
  }

  private withCheckpointMetadataQuota<T>(
    user: string, doc: string, page: string,
    write: () => T, checkStorage?: (before: number, after: number) => void,
    checkRetainedBytes = false,
  ): T {
    if (!checkStorage) return write();
    const before = this.usageBytes(user, "created");
    const previous = this.latestSnapshotSeq(user, doc, page);
    const result = write();
    const addedMetadataCheckpoint = this.db.query(
      `SELECT 1 FROM page_snapshots WHERE user_id=? AND doc=? AND page=? AND seq>?
       AND (unmatched_ink_erases IS NOT NULL OR text_lineage IS NOT NULL) LIMIT 1`,
    ).get(user, doc, page, previous);
    if (addedMetadataCheckpoint || this.nativeTextConvergence || checkRetainedBytes) {
      if (this.latestSnapshotSeq(user, doc, page) > previous) this.pruneSupersededSnapshots(user, doc, page);
      checkStorage(before, this.usageBytes(user, "created"));
    }
    return result;
  }

  private publishPageTransaction<T>(user: string, doc: string, page: string, write: () => T): T {
    const outer = this.stagedPageFiles;
    const files = outer ?? [];
    const outerRetired = this.retiredPageFiles;
    const retired = outerRetired ?? [];
    const start = files.length;
    const retiredStart = retired.length;
    this.stagedPageFiles = files;
    this.retiredPageFiles = retired;
    let result: T;
    try {
      result = this.db.transaction(() => {
        const value = write();
        if (!outer && files.length) {
          for (const path of files) this.syncPath(path);
          this.syncSnapshotDirectories();
        }
        return value;
      }).immediate();
    } catch (error) {
      for (const path of files.splice(start)) this.removeSnapshotFile(path);
      retired.splice(retiredStart);
      throw error;
    } finally {
      this.stagedPageFiles = outer;
      this.retiredPageFiles = outerRetired;
    }
    if (!outer) for (const path of retired) this.removeSnapshotFile(path);
    if (!outer && files.length) {
      try {
        this.pruneSupersededSnapshots(user, doc, page);
      } catch (error) {
        console.error("weft-cloud: checkpoint pruning deferred", error);
      }
    }
    return result;
  }

  private removeSnapshotFile(storedPath: string): void {
    try {
      const path = this.storedBlobPath(storedPath, "snapshots");
      if (path) rmSync(path, { force: true });
    } catch (error) {
      console.error("weft-cloud: could not remove an unreferenced checkpoint", error);
    }
  }

  /** Record a change row (the daemon's /changes pull cursor) for an op-mode
   *  page so the device picks up op edits. revision is the op+snapshot head
   *  marker (deviceRevision); originClient lets the daemon skip its own
   *  pushes. */
  recordOpChange(
    user: string,
    doc: string,
    page: string,
    originClient: string,
  ): void {
    this.db.run(
      "INSERT INTO changes (user_id, doc, page, revision, origin_client, created_at) VALUES (?,?,?,?,?,?)",
      [
        user,
        doc,
        page,
        this.deviceRevision(user, doc, page),
        originClient,
        Date.now(),
      ],
    );
  }

  /** Materialize the current .rm for the daemon's GET /rm from the latest
   *  snapshot + the ops after it. Revision is an op-head marker (ops commute,
   *  so the daemon's CAS base is advisory, not enforced — see applyDevicePut). */
  reconstructDevicePage(user: string, doc: string, page: string): CloudPage;
  reconstructDevicePage(user: string, doc: string, page: string, includeEraseEvidence: true): CloudPage & { unmatchedErases: OpRef[] };
  reconstructDevicePage(
    user: string, doc: string, page: string, includeEraseEvidence = false,
  ): CloudPage | (CloudPage & { unmatchedErases: OpRef[] }) {
    let missingCheckpoint = 0;
    const replaced = (seq: number): boolean => {
      const firstRetained = this.db.query<{ seq: number }, [string, string, string, number]>(
        `SELECT seq FROM page_snapshots
          WHERE user_id=? AND doc=? AND page=? AND seq>=? ORDER BY seq LIMIT 1`,
      ).get(user, doc, page, seq);
      return !!firstRetained && firstRetained.seq > seq;
    };
    const read = this.db.transaction((retry?: { seq: number; error: unknown }) => {
      const snap = this.latestSnapshotRow(user, doc, page);
      if (retry && !replaced(retry.seq)) throw retry.error;
      const head = this.latestOpSeq(user, doc, page);
      let checkpoint: Uint8Array | null = null;
      if (snap) {
        try {
          checkpoint = this.readRequiredCheckpoint(snap);
        } catch (error) {
          const cause = error instanceof CheckpointUnavailableError ? error.cause : undefined;
          if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
            missingCheckpoint = snap.seq;
          }
          throw error;
        }
      }
      const ops = this.opsInRange(user, doc, page, snap?.op_seq ?? 0, head);
      return {
        checkpoint, ops, revision: opMarker(head, snap?.seq ?? 0),
        checkpointErases: storedUnmatchedErases(snap?.unmatched_ink_erases),
      };
    });

    let result: ReturnType<typeof read>;
    try {
      result = read();
    } catch (error) {
      // A missing file is recoverable only when retention removed its row
      // and a newer checkpoint still describes this page.
      if (!missingCheckpoint || this.db.inTransaction || !replaced(missingCheckpoint)) throw error;
      // SQLite snapshots preserve rows but cannot pin external files. Hold
      // the writer lock for the exceptional retry so its file stays readable.
      result = read.immediate({ seq: missingCheckpoint, error });
    }
    const snapRm = result.checkpoint ? decodeSnapshot(result.checkpoint).rm : null;
    const ink = reconstructInkState(snapRm, result.ops, DEVICE_BRIDGE_AUTHOR, result.checkpointErases);
    const pageState = { bytes: ink.rm, revision: result.revision };
    return includeEraseEvidence ? { ...pageState, unmatchedErases: ink.unmatchedErases } : pageState;
  }

  /**
   * The reconstruction AT a past device-revision marker ("ops:N+S"): snapshot
   * S's rm + the ops in (S.op_seq, N]. This is the CAUSAL BASE of a daemon
   * push (its x-base-revision — the exact state the daemon last wrote to /
   * read from the tablet file), which lets deletion detection be exact
   * ("live at base + absent from the push = deleted on device") instead of
   * clock-vector inference. Returns null whenever the base cannot be
   * FAITHFULLY rebuilt: the marker is invalid, the snapshot is gone, or the
   * op range was truncated. Callers then skip absence-based deletions.
   */
  private reconstructAtMarker(
    user: string,
    doc: string,
    page: string,
    marker: string,
  ): Uint8Array | null {
    const parsed = parseOpMarker(marker);
    if (parsed?.snapSeq === undefined) {
      // a blob-era base: usable only if the blob row still holds EXACTLY the
      // revision the daemon is based on (sha-addressed, so it can't be stale)
      if (/^[0-9a-f]{64}$/.test(marker)) {
        const blob = this.getPage(user, doc, page);
        if (blob && blob.revision === marker) return blob.bytes;
      }
      return null;
    }
    const { opSeq: opHead, snapSeq } = parsed;
    let snapOpSeq = 0;
    let checkpointErases: OpRef[] = [];
    if (snapSeq > 0) {
      const row = this.db
        .query<{ op_seq: number; unmatched_ink_erases: string | null }, [string, string, string, number]>(
          "SELECT op_seq, unmatched_ink_erases FROM page_snapshots WHERE user_id=? AND doc=? AND page=? AND seq=?",
        )
        .get(user, doc, page, snapSeq);
      if (!row) return null;
      snapOpSeq = row.op_seq;
      checkpointErases = storedUnmatchedErases(row.unmatched_ink_erases);
    }
    // the replay range (snapOpSeq, opHead] must be fully retained
    if (opHead < snapOpSeq || this.truncationFloor(user, doc, page) > snapOpSeq) return null;
    // Operation sequences are global, so a head inside the range may belong to another page.
    if (opHead > snapOpSeq) {
      const row = this.db.query<{ seq: number }, [string, string, string, number]>(
        "SELECT seq FROM page_ops WHERE user_id=? AND doc=? AND page=? AND seq=?",
      ).get(user, doc, page, opHead);
      if (!row) return null;
    }
    let snapRm: Uint8Array | null = null;
    if (snapSeq > 0) {
      const bytes = this.getSnapshotBytes(user, doc, page, snapSeq);
      if (!bytes) return null; // pruned: cannot rebuild this base
      snapRm = decodeSnapshot(bytes).rm;
    }
    const ops = this.opsInRange(user, doc, page, snapOpSeq, opHead);
    return reconstructRm(snapRm, ops, DEVICE_BRIDGE_AUTHOR, checkpointErases);
  }

  private nativeCausalBase(
    user: string, doc: string, page: string, current: CloudPage, marker: string, allowOpOnly: boolean,
  ): Uint8Array | null {
    if (!marker) return null;
    if (marker === current.revision) return current.bytes;
    if (/^[0-9a-f]{64}$/.test(marker) && sha256hex(current.bytes) === marker) return current.bytes;
    const claimed = allowOpOnly ? parseOpMarker(marker) : null;
    if (claimed && claimed.snapSeq === undefined &&
        claimed.opSeq === parseOpMarker(current.revision)?.opSeq) return current.bytes;
    return this.reconstructAtMarker(user, doc, page, marker);
  }

  private observationDevice(user: string, token: string) {
    const row = this.db.query<{ id: string | null }, [string, string]>(
      "SELECT id FROM device_tokens WHERE user_id=? AND token=?",
    ).get(user, token);
    if (!row) return null;
    if (row.id) return row.id;
    const id = crypto.randomUUID();
    this.db.run("UPDATE device_tokens SET id=? WHERE user_id=? AND token=?", [id, user, token]);
    return id;
  }

  private offerNativeObservation(
    user: string, doc: string, page: string, device: string,
    offered: { revision: string; sha256: string }, confirmed?: { revision: string; sha256: string },
  ) {
    this.db.run(`INSERT INTO page_native_observations
      (user_id,doc,page,device,confirmed_revision,confirmed_sha256,offered_revision,offered_sha256)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(user_id,doc,page,device) DO UPDATE SET
        confirmed_revision=COALESCE(excluded.confirmed_revision,confirmed_revision),
        confirmed_sha256=COALESCE(excluded.confirmed_sha256,confirmed_sha256),
        offered_revision=excluded.offered_revision, offered_sha256=excluded.offered_sha256
      WHERE offered_revision<>excluded.offered_revision OR offered_sha256<>excluded.offered_sha256
        OR (excluded.confirmed_revision IS NOT NULL AND
            (confirmed_revision IS NOT excluded.confirmed_revision OR confirmed_sha256 IS NOT excluded.confirmed_sha256))`,
      [user, doc, page, device, confirmed?.revision ?? null, confirmed?.sha256 ?? null, offered.revision, offered.sha256]);
  }

  /** Verify a tablet's retained base and issue the next observation in one view.
   * A receipt survives normal pruning. It cannot override a contradictory base.
   */
  readNativeHistory(user: string, doc: string, page: string, token: string,
    basis?: { revision: string; sha256: string }, ancestry?: string) {
    return this.db.transaction(() => {
      const device = this.observationDevice(user, token);
      if (!device) return { status: "unauthorized" } as const;
      if (ancestry !== undefined) {
        const entries = nativeOriginCatalogue(this.getDocuments(user));
        const chain = this.confirmNativeAncestry(user, entries, doc, ancestry);
        if (!chain || this.stockNativeAdmission(user, doc, page, token, chain) !== null) {
          return { status: "ancestry-changed" } as const;
        }
      }
      const current = this.isOpModePage(user, doc, page)
        ? this.reconstructDevicePage(user, doc, page) : this.getPage(user, doc, page);
      if (!current) {
        return basis ? { status: "basis-changed" } as const : { status: "ok", page: null } as const;
      }
      if (basis && !this.confirmsNativeObservation(user, doc, page, device, current, basis)) {
        return { status: "basis-changed" } as const;
      }
      this.offerNativeObservation(user, doc, page, device, { revision: current.revision, sha256: sha256hex(current.bytes) }, basis);
      return { status: "ok", page: current } as const;
    }).immediate();
  }

  private confirmsNativeObservation(
    user: string, doc: string, page: string, device: string,
    current: CloudPage, basis: { revision: string; sha256: string },
  ) {
    const legacy = /^[a-f0-9]{64}$/.test(basis.revision) && basis.sha256 === basis.revision;
    if (!legacy) {
      const known = parseOpMarker(basis.revision);
      const head = parseOpMarker(current.revision);
      if (!known || !head || known.opSeq > head.opSeq ||
          (known.snapSeq !== undefined && known.snapSeq > head.snapSeq!)) return false;
    }
    const retained = this.nativeCausalBase(user, doc, page, current, basis.revision, true);
    if (retained) return sha256hex(retained) === basis.sha256;
    if (legacy && this.db.query(
      "SELECT 1 FROM changes WHERE user_id=? AND doc=? AND page=? AND revision=? LIMIT 1",
    ).get(user, doc, page, basis.revision)) return true;
    return this.db.query(
      `SELECT 1 FROM page_native_observations WHERE user_id=?1 AND doc=?2 AND page=?3 AND device=?4
        AND ((confirmed_revision=?5 AND confirmed_sha256=?6) OR (offered_revision=?5 AND offered_sha256=?6))`,
    ).get(user, doc, page, device, basis.revision, basis.sha256) !== null;
  }

  /** A reconstructable state isn't always a state ever published for this page. */
  private hasPublishedNativeBase(user: string, doc: string, page: string, marker: string): boolean {
    if (/^[0-9a-f]{64}$/.test(marker)) {
      return this.getPage(user, doc, page)?.revision === marker;
    }
    const snapshot = /^ops:(\d+)\+(\d+)$/.exec(marker);
    if (!snapshot) return false;
    const opHead = Number(snapshot[1]);
    const snapSeq = Number(snapshot[2]);
    if (!Number.isSafeInteger(opHead) || !Number.isSafeInteger(snapSeq) || opHead + snapSeq <= 0) {
      return false;
    }
    return this.db.query(
      "SELECT 1 FROM page_snapshots WHERE user_id=? AND doc=? AND page=? AND seq=? AND op_seq=?",
    ).get(user, doc, page, snapSeq, opHead) !== null
      || this.db.query(
        "SELECT 1 FROM changes WHERE user_id=? AND doc=? AND page=? AND revision=? LIMIT 1",
      ).get(user, doc, page, marker) !== null;
  }

  applyNativeBranch(
    user: string, doc: string, page: string, bytes: Uint8Array, baseRevision: string,
    originClient: string, proof: NativeBranchProof,
    checkAdmission: () => void, checkStorage: (before: number, after: number) => void,
  ): { revision: string; changed: boolean; merged: boolean; branchSha256: string } {
    const branchSha256 = sha256hex(bytes);
    const capture = [
      proof.deviceDigest, baseRevision, proof.baseSha256, proof.head, branchSha256,
    ];
    // Keep legacy receipts under their original key. A v2 retry must prove
    // the exact authority from the original request, including after restart.
    const captureId = sha256hex(Buffer.from(JSON.stringify(proof.authority
      ? (proof.parents ? ["native-branch-v3", proof.authority.expected, ...capture, proof.parents]
        : ["native-branch-v2", proof.authority.expected, ...capture]) : capture)));
    return this.publishGuardedPage(user, doc, page, () => {
      if (!this.isOpModePage(user, doc, page)) {
        throw new NativeBranchConflict("native-base-unproven");
      }
      const prior = this.db.query<
        { op_seq: number; snapshot_seq: number; merged: number }, [string, string, string, string, string]
      >(`SELECT op_seq, snapshot_seq, merged FROM page_native_branch_receipts
          WHERE user_id=? AND doc=? AND page=? AND capture_id=? AND request_hash=?`)
        .get(user, doc, page, captureId, branchSha256);
      if (!prior && !proof.authority) {
        throw new NativeBranchConflict("native-authority-required");
      }
      if (!prior && proof.authority && proof.authority.expected !== proof.authority.current) {
        throw new NativeBranchConflict("native-authority-changed");
      }
      const current = this.reconstructDevicePage(user, doc, page, true);
      if (prior) {
        return {
          kind: "accepted", revision: opMarker(prior.op_seq, prior.snapshot_seq),
          changed: false, merged: prior.merged === 1, branchSha256,
        };
      }
      if (proof.head !== current.revision) {
        throw new NativeBranchConflict("native-head-changed");
      }
      checkAdmission();
      const base = baseRevision === current.revision ? current.bytes
        : this.hasPublishedNativeBase(user, doc, page, baseRevision)
          ? this.reconstructAtMarker(user, doc, page, baseRevision) : null;
      if (!base || sha256hex(base) !== proof.baseSha256) {
        throw new NativeBranchConflict("native-base-unproven");
      }
      const head = RmDocument.parse(current.bytes);
      // Appending ops reserializes the current checkpoint as well as the capture.
      if (Buffer.compare(head.serialize(), current.bytes) !== 0) {
        throw new NativeBranchConflict("unsupported-native-branch");
      }
      const original = readExactStagedNative(base);
      const incoming = readExactStagedNative(bytes);
      if (!original || !incoming) throw new NativeBranchConflict("unsupported-native-branch");
      const staged = stagedInkAdditions(original, incoming, head);
      const checkpoint = staged ? null : stagedNativeInkCheckpoint(base, bytes, current.bytes, current.unmatchedErases,
        { original, incoming, current: head });
      if (!staged && !checkpoint) {
        throw new NativeBranchConflict("unsupported-native-branch");
      }
      const usage = this.usageBytes(user, "created");
      const checkpointChanged = checkpoint !== null && Buffer.compare(checkpoint, current.bytes) !== 0;
      const changed = checkpointChanged || (staged?.operations.length ?? 0) > 0;
      if (checkpointChanged) {
        // The ink op log cannot represent nested groups or the captured line
        // timestamps. Pin the lossless checkpoint to the same tail as its overlay.
        const opSeq = this.latestOpSeq(user, doc, page);
        let overlay: OverlayDocument;
        try {
          overlay = this.overlayAtHead(user, doc, page, true);
        } catch (error) {
          if (error instanceof UnsupportedEraseFold) throw new NativeBranchConflict("unsupported-native-branch");
          throw error;
        }
        this.putSnapshot(user, doc, page, encodeSnapshot(checkpoint, overlay), false, opSeq, {
          unmatchedErases: current.unmatchedErases,
          textLineage: this.checkpointTextLineage(user, doc, page, current.revision),
        });
        this.pruneSupersededSnapshots(user, doc, page);
      } else if (staged?.operations.length) {
        const { operations, newInk } = staged;
        const stagedCount = this.stagedPageFiles!.length;
        this.appendOps(user, doc, page, operations.map(encodeOp), DEVICE_BRIDGE_AUTHOR);
        if (!preservesStagedInk(head, this.reconstructDevicePage(user, doc, page).bytes, operations, newInk)) {
          throw new NativeBranchConflict("unsupported-native-branch");
        }
        if (this.stagedPageFiles!.length > stagedCount) {
          this.pruneSupersededSnapshots(user, doc, page);
        }
      }
      if (changed) this.recordOpChange(user, doc, page, originClient);
      const opSeq = this.latestOpSeq(user, doc, page);
      const snapshotSeq = this.latestSnapshotSeq(user, doc, page);
      const merged = Buffer.compare(current.bytes, base) !== 0;
      this.db.run(`
        INSERT INTO page_native_branch_receipts
         (user_id, doc, page, capture_id, request_hash, op_seq, snapshot_seq, merged)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, [user, doc, page, captureId, branchSha256, opSeq, snapshotSeq, merged ? 1 : 0]);
      checkStorage(usage, this.usageBytes(user, "created"));
      return {
        kind: "accepted", revision: opMarker(opSeq, snapshotSeq),
        changed, merged, branchSha256,
      };
    });
  }

  private checkpointTextLineage(user: string, doc: string, page: string, marker: string): RootTextLineage | undefined {
    const seq = /^ops:\d+\+(\d+)$/.exec(marker)?.[1];
    if (!seq || seq === "0") return;
    return this.readCheckpointTextLineage(user, doc, page, Number(seq));
  }

  private readCheckpointTextLineage(user: string, doc: string, page: string, seq: number): RootTextLineage | undefined {
    const row = this.db.query<{ text_lineage: string | null }, [string, string, string, number]>(
      "SELECT text_lineage FROM page_snapshots WHERE user_id=? AND doc=? AND page=? AND seq=?",
    ).get(user, doc, page, seq);
    return parseTextLineage(row?.text_lineage);
  }

  guardedTextAliases(user: string, doc: string, page: string, seq: number): Record<string, string> | null {
    const row = this.db.query<{ text_lineage: string | null }, [string, string, string, number]>(
      "SELECT text_lineage FROM page_snapshots WHERE user_id=? AND doc=? AND page=? AND seq=?",
    ).get(user, doc, page, seq);
    if (!row) return null;
    const aliases: Record<string, string> = {};
    for (const [physical, projection] of Object.entries(parseTextLineage(row.text_lineage) ?? {})) {
      if (projection.clock === undefined) continue;
      const split = physical.lastIndexOf(":");
      const author = physical.slice(0, split);
      if (author.startsWith("slot-")) continue;
      aliases[`${author}@${physical.slice(split + 1)}`] = `${author}@${projection.clock}`;
    }
    return aliases;
  }

  private mergeTextLineage(
    user: string, doc: string, page: string, current: CloudPage, baseRevision: string, causalBase: Uint8Array | null,
  ): RootTextMergeLineage {
    const relay = this.checkpointTextLineage(user, doc, page, current.revision);
    const publisher = causalBase
      ? (baseRevision === current.revision || /^[a-f0-9]{64}$/.test(baseRevision) &&
         Buffer.compare(current.bytes, causalBase) === 0
        ? relay : this.checkpointTextLineage(user, doc, page, baseRevision))
      : undefined;
    return {
      relay,
      publisher,
      ...(causalBase && { ancestor: RmDocument.parse(causalBase) }),
    };
  }

  /**
   * Apply the daemon's PUT /rm (xochitl's merged file) to an op-mode page:
   * diff it against the reconstructed current state and append the deltas it
   * introduced. Older bases can reconcile without a CAS. A base ahead of the
   * relay is held because the claimed edit may come from newer history. When the
   * tablet introduced something the line diff can't represent (glyph/image),
   * publish a full snapshot (rm + current overlay) so peers re-bootstrap rather
   * than silently lose it. Returns the new op-head revision marker.
   *
   * `baseRevision` (the daemon's x-base-revision) scopes deletion detection
   * to the causal base when it can be reconstructed — see reconstructAtMarker
   * and deviceRemovedTombstones for the exact-vs-heuristic split.
   * Shared devices must provide that exact base and, before the first
   * requested change to a legacy page, keep it as the common snapshot.
   */
  applyDevicePut(
    user: string,
    doc: string,
    page: string,
    bytes: Uint8Array,
    baseRevision = "",
    originClient = "rmsyncd",
    checkStorage?: (before: number, after: number) => void,
    sharedTablet = false,
    nativeProof?: { baseSha256: string | null; historyToken?: string },
  ): { revision: string; changed: boolean; merged: boolean; nativeSha256?: string } {
    const publish = () => this.publishPage(user, doc, page, () => {
      const historyToken = nativeProof?.historyToken;
      const historyDevice = historyToken ? this.observationDevice(user, historyToken) : null;
      if (historyToken && !historyDevice) throw new SharedTabletBaseUnavailable();
      const before = checkStorage ? this.usageBytes(user, "created") : 0;
      const stagedCount = this.stagedPageFiles!.length;
      let promoted = false;
      if (sharedTablet && !this.isOpModePage(user, doc, page)) {
        const blob = this.getPage(user, doc, page);
        if (!blob || (nativeProof && baseRevision && blob.revision !== baseRevision)) {
          throw new SharedTabletBaseUnavailable();
        }
        if (Buffer.compare(blob.bytes, bytes) === 0) {
          // Lost ACK or a replica beginning with identical bytes. Acknowledge
          // the current legacy revision without publishing a new page version.
          if (historyDevice) {
            this.offerNativeObservation(user, doc, page, historyDevice,
              { revision: blob.revision, sha256: blob.revision });
          }
          return {
            revision: blob.revision, changed: false, merged: false,
            ...(nativeProof && { nativeSha256: blob.revision }),
          };
        }
        if (blob.revision !== baseRevision) throw new SharedTabletBaseUnavailable();

        // Pin the common state *before* applying this first edit. Keep the
        // legacy row unchanged: another offline tablet may still reference
        // the same exact native SHA instead of an ops revision.
        this.seedBase(user, doc, page, blob.bytes);
        promoted = true;
      }
      const result = this.mergeDevicePage(user, doc, page, bytes, baseRevision, originClient, sharedTablet, nativeProof);
      if (historyDevice && result.nativeSha256) {
        const baseSha256 = nativeProof?.baseSha256;
        const basis = baseSha256 && parseOpMarker(baseRevision) ? { revision: baseRevision, sha256: baseSha256 } : undefined;
        this.offerNativeObservation(user, doc, page, historyDevice, {
          revision: result.revision, sha256: result.nativeSha256,
        }, basis);
      }
      if (promoted && !result.changed) {
        this.recordOpChange(user, doc, page, originClient);
        result.changed = true; // invalidate revision ETags on mode change
      }
      if (sharedTablet) {
        // A revoke/expiry does not erase edits the old sibling already made.
        // Keep the shared merge rules attached to this page, not the registry.
        this.db.run(`INSERT INTO page_floors(user_id, doc, page, shared_tablet_merge) VALUES (?,?,?,1)
          ON CONFLICT(user_id, doc, page) DO UPDATE SET shared_tablet_merge=1
          WHERE shared_tablet_merge=0`, [user, doc, page]);
      }
      if (checkStorage && this.stagedPageFiles!.length > stagedCount) {
        this.pruneSupersededSnapshots(user, doc, page);
      }
      checkStorage?.(before, this.usageBytes(user, "created"));
      if (sharedTablet && this.stagedPageFiles!.length > stagedCount) {
        // The ACK will leave peers referring to these files. Persist them
        // and their directory entries before the FULL SQLite commit.
        for (const path of this.stagedPageFiles!.slice(stagedCount)) this.syncPath(path);
        this.syncSnapshotDirectories();
      }
      return result;
    });
    return sharedTablet ? withFullDurability(this.db, publish, "at-least-FULL") : publish();
  }

  private mergeDevicePage(
    user: string, doc: string, page: string, bytes: Uint8Array,
    baseRevision: string, originClient: string, requireExactBase: boolean,
    nativeProof?: { baseSha256: string | null },
  ): { revision: string; changed: boolean; merged: boolean; nativeSha256?: string } {
    const before = this.reconstructDevicePage(user, doc, page, true);
    const { bytes: prev, revision, unmatchedErases } = before;
    const claimed = baseRevision === revision ? null : parseOpMarker(baseRevision);
    const current = claimed && parseOpMarker(revision);
    // Ordinary rewinds publish a new head and checkpoint. A claimed component
    // ahead of this relay can instead come from a more recent database.
    if (claimed && current && (claimed.opSeq > current.opSeq ||
        (claimed.snapSeq !== undefined && current.snapSeq !== undefined && claimed.snapSeq > current.snapSeq))) {
      throw new SharedTabletBaseUnavailable();
    }
    const unchanged = Buffer.compare(prev, bytes) === 0;
    if (unchanged && !nativeProof) return { revision, changed: false, merged: false };
    const causalBase = this.nativeCausalBase(user, doc, page, before, baseRevision, nativeProof !== undefined);
    // A restored relay can reuse both counters for different bytes. Bind the
    // claimed base before using it to infer removals or acknowledging a retry.
    const baseSha = /^[0-9a-f]{64}$/.test(baseRevision) ? baseRevision : nativeProof?.baseSha256;
    if (nativeProof && baseRevision && (!causalBase || sha256hex(causalBase) !== baseSha)) {
      throw new SharedTabletBaseUnavailable();
    }
    if (unchanged) return { revision, changed: false, merged: false, nativeSha256: sha256hex(prev) };
    if (requireExactBase && !causalBase) throw new SharedTabletBaseUnavailable();
    const currentNativeBase = causalBase !== null && Buffer.compare(prev, causalBase) === 0;
    const headDoc = RmDocument.parse(prev);
    const submittedBytes = bytes;
    let submittedDoc: RmDocument | undefined;
    if (causalBase) {
      try {
        const baseDoc = currentNativeBase ? headDoc : RmDocument.parse(causalBase);
        submittedDoc = RmDocument.parse(submittedBytes);
        verifyRetainedInkErase(baseDoc, headDoc, submittedDoc);
        if (!currentNativeBase) verifyRemovedInkIdentity(baseDoc, headDoc, submittedDoc);
      } catch (error) {
        if (error instanceof InkIdentityConflict) throw new SharedTabletInkConflict();
        throw error;
      }
    }
    const reconciled = requireExactBase && causalBase && !currentNativeBase
      ? preserveSharedInkDeletes(causalBase, prev, bytes) : bytes;
    if (!reconciled) throw new SharedTabletInkConflict();
    const repairedStaleInk = reconciled !== bytes;
    bytes = reconciled;
    // Backup-restore CLONES can share an author uuid + Lamport counter, so
    // two different concurrently-drawn strokes alias one (author, clock)
    // id and the diff silently drops one (attack panel). Re-key the
    // device's colliding items to fresh clocks BEFORE diffing; a re-key
    // forces merged=true below so the device pulls the union and adopts
    // the fresh ids (otherwise it would re-collide on every push).
    const rekey = currentNativeBase ? { bytes, rekeyed: 0 } : rekeyCloneCollisions(prev, bytes);
    if (rekey.rekeyed > 0) {
      bytes = rekey.bytes;
      console.error(
        `weft-cloud: re-keyed ${rekey.rekeyed} clone-colliding item(s) on ${doc}/${page}`,
      );
    }
    // Carry-through ink from an older native base cannot undo a later
    // removal or restoration.
    const nextDoc = bytes === submittedBytes && submittedDoc ? submittedDoc : RmDocument.parse(bytes);
    // An unmatched erase has no earlier materialized stroke to prove a redo.
    // Ordinary native undo removes a known stroke and produces no such record.
    if (unmatchedErases.length && hasLiveUnmatchedInk(nextDoc, unmatchedErases)) throw new SharedTabletInkConflict();
    const { ops: rawOps, complete } = diffDocuments(headDoc, nextDoc);
    const { ops, rejectedAdd } = gateTabletInkByBase(rawOps, causalBase);
    // diffToOps can't represent a device UNDO (xochitl removes the block
    // outright, not as a tombstone), so a stroke deleted on the tablet lived
    // on in the cloud forever and the two NEVER converged (weft-cal23 ghost
    // 4:529). Emit explicit tombstones for cloud-live strokes the tablet has
    // seen-and-removed so the deletion propagates as a real op.
    //
    // An EMPTY baseRevision makes no causal claim at all (fresh pairing, a
    // reset cloud-state.json, a re-pair): absence then means "never had it",
    // never "deleted it" — running the vector heuristic here false-deleted
    // web ink LIBRARY-WIDE after one state reset (attack panel H2). No base,
    // no absence-deletions; explicit eraser tombstones still flow above.
    //
    // A present-but-UNRECONSTRUCTABLE base (its replay range truncated by
    // retention) gets the same refusal, not the version-vector guess: the
    // vector heuristic could tombstone a stroke a web revert restored or a
    // late op re-introduced (attack panel H3/H4 — the last false-deletion
    // window). Deletions must come from EXACT provenance or not at all;
    // the cost is only that a beyond-retention device's absence-deletions
    // don't auto-propagate (its explicit eraser tombstones still do).
    // Moot today (RETENTION_KEEP_ALL); load-bearing the day truncation is
    // enabled. If that day comes, add device-base PINNING (clamp the floor
    // to the oldest base a live device token still holds) so real undo
    // propagation survives.
    const removals = causalBase
      ? deviceRemovedTombstones(prev, bytes, causalBase)
      : [];
    const allOps = removals.length > 0 ? [...ops, ...removals] : ops;
    if (allOps.length > 0) {
      this.appendOps(user, doc, page, allOps.map(encodeOp), DEVICE_BRIDGE_AUTHOR);
    }
    // RUNTIME BYTE-EQUALITY GUARD: `complete` promises the ops alone
    // reproduce this push byte-exactly — every violation of that promise so
    // far (2dp rounding 2026-07-14, valueless dead blocks 2026-07-16) became
    // the daemon rewriting the page under the user's pen, because the ops
    // were the ONLY record of the push. Enforce the promise instead of
    // assuming it: verify the reconstruction, and on any unknown diff
    // vocabulary gap demote to the snapshot path (cloud stays
    // device-faithful; no ops-only divergence can survive a push) and say so
    // loudly. Divergence is EXPECTED when the causal-base gate dropped a
    // tombstone (a web restore must win) or removals were inferred — the
    // merged pullback reconciles the device there, so those skip the check.
    const replayed = allOps.length > 0 ? this.reconstructDevicePage(user, doc, page, true) : before;
    const replay = replayed.bytes;
    let faithful = complete;
    if (currentNativeBase) {
      faithful = Buffer.compare(replay, bytes) === 0;
    } else if (complete && ops.length === rawOps.length && removals.length === 0) {
      if (Buffer.compare(replay, bytes) !== 0) {
        // a mismatch that is PURELY cloud-extra content (web edits the tablet
        // hasn't pulled) is intended — the merged pullback delivers it. Any
        // device item missing or altered, or a mismatch with nothing extra to
        // explain it, is a vocabulary gap.
        const reproduced = deviceLinesReproduced(bytes, replay);
        if (!reproduced || !contentBeyond(bytes, replay)) {
          console.error(
            `weft-cloud: byte-equality violation on ${doc}/${page}: ops-path reconstruction diverges from the device push (items reproduced: ${reproduced}); storing snapshot fallback`,
          );
          faithful = false;
        }
      }
    }
    // The stroke diff cannot see opaque native text. A concurrent stroke alone
    // must never cause a different opaque value to be acknowledged and lost.
    if (faithful && !currentNativeBase) verifyOpaqueRootText(nextDoc, headDoc, true);
    let after = replay;
    let savedLineage: RootTextLineage | undefined;
    if (!faithful) {
      const textLineage = this.nativeTextConvergence
        ? this.mergeTextLineage(user, doc, page, { bytes: prev, revision }, baseRevision, causalBase) : undefined;
      const merged = mergeForSnapshot(bytes, prev, causalBase ? { baseRm: causalBase } : "never", textLineage);
      savedLineage = textLineage?.result;
      // Keep the original wire representation when the acknowledged page
      // matches the relay and the snapshot merge leaves its meaning intact.
      after = currentNativeBase && Buffer.compare(RmDocument.parse(bytes).serialize(), merged) === 0
        ? bytes : merged;
    } else if (removals.length > 0) {
      // The log carries inferred undo for readers. Preserve its physical
      // deletion in the checkpoint so the tablet can redo the same ID.
      after = removeInferredUndoTombstones(replay, removals);
    }
    const checkpointChanged = after !== replay && Buffer.compare(replay, after) !== 0;
    if (checkpointChanged) {
      const head = this.latestOpSeq(user, doc, page);
      // Fold the current overlay through the same head pinned by the snapshot.
      const { overlay } = this.stateAt(user, doc, page, head);
      this.putSnapshot(user, doc, page, encodeSnapshot(after, overlay), false, head, {
        unmatchedErases: replayed.unmatchedErases,
        textLineage: faithful && this.nativeTextConvergence
          ? this.checkpointTextLineage(user, doc, page, revision) : savedLineage,
      });
    }
    // an idempotent carry-through (xochitl re-saving the same content) yields
    // no ops and no snapshot — report unchanged so the caller emits nothing.
    // The returned marker includes the snapshot head so the daemon's
    // remembered revision stays consistent with future change rows.
    const changed = allOps.length > 0 || checkpointChanged;
    // Publish one change row for the final head, including any fallback snapshot.
    if (changed) this.recordOpChange(user, doc, page, originClient);
    // `merged`: does the server's post-put state contain content the incoming
    // bytes LACK? True when the union-merge folded in concurrent web edits
    // (text the tablet hasn't seen), when the reconstruction holds web items
    // the tablet never pulled (a change row it missed), or when a web restore
    // resurrected an item the device still carries as dead. The daemon then
    // pulls right back, closing the divergence window instead of waiting for
    // the next foreign edit that may never come. Compared SEMANTICALLY
    // (contentBeyond: items + structure fingerprint + dead-vs-live), never by
    // byte equality — the merge re-serializes, so bytes always differ and a
    // byte compare would make every push trigger a spurious pull + tablet
    // file rewrite + reload.
    return {
      revision: this.deviceRevision(user, doc, page),
      changed,
      merged: repairedStaleInk || rekey.rekeyed > 0 || rejectedAdd || contentBeyond(bytes, after),
      ...(nativeProof && { nativeSha256: sha256hex(checkpointChanged ? after : replay) }),
    };
  }

  /** Prune change rows older than `retentionMs` (#63: the table was
   *  append-only and grew without bound). SAFE because of the revision
   *  sweep: a daemon whose cursor predates the retained window misses those
   *  rows, but its next sweep compares absolute markers and re-pulls
   *  whatever the pruned changes carried. MAX(seq) — the sweep's ETag
   *  validator — is unaffected (only old rows go, never the newest). */
  pruneChanges(retentionMs: number): number {
    return this.db.run("DELETE FROM changes WHERE created_at < ?", [
      Date.now() - retentionMs,
    ]).changes;
  }

  /** The user's newest change seq (0 if none) — the cheap VALIDATOR for the
   *  revision sweep. Every page-content mutation writes a change row, so an
   *  unchanged max seq proves the whole pageRevisions map is unchanged and
   *  the sweep can 304 with zero body instead of shipping every marker to a
   *  battery-powered tablet each reconcile. (seedSnapshotFromBlob writes no
   *  row, but the seed is byte-identical to the blob it mirrors — skipping
   *  that pull loses nothing.) */
  latestChangeSeq(userId: string): number {
    const row = this.db
      .query<{ s: number | null }, [string]>(
        "SELECT MAX(seq) AS s FROM changes WHERE user_id=?",
      )
      .get(userId);
    return row?.s ?? 0;
  }

  /** Every page this user has server-side, with its current device-facing
   *  revision (op-mode marker, or the blob sha for legacy pages). Backs the
   *  daemon's reconcile sweep (GET /api/revisions): a page whose cloud
   *  revision differs from the daemon's remembered one is re-pulled, so a
   *  change row that was ever missed or skipped self-heals instead of
   *  diverging forever. */
  pageRevisions(user: string): Record<string, string> {
    // One statement keeps page discovery and every head in the same SQLite
    // read snapshot, without a separate round trip for each page and cursor.
    const rows = this.db.query<{
      doc: string; page: string; op: number | null;
      snapshot: number | null; blob: string | null;
    }, [string]>(`
      WITH keys AS (
        SELECT doc, page FROM pages WHERE user_id=?1
        UNION SELECT DISTINCT doc, page FROM page_ops WHERE user_id=?1
        UNION SELECT DISTINCT doc, page FROM page_snapshots WHERE user_id=?1
      )
      SELECT k.doc, k.page,
        (SELECT MAX(seq) FROM page_ops
         WHERE user_id=?1 AND doc=k.doc AND page=k.page) AS op,
        (SELECT MAX(seq) FROM page_snapshots
         WHERE user_id=?1 AND doc=k.doc AND page=k.page) AS snapshot,
        (SELECT revision FROM pages
         WHERE user_id=?1 AND doc=k.doc AND page=k.page) AS blob
      FROM keys k
    `).all(user);
    return Object.fromEntries(rows.map(({ doc, page, op, snapshot, blob }) => [
      `${doc}/${page}`,
      op || snapshot ? opMarker(op ?? 0, snapshot ?? 0) : blob ?? "",
    ]));
  }

  /** An append receipt survives history truncation and suppresses a retry's
   * effects before even checking storage quota. */
  /** A receipt may outlive the HTTP connection. Before SQLite certifies it,
   * sync any new checkpoint files plus the current dependency and its
   * directory entries. Do not change the normal publication path. */
  private publishGuardedPage<T extends { kind: string }>(
    user: string, doc: string, page: string, write: () => T,
  ): T {
    if (this.db.inTransaction) throw new Error("Guarded receipt requires an outer durable transaction");
    return withFullDurability(this.db, () => this.publishPage(user, doc, page, () => {
      const result = write();
      if (result.kind !== "accepted") return result;
      const staged = new Set(this.stagedPageFiles);
      const head = this.latestSnapshotRow(user, doc, page);
      if (head) {
        const path = this.existingSnapshotPath(head.path);
        if (!path || statSync(path).size !== head.size) throw new SnapshotUnavailable();
        staged.add(path);
      }
      if (staged.size) {
        for (const path of staged) this.syncPath(path);
        this.syncPath(join(this.filesDir, "snapshots"));
        this.syncPath(this.filesDir);
        this.syncPath(dirname(this.filesDir));
      }
      return result;
    }));
  }

  publishOpsOnce(
    user: string,
    doc: string,
    page: string,
    batchId: string,
    bytes: Uint8Array,
    append: () => { firstSeq: number; lastSeq: number },
    baseSeq?: number,
    mayPublish = true,
  ):
    | { kind: "accepted"; range: { firstSeq: number; lastSeq: number }; duplicate: boolean }
    | { kind: "reused" }
    | { kind: "wrong-epoch" }
    | { kind: "stale"; currentSeq: number } {
    const hash = (baseSeq === undefined ? "" : `base:${baseSeq}:`) + sha256hex(bytes);
    return this.publishGuardedPage(user, doc, page, () => {
      const key: [string, string, string, string] = [user, doc, page, batchId];
      const prior = this.db.query<
        { request_hash: string; first_seq: number; last_seq: number },
        typeof key
      >(
        `SELECT request_hash, first_seq, last_seq FROM page_op_batch_receipts
         WHERE user_id=? AND doc=? AND page=? AND batch_id=?`,
      ).get(...key);
      if (prior) {
        if (prior.request_hash !== hash) return { kind: "reused" };
        this.latestSnapshotReference(user, doc, page, true);
        return { kind: "accepted", range: { firstSeq: prior.first_seq, lastSeq: prior.last_seq }, duplicate: true };
      }
      if (!mayPublish) return { kind: "wrong-epoch" };
      if (baseSeq !== undefined) {
        const currentSeq = this.latestSnapshotReference(user, doc, page, true)?.seq ?? 0;
        if (currentSeq !== baseSeq) return { kind: "stale", currentSeq };
      }
      const range = append();
      this.db.run(
        `INSERT INTO page_op_batch_receipts
         (user_id, doc, page, batch_id, request_hash, first_seq, last_seq) VALUES (?,?,?,?,?,?,?)`,
        [...key, hash, range.firstSeq, range.lastSeq],
      );
      return { kind: "accepted", range, duplicate: false };
    });
  }

  private proveStaleRootText(
    user: string, doc: string, page: string, baseSeq: number, currentSeq: number,
    batch: Pick<SnapshotBatch, "snapshot" | "deltas">,
  ): StaleRootText | null {
    if (baseSeq <= 0 || baseSeq > currentSeq || batch.deltas.length > 0) return null;
    if (this.db.query(
      "SELECT 1 FROM page_snapshots WHERE user_id=? AND doc=? AND page=? AND seq>? AND seq<=? AND revert=1 LIMIT 1",
    ).get(user, doc, page, baseSeq, currentSeq)) return null;
    const retained = this.getSnapshotBytes(user, doc, page, baseSeq);
    if (!retained) return null;
    let ancestor: RmDocument, branch: RmDocument;
    try {
      const base = decodeSnapshot(retained);
      const incoming = decodeSnapshot(batch.snapshot);
      const withTombstones = (overlay: OverlayDocument) => ({ ...overlay, tombstones: overlay.tombstones ?? {} });
      if (!isDeepStrictEqual(withTombstones(base.overlay), withTombstones(incoming.overlay))) return null;
      ancestor = RmDocument.parse(base.rm);
      branch = RmDocument.parse(incoming.rm);
      if (Buffer.compare(ancestor.serialize(), base.rm) !== 0 ||
          Buffer.compare(branch.serialize(), incoming.rm) !== 0) return null;
    } catch {
      return null;
    }
    const baseText = understoodRootText(ancestor), branchText = understoodRootText(branch);
    if (!baseText || !branchText || Buffer.compare(writeBlocks([baseText]), writeBlocks([branchText])) === 0) return null;
    const authors = branch.authorTable();
    if ([...ancestor.authorTable()].some(([slot, uuid]) => authors.get(slot) !== uuid) ||
        !sameNonTextWire(ancestor, branch)) return null;
    // Do not copy even the old anchor registers: this edit only proved its
    // root text. The receiver retains its authoritative scene and overlay.
    const text = RmDocument.parse(writeBlocks(branch.blocks.filter(block =>
      block.type === "rootText" || block.type === "authorIds")));
    return { ancestor, text, lineage: this.readCheckpointTextLineage(user, doc, page, baseSeq) };
  }

  private provePinnedRootText(
    user: string, doc: string, page: string, baseRevision: string, currentSeq: number,
    batch: Pick<SnapshotBatch, "snapshot" | "deltas">,
  ): StaleRootText | null {
    const marker = parseOpMarker(baseRevision);
    if (!marker?.snapSeq) return null;
    const retained = this.db.query<{ op_seq: number }, [string, string, string, number]>(
      "SELECT op_seq FROM page_snapshots WHERE user_id=? AND doc=? AND page=? AND seq=?",
    ).get(user, doc, page, marker.snapSeq);
    if (retained?.op_seq !== marker.opSeq) return null;
    return this.proveStaleRootText(user, doc, page, marker.snapSeq, currentSeq, batch);
  }

  private putStaleRootText(
    user: string, doc: string, page: string, branch: StaleRootText,
    overlay = this.overlayAtHead(user, doc, page, true),
  ): { seq: number; merged: boolean } | null {
    const current = this.reconstructDevicePage(user, doc, page);
    const head = RmDocument.parse(current.bytes);
    if (!understoodRootText(head) || Buffer.compare(head.serialize(), current.bytes) !== 0) return null;
    const next = RmDocument.parse(current.bytes);
    const lineage: RootTextMergeLineage = {
      ancestor: branch.ancestor, ancestorIsIncoming: true,
      publisher: this.checkpointTextLineage(user, doc, page, current.revision),
      relay: branch.lineage,
    };
    mergeRootTextInto(next, branch.text, lineage);
    if (!sameNonTextWire(head, next)) return null;
    return {
      seq: this.putSnapshot(user, doc, page, encodeSnapshot(next.serialize(), overlay),
        false, undefined, { textLineage: lineage.result }),
      merged: true,
    };
  }

  stockNativeAdmission(user: string, doc: string, page: string, token: string, parents: readonly string[] | null) {
    if (!this.observationDevice(user, token)) return "unauthorized";
    // A device can move a notebook before its new folder appears in the relay catalogue.
    const excluded = new Set(this.getSyncExclusions(user));
    if (excluded.size) {
      if (!parents) return "excluded";
      const catalogue = nativeOriginCatalogue(this.getDocuments(user));
      const checked = new Set<string>();
      for (const start of [doc, ...parents]) {
        const path = new Set<string>();
        for (let id = start; id && !checked.has(id); ) {
          // A new document has no relay ancestry yet. Only discovery can
          // accept its bytes, after a separate check for any previous state.
          if (id === doc && !catalogue.has(id) && !excluded.has(id)) break;
          const entry = catalogue.get(id);
          if (excluded.has(id) || path.has(id) || !entry || entry.deleted || typeof entry.parent !== "string" ||
              (id !== doc && entry.type !== "folder")) return "excluded";
          path.add(id);
          id = entry.parent;
        }
        for (const id of path) checked.add(id);
      }
    }
    if (!this.hasVisiblePage(user, doc, page)) return "unknown-page";
    const retention = this.retentionState(user, doc);
    if (retention && retention !== "ready") return "retention";
    const catalogue = this.db.query<{ retired: string }, [string]>(`
      SELECT retired_notebook_pages AS retired FROM documents WHERE user_id=?`).get(user);
    const retired = JSON.parse(catalogue?.retired ?? "{}") as Record<string, string[]>;
    return retired[doc]?.includes(page) ? "unknown-page" : null;
  }

  // A partial tablet catalogue has no deletion authority. Discovery creates
  // one document only if there is no live, retired or orphaned state for it.
  stockNotebookAdmission(user: string, doc: string, token: string) {
    if (this.isAccountFenced(user)) return "closed";
    if (!this.observationDevice(user, token)) return "unauthorized";
    // The relay cannot resolve a concurrent folder move for an unknown notebook.
    if (this.getSyncExclusions(user).length) return "excluded";
    const row = this.db.query<{ json: string; retired: string; titles: string; receipts: string }, [string]>(`SELECT json,
      retired_notebook_pages AS retired, notebook_title_generations AS titles, notebook_title_receipts AS receipts FROM documents WHERE user_id=?`).get(user);
    if (row) {
      const list = JSON.parse(row.json);
      if (!Array.isArray(list?.documents) || list.documents.some((entry: { id?: string } | null) => entry?.id === doc)
          || Object.hasOwn(JSON.parse(row.retired), doc) || Object.hasOwn(JSON.parse(row.titles), doc)
          || Object.keys(JSON.parse(row.receipts)).some(key => JSON.parse(key)[0] === doc)) return "known";
    }
    for (const table of [...RETAINED_PAYLOAD_TABLES, "changes", "document_retention", "document_imports",
      "page_asset_lineage", "page_asset_observations", "page_floors", "page_native_observations",
      "page_native_ink_origins", "device_doc_manifests", "device_excluded_present", "web_opens"]) {
      if (this.db.query(`SELECT 1 FROM ${table} WHERE user_id=? AND doc=? LIMIT 1`).get(user, doc)) return "known";
    }
    if (this.db.query("SELECT 1 FROM duplicate_recoveries WHERE user_id=? AND (doc=? OR source_doc=?) LIMIT 1")
        .get(user, doc, doc)) return "known";
    return "available";
  }

  discoverStockNotebook(user: string, doc: string, page: string, token: string, name: string,
    times: Pick<DocumentInfo, "createdTime" | "lastModified" | "lastOpened">, capture: string, native: Uint8Array, admit: (size: number) => void, checkQuota: (before: number, after: number) => void) {
    return this.publishPage(user, doc, page, () => {
      const status = this.stockNotebookAdmission(user, doc, token);
      if (status !== "available") return status;
      const usage = this.usageBytes(user, "created");
      admit(native.length + saveReceiptBytes(user, doc, page));
      const saved = this.putPage(user, doc, page, "", native, "stock-native");
      if (!("revision" in saved)) throw new Error("New native page already has a head");
      const list = JSON.parse(this.getDocuments(user));
      list.documents.push({ id: doc, name, type: "notebook", parent: "", ...times,
        pages: [{ id: page, template: "Blank" }] });
      this.putDocuments(user, JSON.stringify(list));
      this.db.run("INSERT INTO device_doc_manifests (user_id,device,doc,page_catalogue,reported_metadata) VALUES (?,?,?,?,?)",
        [user, sha256hex(Buffer.from(token)), doc, JSON.stringify([page]),
          JSON.stringify({ name, parent: "", lastModified: times.lastModified ?? 0 })]);
      this.db.run(`INSERT INTO page_snapshot_receipts
        (user_id,doc,page,publication_id,request_hash,base_seq,seq,merged) VALUES (?,?,?,?,?,0,0,0)`,
        [user, doc, page, "stock-native:" + capture, saved.revision]);
      // Discovery establishes source inventory authority for the new document.
      // A pending full catalogue from that source must take a fresh base.
      const inventory = this.deviceInventoryState(user, token);
      if (!inventory) throw new Error("Discovery device lost inventory authority");
      this.advanceDeviceInventory(user, token, inventory.requiresBase, inventory.paired);
      checkQuota(usage, this.usageBytes(user, "created"));
      return "created" as const;
    });
  }

  private confirmNativeAncestry(user: string, entries: ReturnType<typeof nativeOriginCatalogue>, doc: string, ancestry: string) {
    const chain = pairedCatalogueChain(entries, doc, new Set(this.getSyncExclusions(user)), {})?.slice(1);
    return chain && chain.length <= 128 && (chain.join(",") || "root") === ancestry ? chain : null;
  }

  private nativeInkOriginScope(user: string, doc: string, page: string, token: string, ancestry?: string) {
    if (this.isAccountFenced(user)) return { status: "closed" } as const;
    const device = this.observationDevice(user, token);
    if (!device) return { status: "unauthorized" } as const;
    if (this.isDocExcluded(user, doc)) return { status: "excluded" } as const;
    const catalogue = this.db.query<{ json: string; retired: string }, [string]>(`
      SELECT json, retired_notebook_pages AS retired FROM documents WHERE user_id=?`).get(user);
    if (!catalogue) return { status: "unknown-page" } as const;
    const retired = JSON.parse(catalogue.retired) as Record<string, string[]>;
    const entries = nativeOriginCatalogue(catalogue.json);
    if (ancestry !== undefined && !this.confirmNativeAncestry(user, entries, doc, ancestry)) {
      return { status: "ancestry-changed" } as const;
    }
    if (retired[doc]?.includes(page) || !nativeOriginLivePages(entries, doc)?.has(page)) {
      return { status: "unknown-page" } as const;
    }
    const retention = this.retentionState(user, doc);
    if (retention && retention !== "ready") return { status: "retention" } as const;
    return { status: "ready", device } as const;
  }

  private publishNativeInkOrigin<T extends { status: string }>(
    user: string, doc: string, page: string, write: () => T,
  ): T {
    return this.publishGuardedPage(user, doc, page, () => {
      const result = write();
      return { kind: result.status === "merged" || result.status === "enrolled" ? "accepted" : "other", result };
    }).result;
  }

  private nativeInkOriginRow(user: string, doc: string, page: string, device: string, enrollment: string) {
    const row = this.db.query<
      { active: number; state: string; size: number }, [string, string, string, string, string]
    >(`SELECT active, state, size FROM page_native_ink_origins
      WHERE user_id=? AND doc=? AND page=? AND device=? AND enrollment=?`).get(user, doc, page, device, enrollment);
    return row && { ...row, state: JSON.parse(row.state) as StoredNativeInkOrigin };
  }

  private nativeInkOriginBytes(key: readonly [string, string, string, string, string], sha256: string): Uint8Array {
    const row = this.db.query<{ marked: Uint8Array }, [string, string, string, string, string]>(
      `SELECT marked FROM page_native_ink_origin_bases WHERE user_id=? AND doc=? AND page=? AND device=? AND enrollment=?`,
    ).get(...key);
    if (!row || sha256hex(row.marked) !== sha256) throw new CheckpointUnavailableError();
    return row.marked;
  }

  private nativeInkReceipt(
    key: readonly [string, string, string, string, string], capture: string,
  ): NativeInkReceipt | null {
    const row = this.db.query<{ receipt: string }, [string, string, string, string, string, string]>(`
      SELECT receipt FROM page_native_ink_origin_receipts
      WHERE user_id=? AND doc=? AND page=? AND device=? AND enrollment=? AND capture=?`).get(...key, capture);
    return row ? JSON.parse(row.receipt) as NativeInkReceipt : null;
  }

  private supportsNativeInkOrigin(user: string, doc: string, page: string, observed?: true) {
    return this.isOpModePage(user, doc, page) || (observed === true && this.getOverlay(user, doc, page) === null);
  }

  private nativeInkOriginHead(user: string, doc: string, page: string) {
    if (this.isOpModePage(user, doc, page)) return this.reconstructDevicePage(user, doc, page, true);
    const legacy = this.getPage(user, doc, page);
    return legacy && { ...legacy, unmatchedErases: [] as OpRef[] };
  }

  enrollNativeInkOrigin(user: string, doc: string, page: string, token: string,
    request: NativeInkEnrollment, currentAuthority: string, admit: (bytes: number) => void, ancestry?: string,
  ) {
    return this.publishNativeInkOrigin(user, doc, page, () => {
      const scope = this.nativeInkOriginScope(user, doc, page, token, ancestry);
      if (scope.status !== "ready") return scope;
      if (request.authority !== currentAuthority) return { status: "stale-origin" } as const;
      if (!this.supportsNativeInkOrigin(user, doc, page, request.observed)) {
        return { status: "unsupported-page" } as const;
      }
      const current = this.nativeInkOriginHead(user, doc, page);
      if (!current) return { status: "unknown-page" } as const;
      if (request.observed && (ancestry === undefined || request.continuation)) {
        return { status: "stale-origin" } as const;
      }
      const key = [user, doc, page, scope.device, request.requestId] as const;
      const previous = this.nativeInkOriginRow(...key);
      if (previous) {
        if (!isDeepStrictEqual(previous.state.enrollment, request)) return { status: "reused-capture" } as const;
        if (!previous.active || !!previous.state.orderedAncestry !== (ancestry !== undefined)) {
          return { status: "stale-origin" } as const;
        }
        if (request.observed || request.continuation) {
          if (current.revision !== request.baseRevision || sha256hex(current.bytes) !== request.baseSha256 ||
              (previous.state.textLineageDigest !== undefined && previous.state.textLineageDigest !==
                nativeInkTextLineageDigest(this.checkpointTextLineage(user, doc, page, current.revision)))) {
            return { status: "stale-origin" } as const;
          }
        }
        const sha256 = previous.state.markedSha256;
        return { status: "enrolled", bytes: this.nativeInkOriginBytes(key, sha256), sha256 } as const;
      }
      if (current.revision !== request.baseRevision || sha256hex(current.bytes) !== request.baseSha256) {
        return { status: "stale-origin" } as const;
      }
      const pending = this.db.query(`
        SELECT 1 FROM page_native_ink_origins
        WHERE user_id=? AND doc=? AND page=? AND device=? AND active=1
          AND json_extract(state, '$.pending.authority')=?
          AND json_extract(state, '$.pending.expiresAt')>?`
      ).get(user, doc, page, scope.device, currentAuthority, Date.now());
      if (pending) return { status: "stale-origin" } as const;
      const lineage = () => nativeInkTextLineageDigest(this.checkpointTextLineage(user, doc, page, current.revision));
      let bytes: Uint8Array;
      let hasRootText: boolean;
      let marker: NativeInkOriginState["marker"];
      if (request.continuation) {
        const next = request.continuation;
        const previousKey = [user, doc, page, scope.device, next.enrollmentId] as const;
        const source = this.nativeInkOriginRow(...previousKey);
        const receipt = this.nativeInkReceipt(previousKey, next.captureId);
        if (!source?.active || source.state.generation < 1 || source.state.enrollment.authority !== currentAuthority ||
            !(source.state.lastCaptureId === next.captureId || (!source.state.lastCaptureId && source.state.generation === 1)) ||
            receipt?.sha256 !== next.captureSha256 || receipt.revision !== current.revision ||
            receipt.nativeSha256 !== request.baseSha256 ||
            (source.state.textLineageDigest !== undefined && source.state.textLineageDigest !== lineage())) {
          return { status: "stale-origin" } as const;
        }
      }
      if (request.observed || request.continuation) {
        const canonical = inspectNativeInkContinuation(current.bytes);
        if (!canonical) return { status: "unsupported-page" } as const;
        bytes = current.bytes;
        hasRootText = canonical.hasRootText;
      } else {
        const markerAuthor = crypto.randomUUID();
        const marked = createNativeInkOrigin(current.bytes, markerAuthor);
        if (!marked) return { status: "unsupported-page" } as const;
        bytes = marked.bytes;
        marker = { author: markerAuthor, clock: marked.clock };
        hasRootText = marked.hasRootText;
      }
      const state: StoredNativeInkOrigin = {
        enrollment: request, ...(marker && { marker }), ...(hasRootText && { textLineageDigest: lineage() }),
        ...(ancestry !== undefined && { orderedAncestry: true as const }),
        markedSha256: sha256hex(bytes), generation: 0,
      };
      const serialized = JSON.stringify(state);
      const size = Buffer.byteLength(serialized) + 2048;
      admit(size + bytes.length);
      this.requireDatabaseHeadroom(size + bytes.length);
      this.db.run(`UPDATE page_native_ink_origins SET active=0
        WHERE user_id=? AND doc=? AND page=? AND device=? AND active=1`, key.slice(0, 4));
      this.db.run(`INSERT INTO page_native_ink_origins
        (user_id,doc,page,device,enrollment,active,state,size) VALUES (?,?,?,?,?,1,?,?)`,
        [...key, serialized, size]);
      this.db.run(`INSERT INTO page_native_ink_origin_bases
        (user_id,doc,page,device,enrollment,marked) VALUES (?,?,?,?,?,?)`, [...key, bytes]);
      return { status: "enrolled", bytes, sha256: state.markedSha256 } as const;
    });
  }

  grantNativeInkWitness(user: string, doc: string, page: string, token: string,
    witness: NativeInkWitness, currentAuthority: string,
  ) {
    return this.publishNativeInkOrigin(user, doc, page, () => {
      const scope = this.nativeInkOriginScope(user, doc, page, token, witness.ancestry);
      if (scope.status !== "ready") return scope;
      const key = [user, doc, page, scope.device, witness.enrollmentId] as const;
      const row = this.nativeInkOriginRow(...key);
      if (!row?.active || (row.state.orderedAncestry && witness.ancestry === undefined) ||
          witness.authority !== currentAuthority ||
          ((row.state.enrollment.continuation || row.state.enrollment.observed) &&
            (row.state.enrollment.authority !== currentAuthority || row.state.generation !== 0)) ||
          witness.journalAnchor !== row.state.enrollment.journalAnchor ||
          witness.generation !== row.state.generation + 1) return { status: "stale-origin" } as const;
      if (this.nativeInkReceipt(key, witness.captureId)) return { status: "reused-capture" } as const;
      if (!this.supportsNativeInkOrigin(user, doc, page, row.state.enrollment.observed)) {
        return { status: "unsupported-page" } as const;
      }
      const now = Date.now();
      const pending = row.state.pending;
      const { ancestry, ...witnessFields } = witness;
      const scopedWitness = ancestry === undefined ? witnessFields
        : { ...witnessFields, ancestryHash: sha256hex(Buffer.from(ancestry)) };
      if (pending && pending.expiresAt > now && pending.authority === currentAuthority) {
        const { grantId, expiresAt, ...capture } = pending;
        return isDeepStrictEqual(capture, scopedWitness)
          ? { status: "granted", grantId, expiresAt } as const
          : { status: "stale-origin" } as const;
      }
      const grantId = crypto.randomUUID();
      const expiresAt = now + NATIVE_INK_GRANT_MS;
      row.state.pending = { ...scopedWitness, grantId, expiresAt };
      if (ancestry !== undefined) row.state.orderedAncestry = true;
      this.requireDatabaseHeadroom(row.size);
      this.db.run(`UPDATE page_native_ink_origins SET state=?
        WHERE user_id=? AND doc=? AND page=? AND device=? AND enrollment=?`,
        [JSON.stringify(row.state), ...key]);
      return { status: "granted", grantId, expiresAt } as const;
    });
  }

  readNativeInkOriginReceipt(user: string, doc: string, page: string, token: string,
    enrollment: string, capture: string, sha256: string,
  ) {
    return this.db.transaction(() => {
      const scope = this.nativeInkOriginScope(user, doc, page, token);
      if (scope.status !== "ready") return scope;
      const receipt = this.nativeInkReceipt([user, doc, page, scope.device, enrollment], capture);
      if (!receipt) return null;
      return receipt.sha256 === sha256 ? receipt : { status: "reused-capture" } as const;
    })();
  }

  private activeNativeInkGrant(state: NativeInkOriginState,
    request: { grant: string; capture: string; sha256: string; ancestry?: string }, authority: string,
  ) {
    const grant = state.pending;
    const ancestryHash = request.ancestry === undefined ? undefined : sha256hex(Buffer.from(request.ancestry));
    return grant && (!state.orderedAncestry || ancestryHash !== undefined) &&
      (!(state.enrollment.continuation || state.enrollment.observed) || state.enrollment.authority === authority) &&
      grant.authority === authority && grant.grantId === request.grant &&
      grant.expiresAt > Date.now() && grant.generation === state.generation + 1 &&
      grant.captureId === request.capture && grant.captureSha256 === request.sha256 &&
      grant.ancestryHash === ancestryHash ? grant : null;
  }

  preflightWitnessedNativeInk(user: string, doc: string, page: string, token: string,
    request: { enrollment: string; grant: string; capture: string; sha256: string; ancestry?: string }, authority: string,
  ) {
    return this.db.transaction(() => {
      const scope = this.nativeInkOriginScope(user, doc, page, token, request.ancestry);
      if (scope.status !== "ready") return scope.status;
      const key = [user, doc, page, scope.device, request.enrollment] as const;
      const prior = this.nativeInkReceipt(key, request.capture);
      if (prior) return prior.sha256 === request.sha256 ? null : "reused-capture";
      const row = this.nativeInkOriginRow(...key);
      if (!row?.active || !this.activeNativeInkGrant(row.state, request, authority)) return "stale-origin";
      return this.supportsNativeInkOrigin(user, doc, page, row.state.enrollment.observed) ? null : "unsupported-page";
    })();
  }

  publishWitnessedNativeInk(user: string, doc: string, page: string, token: string,
    request: { enrollment: string; grant: string; capture: string; sha256: string; ancestry?: string }, bytes: Uint8Array,
    currentAuthority: string, admit: (bytes: number) => void, checkQuota: (before: number, after: number) => void,
  ) {
    return this.publishNativeInkOrigin(user, doc, page, () => {
      const scope = this.nativeInkOriginScope(user, doc, page, token, request.ancestry);
      if (scope.status !== "ready") return scope;
      if (sha256hex(bytes) !== request.sha256) return { status: "reused-capture" } as const;
      const key = [user, doc, page, scope.device, request.enrollment] as const;
      const prior = this.nativeInkReceipt(key, request.capture);
      if (prior) return prior.sha256 === request.sha256 ? { ...prior, changed: false }
        : { status: "reused-capture" } as const;
      const row = this.nativeInkOriginRow(...key);
      if (!row?.active) return { status: "stale-origin" } as const;
      const grant = this.activeNativeInkGrant(row.state, request, currentAuthority);
      if (!grant) return { status: "stale-origin" } as const;
      if (!this.supportsNativeInkOrigin(user, doc, page, row.state.enrollment.observed)) {
        return { status: "unsupported-page" } as const;
      }
      const marked = this.nativeInkOriginBytes(key, row.state.markedSha256);
      const current = this.nativeInkOriginHead(user, doc, page);
      if (!current) return { status: "unknown-page" } as const;
      const textLineage = this.checkpointTextLineage(user, doc, page, current.revision);
      if (row.state.textLineageDigest !== undefined &&
          row.state.textLineageDigest !== nativeInkTextLineageDigest(textLineage)) {
        return { status: "unsupported-page" } as const;
      }
      const published = new Map(this.db.query<
        { ink_id: string; geometry: string | null; erased: number }, [string, string, string, string, string]
      >(`SELECT ink_id, geometry, erased FROM page_native_ink_origin_seen
        WHERE user_id=? AND doc=? AND page=? AND device=? AND enrollment=?`).all(...key)
        .map(item => [item.ink_id, { geometry: item.geometry, erased: item.erased === 1 }]));
      const canonical = row.state.enrollment.continuation || row.state.enrollment.observed;
      if (canonical ? row.state.marker !== undefined : !row.state.marker) {
        return { status: "stale-origin" } as const;
      }
      const merge = mergeNativeInkOrigin(marked, bytes, current.bytes, row.state.marker ?? null,
        current.unmatchedErases, published, row.state.undo);
      if (!merge) return { status: "unsupported-page" } as const;
      if (grant.expiresAt <= Date.now()) return { status: "stale-origin" } as const;
      const opSeq = this.latestOpSeq(user, doc, page);
      const usage = this.usageBytes(user, "created");
      const nativeSha256 = sha256hex(merge.bytes);
      const overlay = this.overlayAtHead(user, doc, page, true);
      let aliasBytes = 0;
      for (const [source, ref] of merge.moves ?? []) {
        aliasBytes += saveReceiptBytes(user, doc, page, source, ref.authorUuid, String(ref.clock));
      }
      const moves = merge.moves;
      if (moves?.size) {
        for (const shape of overlay.shapes) {
          if (!shape.rendered.some(part => part.items.some(item => moves.has(itemRefKey(item))))) continue;
          if (!shape.version || !canFoldVersion(shape.version)) return { status: "unsupported-page" } as const;
          // Raw anchor coordinates are local to the text. Retain the semantic
          // shape for reattachment, and adopt the detached state on warm clients.
          const ts = Math.max(Date.now(), shape.version.ts + 1);
          if (!Number.isSafeInteger(ts)) return { status: "unsupported-page" } as const;
          shape.version = { ts, actor: DEVICE_BRIDGE_AUTHOR };
          shape.state = "detached";
          for (const part of shape.rendered) part.items = part.items.map(item => moves.get(itemRefKey(item)) ?? item);
        }
      }
      const snapshot = encodeSnapshot(merge.bytes, overlay);
      admit(snapshot.length + saveReceiptBytes(user, doc, page) + aliasBytes);
      this.putSnapshot(user, doc, page, snapshot, false, opSeq, {
        unmatchedErases: current.unmatchedErases,
        textLineage,
      });
      this.recordOpChange(user, doc, page, "native-ink-origin");
      const receipt: NativeInkReceipt = {
        status: "merged", captureId: request.capture, sha256: request.sha256,
        revision: this.deviceRevision(user, doc, page), nativeSha256,
      };
      row.state.generation = grant.generation;
      row.state.lastCaptureId = request.capture;
      if (merge.undo) row.state.undo = merge.undo;
      else delete row.state.undo;
      delete row.state.pending;
      const serialized = JSON.stringify(row.state);
      const size = Buffer.byteLength(serialized) + 2048;
      const body = JSON.stringify(receipt);
      const freshInk = [...merge.published.keys()].filter(id => !published.has(id)).length;
      this.requireDatabaseHeadroom(size + Buffer.byteLength(body) + freshInk * 256 + aliasBytes);
      for (const [source, ref] of merge.moves ?? []) {
        this.db.run(`INSERT OR IGNORE INTO page_native_ink_reanchors
          (user_id,doc,page,source,author,clock,size) VALUES (?,?,?,?,?,?,?)`,
          [user, doc, page, source, ref.authorUuid, ref.clock,
            saveReceiptBytes(user, doc, page, source, ref.authorUuid, String(ref.clock))]);
      }
      this.db.run(`UPDATE page_native_ink_origins SET state=?,size=?
        WHERE user_id=? AND doc=? AND page=? AND device=? AND enrollment=?`, [serialized, size, ...key]);
      this.db.run(`INSERT INTO page_native_ink_origin_receipts
        (user_id,doc,page,device,enrollment,capture,receipt,size) VALUES (?,?,?,?,?,?,?,?)`,
        [...key, request.capture, body, Buffer.byteLength(body) + saveReceiptBytes(...key, request.capture)]);
      const remember = this.db.query(`INSERT INTO page_native_ink_origin_seen
        (user_id,doc,page,device,enrollment,ink_id,geometry) VALUES (?,?,?,?,?,?,?)`);
      for (const [id, ink] of merge.published) if (!published.has(id)) remember.run(...key, id, ink.geometry);
      if (merge.undo) this.db.run(`UPDATE page_native_ink_origin_seen SET erased=1
        WHERE user_id=? AND doc=? AND page=? AND device=? AND enrollment=? AND ink_id=?`,
        [...key, merge.undo.id]);
      checkQuota(usage, this.usageBytes(user, "created"));
      return { ...receipt, changed: true };
    });
  }

  private stockNativeReceipt(user: string, doc: string, page: string, captureId: string, sha256: string) {
    const receipt = this.db.query<{ request_hash: string; merged: number }, [string, string, string, string]>(`
      SELECT request_hash, merged FROM page_snapshot_receipts
      WHERE user_id=? AND doc=? AND page=? AND publication_id=?`).get(user, doc, page, "stock-native:" + captureId);
    if (!receipt) return null;
    return receipt.request_hash === sha256
      ? { status: receipt.merged ? "held" : "accepted", sha256, changed: false } as const
      : { status: "reused-capture" } as const;
  }

  preflightStockNativePage(
    user: string, doc: string, page: string, token: string, parents: readonly string[] | null, capture?: { id: string; sha256: string },
  ) {
    return this.db.transaction(() => {
      const refused = this.stockNativeAdmission(user, doc, page, token, parents);
      if (refused) return { status: refused } as const;
      return capture ? this.stockNativeReceipt(user, doc, page, capture.id, capture.sha256) : null;
    })();
  }

  /** Preserve an unproven stock replacement outside the accepted page stream. */
  ingestStockNativePage(
    user: string, doc: string, page: string, token: string, captureId: string, bytes: Uint8Array, historical: boolean, parents: readonly string[] | null,
    admit: (size: number) => void, checkQuota: (before: number, after: number) => void,
  ) {
    return this.publishPage(user, doc, page, () => {
      const refused = this.stockNativeAdmission(user, doc, page, token, parents);
      if (refused) return { status: refused } as const;
      const sha256 = sha256hex(bytes);
      const publication = "stock-native:" + captureId;
      const receipt = this.stockNativeReceipt(user, doc, page, captureId, sha256);
      if (receipt) return receipt;

      const supportsArchive = (rm: Uint8Array): boolean => {
        try {
          const native = RmDocument.parse(rm);
          if (!native.blocks.length || native.blocks.some(block => block.type === "raw")) return false;
          const images = referencedImageFiles(native);
          return !images.required.size && !images.missingAssets.size;
        } catch {
          return false;
        }
      };
      if (!supportsArchive(bytes)) return { status: "unsupported-page" } as const;

      const opMode = this.isOpModePage(user, doc, page);
      const head = this.latestOpSeq(user, doc, page);
      const state = opMode ? this.stateWithErasesAt(user, doc, page, head, true) : null;
      const current = state ? { bytes: state.rm, revision: this.deviceRevision(user, doc, page) }
        : this.getPage(user, doc, page);
      const overlay = state?.overlay ?? this.overlayAtHead(user, doc, page);
      const baseSeq = this.latestSnapshotSeq(user, doc, page);
      const equal = !!current && Buffer.compare(current.bytes, bytes) === 0;
      // A changed native observation gives no causal proof. Even an apparent
      // addition can replay an older page from before a stock undo.
      const held = historical || (!!current && !equal);
      const before = this.usageBytes(user, "created");
      let seq = baseSeq;
      if (held) {
        if (current && (!supportsArchive(current.bytes) || this.listAssets(user, doc, page).length)) {
          return { status: "unsupported-page" } as const;
        }
        const archives: [Uint8Array, LegacySnapshotRecovery["reason"]][] = [
          [encodeSnapshot(bytes, { shapes: [] }), "stock-native-branch"],
        ];
        if (current) {
          const weft = encodeSnapshot(current.bytes, overlay);
          if (Buffer.compare(archives[0]![0], weft) !== 0) archives.push([weft, "stock-weft-head"]);
        }
        if (archives.some(([container]) => container.length > 32 * 1024 * 1024)) {
          return { status: "unsupported-page" } as const;
        }
        const archiveBytes = archives.reduce((total, [container]) => total + container.length, 0);
        admit(archiveBytes + saveReceiptBytes(user, doc, page));
        this.requireDatabaseHeadroom(archiveBytes);
        // The capture ID scopes deduplication even if the exact same bytes were
        // seen during an earlier, independently observed stock generation.
        const scope = "stock-native:" + captureId + ":" + (current?.revision ?? "");
        const created = Date.now();
        for (const [container, reason] of archives) {
          this.db.run(`INSERT INTO page_legacy_snapshot_recovery
            (user_id, doc, page, id, base_revision, sha256, reason, created_at, bytes)
            VALUES (?,?,?,?,?,?,?,?,?)`,
            [user, doc, page, crypto.randomUUID(), scope, sha256hex(container), reason, created, container]);
        }
      } else if (!equal) {
        const snapshot = encodeSnapshot(bytes, overlay);
        admit(snapshot.length + saveReceiptBytes(user, doc, page));
        seq = this.putSnapshot(user, doc, page, snapshot, false, head, state?.metadata);
        this.recordOpChange(user, doc, page, "stock-native");
      } else {
        admit(saveReceiptBytes(user, doc, page));
      }
      this.db.run(`INSERT INTO page_snapshot_receipts
        (user_id,doc,page,publication_id,request_hash,base_seq,seq,merged) VALUES (?,?,?,?,?,?,?,?)`,
        [user, doc, page, publication, sha256, baseSeq, seq, Number(held)]);
      checkQuota(before, this.usageBytes(user, "created"));
      return { status: held ? "held" : "accepted", sha256, changed: !held && !equal } as const;
    });
  }

  /** A legacy editor may discard its queue on a refused PUT. Keep its exact
   * container outside the accepted stream. The inner publication rolls back
   * before the archive is inserted, under the same durable writer lock. */
  publishLegacySnapshotWithRecovery<T>(
    user: string, doc: string, page: string, bytes: Uint8Array, baseRevision: string,
    checkStorage: () => T | null, checkCheckpointStorage?: (before: number, after: number) => void,
  ): SnapshotPublicationResult<T>
    | { kind: "retained-refusal"; id: string; reason: SnapshotRefusalReason }
    | { kind: "account-fenced" } {
    return this.publishPage(user, doc, page, () => {
      if (this.isAccountFenced(user)) return { kind: "account-fenced" };
      const scope = [user, doc, page, baseRevision] as const;
      let sha256: string | undefined;
      if (this.db.query(`SELECT 1 FROM page_legacy_snapshot_recovery
          WHERE user_id=? AND doc=? AND page=? AND base_revision=? LIMIT 1`).get(...scope)) {
        sha256 = sha256hex(bytes);
        const retained = this.db.query<
          { id: string; bytes: Uint8Array; reason: SnapshotRefusalReason }, [string, string, string, string, string]
        >(`SELECT id, bytes, reason FROM page_legacy_snapshot_recovery
           WHERE user_id=? AND doc=? AND page=? AND base_revision=? AND sha256=?`).get(...scope, sha256);
        if (retained) {
          if (Buffer.compare(retained.bytes, bytes) !== 0) {
            throw new CheckpointUnavailableError(new Error("Refused snapshot integrity mismatch"));
          }
          return { kind: "retained-refusal", id: retained.id, reason: retained.reason };
        }
      }
      // The archive is charged for the exact body this guard already admits.
      const blocked = checkStorage();
      if (blocked !== null) return { kind: "blocked", response: blocked };
      try {
        return this.publishSnapshot<T>(user, doc, page, bytes, null, () => null, undefined, baseRevision, checkCheckpointStorage);
      } catch (error) {
        const reason = snapshotRefusalReason(error);
        if (!reason) throw error;
        const id = crypto.randomUUID();
        this.db.run(`INSERT INTO page_legacy_snapshot_recovery
          (user_id, doc, page, id, base_revision, sha256, reason, created_at, bytes) VALUES (?,?,?,?,?,?,?,?,?)`,
          [user, doc, page, id, baseRevision, sha256 ?? sha256hex(bytes), reason, Date.now(), bytes]);
        return { kind: "retained-refusal", id, reason };
      }
    });
  }

  listLegacySnapshotRecovery(user: string, before: number, doc: string | null, page: string | null) {
    const limit = 50;
    const rows = this.db.query<LegacySnapshotRecovery & { seq: number }, [string, number, string | null, string | null, number]>(`
      SELECT seq, id, doc, page, base_revision AS baseRevision, sha256, reason, length(bytes) AS size, created_at AS createdAt
      FROM page_legacy_snapshot_recovery WHERE user_id=?1 AND seq<?2 AND (?3 IS NULL OR (doc=?3 AND page=?4))
      ORDER BY seq DESC LIMIT ?5
    `).all(user, before, doc, page, limit + 1);
    return {
      drafts: rows.slice(0, limit).map(({ seq, ...draft }) => draft),
      nextBefore: rows.length > limit ? rows[limit - 1]!.seq : null,
    };
  }

  readLegacySnapshotRecovery(user: string, id: string): { sha256: string; bytes: Uint8Array } | null {
    const draft = this.db.query<{ sha256: string; bytes: Uint8Array }, [string, string]>(`
      SELECT sha256, bytes FROM page_legacy_snapshot_recovery WHERE user_id=? AND id=?
    `).get(user, id);
    if (draft && sha256hex(draft.bytes) !== draft.sha256) {
      throw new CheckpointUnavailableError(new Error("Refused snapshot integrity mismatch"));
    }
    return draft;
  }

  deleteLegacySnapshotRecovery(user: string, id: string): boolean {
    return this.db.run("DELETE FROM page_legacy_snapshot_recovery WHERE user_id=? AND id=?", [user, id]).changes > 0;
  }

  /** Accept a client snapshot and its delivery marker in one publication.
   * Receipt matching precedes the base check: a retry of an accepted request
   * is an acknowledgement, even after another writer advanced the page. */
  publishSnapshot<T>(
    user: string,
    doc: string,
    page: string,
    bytes: Uint8Array,
    publication: SnapshotPublication | null,
    checkStorage: () => T | null,
    batch?: SnapshotBatch,
    baseRevision = "",
    checkCheckpointStorage?: (before: number, after: number) => void,
  ): SnapshotPublicationResult<T> {
    const ordinaryBase = publication?.ordinaryBase;
    const requestHash = publication
      ? (batch ? "batch:" : "") + (publication.nativeTextRequired ? "native-text:" : "") +
        (ordinaryBase !== undefined ? `ordinary:${ordinaryBase}:` : "") + sha256hex(bytes)
      : null;
    const write = (): SnapshotPublicationResult<T> => {
      let guardedCheckpoint: ReturnType<CloudStore["latestSnapshotReference"]> = null;
      let staleText: StaleRootText | null = null;
      if (publication) {
        const receipt = this.db.query<
          { request_hash: string; base_seq: number; seq: number; merged: number },
          [string, string, string, string]
        >(`SELECT request_hash, base_seq, seq, merged FROM page_snapshot_receipts
           WHERE user_id=? AND doc=? AND page=? AND publication_id=?`)
          .get(user, doc, page, publication.id);
        if (receipt) {
          if (receipt.request_hash !== requestHash || receipt.base_seq !== publication.baseSeq) {
            return { kind: "reused" };
          }
          // The receipt’s own checkpoint may have been pruned; the current
          // head must still be readable to acknowledge the publication.
          this.latestSnapshotReference(user, doc, page, true);
          return { kind: "accepted", seq: receipt.seq, merged: receipt.merged === 1, duplicate: true };
        }
        if (publication.mayPublish === false) return { kind: "wrong-epoch" };
        guardedCheckpoint = this.latestSnapshotReference(user, doc, page, true);
        const currentSeq = guardedCheckpoint?.seq ?? 0;
        if (ordinaryBase !== undefined) {
          const marker = parseOpMarker(ordinaryBase);
          if (!batch || marker?.snapSeq !== publication.baseSeq) {
            return { kind: "unproven-basis" };
          }
          if (ordinaryBase !== this.deviceRevision(user, doc, page)) {
            if (!this.nativeTextConvergence) return { kind: "unproven-basis" };
            // A stale whole-page batch could replace native layers or images
            // even when it safely merges the text. The only stale snapshot we
            // can apply is a proved text-only branch of a retained checkpoint.
            staleText = this.provePinnedRootText(user, doc, page, ordinaryBase, currentSeq, batch);
            if (!staleText) return { kind: "unproven-basis" };
          } else if (publication.baseSeq === 0 && this.hasLegacyPage(user, doc, page)) {
            return { kind: "unproven-basis" };
          }
        } else if (publication.baseSeq !== currentSeq) {
          staleText = this.nativeTextConvergence && batch
            ? this.proveStaleRootText(user, doc, page, publication.baseSeq, currentSeq, batch) : null;
          if (!staleText) return { kind: "stale", currentSeq };
        }
      }

      const blocked = checkStorage();
      if (blocked !== null) return { kind: "blocked", response: blocked };

      return this.withCheckpointMetadataQuota(user, doc, page, (): SnapshotPublicationResult<T> => {
        // The exact snapshot proves root-text ancestry. Its op tail can
        // contain ink the sender has not seen, so it proves no ink ancestor.
        const guardedTextBasis = this.nativeTextConvergence && !staleText && guardedCheckpoint && ordinaryBase === undefined ? {
          ancestor: RmDocument.parse(decodeSnapshot(guardedCheckpoint.readBytes()).rm),
          publisher: this.readCheckpointTextLineage(user, doc, page, guardedCheckpoint.seq),
        } : undefined;
        if (batch && !staleText) {
          if (ordinaryBase !== undefined) {
            // A full checkpoint follows in this transaction. Compaction here
            // could prune the exact ancestor before we merge the snapshot.
            this.insertOps(user, doc, page, batch.deltas, batch.author);
          } else this.appendOps(user, doc, page, batch.deltas, batch.author);
        }
        // Guarded publications may pin past both existing and newly appended
        // deltas. Do not acknowledge a checkpoint we could not safely merge.
        const saved = staleText ? this.putStaleRootText(user, doc, page, staleText) : this.putSnapshotMerged(
          user, doc, page, batch?.snapshot ?? bytes, ordinaryBase ?? (publication ? "" : baseRevision),
          { requireMerge: publication !== null, ...(guardedTextBasis && { guardedTextBasis }) },
        );
        if (!saved) return { kind: "stale", currentSeq: guardedCheckpoint?.seq ?? 0 };
        const { seq, merged } = saved;
        if (publication) {
          this.db.run(
            `INSERT INTO page_snapshot_receipts
               (user_id, doc, page, publication_id, request_hash, base_seq, seq, merged)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [user, doc, page, publication.id, requestHash, publication.baseSeq, seq, merged ? 1 : 0],
          );
        }
        this.recordOpChange(user, doc, page, "web");
        return { kind: "accepted", seq, merged, duplicate: false };
      }, checkCheckpointStorage, ordinaryBase !== undefined);
    };
    return publication ? this.publishGuardedPage(user, doc, page, write) : this.publishPage(user, doc, page, write);
  }

  /**
   * Snapshot publication from a CLIENT (the web's PUT /snapshot): union-merge
   * the incoming container with the current reconstruction before storing,
   * so concurrent edits the publisher has not seen (tablet typing, another
   * client's ink) are folded in instead of clobbered. No base state = store
   * verbatim.
   */
  putSnapshotMerged(
    user: string,
    doc: string,
    page: string,
    container: Uint8Array,
    baseRevision = "",
    { requireMerge = false, guardedTextBasis }: { requireMerge?: boolean; guardedTextBasis?: GuardedTextBasis } = {},
  ): { seq: number; merged: boolean } {
    const hasBase =
      this.latestSnapshotRow(user, doc, page) !== null ||
      this.latestOpSeq(user, doc, page) > 0;
    if (!hasBase) {
      if (requireMerge) {
        const snapshot = decodeSnapshot(container);
        RmDocument.parse(snapshot.rm);
        if (!Array.isArray(snapshot.overlay?.shapes)) throw new Error("Invalid snapshot overlay");
      }
      return { seq: this.putSnapshot(user, doc, page, container), merged: false };
    }
    let bytes: Uint8Array;
    let merged: boolean;
    let unmatchedErases: OpRef[] | undefined;
    let savedLineage: RootTextLineage | undefined;
    const strictLegacy = this.nativeTextConvergence && !requireMerge;
    const staleLegacy = strictLegacy && baseRevision !== this.deviceRevision(user, doc, page);
    try {
      // A matching marker does not prove the sender understood every accepted
      // operation. Verify the tail before folding it into the checkpoint.
      const acceptedOverlay = requireMerge || strictLegacy ? this.overlayAtHead(user, doc, page, true) : undefined;
      // Validate the committed storage basis before attempting the optional
      // format merge: an opaque incoming container must not hide storage loss.
      const current = this.reconstructDevicePage(user, doc, page, true);
      const { bytes: prev, revision } = current;
      if (staleLegacy && baseRevision) {
        const baseSeq = parseOpMarker(baseRevision)?.snapSeq;
        const currentSeq = parseOpMarker(revision)?.snapSeq ?? 0;
        const stale = baseSeq && baseSeq < currentSeq
          ? this.provePinnedRootText(user, doc, page, baseRevision, currentSeq, { snapshot: container, deltas: [] })
          : null;
        if (stale && !sameNonTextWire(stale.ancestor, RmDocument.parse(prev))) {
          // A proved text-only legacy write carries no scene changes.
          // Apply its text atop the current native page.
          const saved = this.putStaleRootText(user, doc, page, stale, acceptedOverlay);
          if (!saved) throw new RootTextIdentityConflict("Current checkpoint cannot adopt the stale text edit");
          return saved;
        }
      }
      unmatchedErases = current.unmatchedErases;
      const snap = decodeSnapshot(container);
      if (requireMerge && (!prev || Buffer.compare(snap.rm, prev) === 0)) {
        RmDocument.parse(snap.rm);
      }
      // A legacy publisher may omit the base. Without proof, use the
      // original union behavior and rely on explicit tombstones.
      const inkBase = baseRevision.startsWith("ops:") && baseRevision !== revision
        ? this.reconstructAtMarker(user, doc, page, baseRevision) : null;
      const causalBase = baseRevision === revision ? prev : inkBase ?? (
        this.nativeTextConvergence && baseRevision && !baseRevision.startsWith("ops:")
          ? this.reconstructAtMarker(user, doc, page, baseRevision) : null);
      const textLineage = this.nativeTextConvergence
        ? this.mergeTextLineage(user, doc, page, { bytes: prev, revision }, baseRevision, causalBase)
        : undefined;
      if (textLineage && guardedTextBasis) Object.assign(textLineage, guardedTextBasis);
      // Exact ancestor bytes prove the publisher changed only the overlay.
      // Carry forward the accepted native scene and its text identity intact.
      const overlayOnly = staleLegacy && causalBase !== null && Buffer.compare(snap.rm, causalBase) === 0;
      const mergedRm = overlayOnly ? prev
        : mergeForSnapshot(snap.rm, prev, inkBase ? { browserBaseRm: inkBase } : "never", textLineage);
      if (staleLegacy && Buffer.compare(mergedRm, prev) !== 0) {
        const head = RmDocument.parse(prev);
        // The union reconciles ink and root text. A stale snapshot can
        // replace other scene blocks only if the accepted scene is unchanged
        // from its ancestor, including ink whose parent it could now replace.
        const ancestor = textLineage?.ancestor;
        if (!sameNonTextWire(head, RmDocument.parse(mergedRm), { ignoreInk: true }) &&
            !(ancestor && sameNonTextWire(head, ancestor))) {
          throw new ConcurrentNativeSceneConflict("Cannot safely replace concurrent native scene changes");
        }
      }
      savedLineage = overlayOnly ? textLineage?.relay : textLineage?.result;
      // The OVERLAY needs the same protection as the ink above. Taking the
      // publisher's overlay VERBATIM let a client that published a stale/empty
      // overlay (a transient document-replaced, an open before objects loaded)
      // WIPE every semantic shape it lacked — while mergeForSnapshot preserved
      // the ink — leaving orphaned raw ink with no text mapping and no reattach
      // option (WEFT-MEASURE-B / weft-cal15 copy 2: overlay went 2 shapes -> 0
      // on a snapshot pinned PAST the upsert-object ops, so reconstruction
      // trusted it and never replayed them = permanent loss). Union-merge the
      // publisher's overlay INTO the current reconstructed overlay: a shape the
      // publisher merely lacks (no tombstone) survives; a real deletion (a
      // newer tombstone) still wins — the same rule the client uses on adoption.
      const mergedOverlay = mergeOverlayDocuments(
        acceptedOverlay ?? this.overlayAtHead(user, doc, page),
        snap.overlay,
      );
      bytes = encodeSnapshot(mergedRm, mergedOverlay);
      // The publisher must pull any extra content, proven removal, or
      // overlay change contributed by the relay.
      const byId = (shapes: typeof snap.overlay.shapes) =>
        new Map(shapes.map((shape) => [shape.shapeId, shape]));
      merged =
        (Buffer.compare(snap.rm, mergedRm) !== 0 &&
          (overlayOnly || contentBeyond(snap.rm, mergedRm) || (inkBase !== null && contentBeyond(mergedRm, snap.rm)))) ||
        !isDeepStrictEqual(byId(snap.overlay.shapes), byId(mergedOverlay.shapes)) ||
        !isDeepStrictEqual(snap.overlay.tombstones ?? {}, mergedOverlay.tombstones ?? {});
    } catch (error) {
      if (requireMerge || snapshotRefusalReason(error) || error instanceof SceneEraseAuthorConflict
          || error instanceof InkIdentityConflict || error instanceof CheckpointUnavailableError) throw error;
      if (strictLegacy && error instanceof UnsupportedEraseFold) {
        throw new LegacySnapshotFoldConflict("Cannot fold the accepted tail into a legacy snapshot", { cause: error });
      }
      if (this.nativeTextConvergence &&
          this.checkpointTextLineage(user, doc, page, this.deviceRevision(user, doc, page))) {
        throw new RootTextIdentityConflict("Cannot replace a tracked root text checkpoint with an opaque snapshot");
      }
      if (staleLegacy) {
        throw new ConcurrentNativeSceneConflict("Cannot verify an opaque stale snapshot preserves the current native scene", { cause: error });
      }
      // the snapshot channel is contractually OPAQUE: anything we cannot
      // parse (tests, future formats) stores verbatim, exactly as before —
      // the merge is best-effort protection for real .rm containers
      bytes = container;
      merged = false;
    }
    return { seq: this.putSnapshot(user, doc, page, bytes, false, undefined, {
      unmatchedErases, textLineage: savedLineage,
    }), merged };
  }

  /** Receipt lifetime is bounded by normal checkpoint retention. If a receipt
   * disappears the expected predecessor no longer matches, so never reapply. */
  putSnapshotOnce<T>(user: string, doc: string, page: string, container: Uint8Array,
    id: string, base: number, assetHash: string, liveAuthority: boolean, admit: () => T | null,
  ): { seq: number; merged: boolean; duplicate: boolean } | { rejected: T } | { refused: "uncommitted" | "unknown" | "asset" | "authority" } {
    const digest = sha256hex(container);
    return this.publishPage(user, doc, page, () => {
      if (!this.hasVisiblePage(user, doc, page)) return { refused: "unknown" };
      const receipt = this.db.query<{ seq: number; publication: string }, [string, string, string, string]>(`
        SELECT seq, publication FROM page_snapshots
        WHERE user_id=? AND doc=? AND page=? AND json_extract(publication, '$[0]')=?
      `).get(user, doc, page, id);
      const current = this.latestSnapshotRow(user, doc, page);
      if (receipt) {
        const [, oldBase, oldDigest, merged, oldAssetHash] = JSON.parse(receipt.publication);
        if (oldBase !== base || oldDigest !== digest || oldAssetHash !== assetHash || !current) return { refused: "unknown" };
        this.readRequiredCheckpoint(current);
        return { seq: receipt.seq, merged, duplicate: true };
      }
      if (!liveAuthority) return { refused: "authority" };
      const floor = this.db.query<{ publication_floor: number }, [string, string, string]>(
        "SELECT publication_floor FROM page_floors WHERE user_id=? AND doc=? AND page=?",
      ).get(user, doc, page)?.publication_floor ?? 0;
      // An accepted write must allocate a sequence greater than its base.
      // Without an intervening pruned receipt, absence proves non-acceptance.
      if (floor > base || (current?.seq ?? 0) < base) return { refused: "unknown" };
      if ((current?.seq ?? 0) !== base) return { refused: "uncommitted" };
      // A first tablet save may have arrived since a snapshot read returned
      // 204. Its legacy blob has no snapshot sequence until the next read.
      if (!current && this.latestOpSeq(user, doc, page) === 0 && this.hasLegacyPage(user, doc, page)) {
        return { refused: "uncommitted" };
      }
      const rejected = admit();
      if (rejected !== null) return { rejected };
      // This path is for real browser checkpoints, not the legacy opaque PUT.
      const snapshot = RmDocument.parse(decodeSnapshot(container).rm);
      const placement = [...snapshot.tree().walk()].find(([, item]) => item.kind === "image" &&
        (item.filename === `${id}.png` || item.filename === `${id}.jpg`));
      const item = placement?.[1];
      if (item?.kind !== "image" || !item.filename) return { refused: "asset" };
      const asset = this.getAsset(user, doc, page, item.filename);
      if (!asset || sha256hex(asset) !== assetHash) return { refused: "asset" };
      let result: { seq: number; merged: boolean };
      try {
        result = this.putSnapshotMerged(user, doc, page, container,
          this.nativeTextConvergence ? this.deviceRevision(user, doc, page) : "", { requireMerge: true });
      } catch (error) {
        // Rebuilding the photo cannot make an unsupported relay tail safe to fold.
        if (error instanceof UnsupportedEraseFold) return { refused: "unknown" };
        throw error;
      }
      this.recordOpChange(user, doc, page, "web");
      this.db.run("UPDATE page_snapshots SET publication=? WHERE seq=?", [JSON.stringify([id, base, digest, result.merged, assetHash]), result.seq]);
      return { ...result, duplicate: false };
    });
  }

  /**
   * Blob->snapshot migration (the "5d" step), done LAZILY: a page written under
   * the legacy blob-CAS regime has content in `pages`/`overlays` but no
   * snapshot, so an op-mode client bootstrapping from getSnapshot would see it
   * EMPTY — and its first stroke would flip the page op-mode with the blob
   * content missing from the log, after which the daemon's GET /rm reconstruct
   * would overwrite the tablet's .rm and LOSE the pre-existing ink. Seeding the
   * legacy blob (+ overlay sidecar) as the base snapshot before any op-mode
   * read/append makes the transition lossless. Called from the op-mode routes
   * (GET /snapshot, POST /ops, history/at/revert); a no-op once any snapshot
   * exists or when there is nothing to migrate.
   *
   * Seeding happens ONLY while the page has zero ops. Once ops exist without a
   * snapshot (a page that went op-mode through a pre-migration empty
   * bootstrap), the blob is deliberately NOT unioned in: ops minted against an
   * empty base reuse the same (authorUuid, clock) ids the blob's items already
   * occupy, so an ink "union" would silently drop the colliding strokes —
   * a fake recovery that loses data. The op content stands; the blob remains
   * readable in `pages` for manual recovery. (In the REAL client flow this
   * case cannot arise: bootstrap runs before any append, so the first op is
   * always minted against the seeded blob base with non-colliding clocks.)
   */
  seedSnapshotFromBlob(user: string, doc: string, page: string): boolean {
    if (this.latestSnapshotRow(user, doc, page)) return false; // never replace a known checkpoint with a legacy blob
    if (this.latestOpSeq(user, doc, page) > 0) return false; // op content stands
    const blob = this.getPage(user, doc, page);
    if (!blob) return false; // nothing to migrate (fresh/op-born page)
    if (!this.stagedPageFiles) {
      return this.publishPage(user, doc, page, () => this.seedSnapshotFromBlob(user, doc, page));
    }
    this.seedBase(user, doc, page, blob.bytes);
    return true;
  }

  /** An unseeded legacy page can be read while new snapshot files are paused. */
  readUnseededLegacyCheckpoint(user: string, doc: string, page: string): Uint8Array | null {
    if (this.latestSnapshotRow(user, doc, page) || this.latestOpSeq(user, doc, page) || this.truncationFloor(user, doc, page)) {
      return null;
    }
    const blob = this.getPage(user, doc, page);
    return blob ? legacyCheckpoint(blob.bytes, this.getOverlay(user, doc, page)) : null;
  }

  /** The one seed primitive both migration paths share: pin `bytes` (+ the
   *  legacy overlay sidecar) as the base snapshot at op_seq 0. Guards live
   *  in the two callers — putPage refreshes a still-zero-op seed after a
   *  blob write; seedSnapshotFromBlob migrates lazily before op-mode reads. */
  private seedBase(user: string, doc: string, page: string, bytes: Uint8Array): void {
    const overlayJson = this.getOverlay(user, doc, page);
    this.putSnapshot(user, doc, page, legacyCheckpoint(bytes, overlayJson), false, 0);
  }

  hasVisiblePage(user: string, doc: string, page: string): boolean {
    if (this.isAccountFenced(user)) return false;
    const list = JSON.parse(this.visibleDocuments(user)) as { documents?: { id: string; deleted?: boolean; parent?: string; pages?: { id: string; deleted?: boolean }[] }[] };
    return list.documents?.some(d => d.id === doc && !d.deleted && d.parent !== "trash" && d.pages?.some(p => p.id === page && !p.deleted)) ?? false;
  }

  readPageText(user: string, doc: string, page: string) {
    return this.db.transaction(() => {
      if (!this.hasVisiblePage(user, doc, page)) throw new PageTextError(404, "Page not found");
      const current = this.isOpModePage(user, doc, page)
        ? this.reconstructDevicePage(user, doc, page) : this.getPage(user, doc, page);
      if (!current) throw new PageTextError(404, "Page not found");
      return { revision: current.revision + "." + sha256hex(current.bytes), text: pageText(parseTextPage(current.bytes)) };
    })();
  }

  writePageText(user: string, doc: string, page: string, revision: string, draft: string,
    admit: (bytes: number) => void, checkQuota: (before: number, after: number) => void) {
    return this.publishPage(user, doc, page, () => {
      if (!this.hasVisiblePage(user, doc, page)) throw new PageTextError(404, "Page not found");
      const id = "text:" + sha256hex(Buffer.from(JSON.stringify([revision, draft])));
      const receipt = this.db.query(`SELECT 1 FROM page_snapshot_receipts
        WHERE user_id=? AND doc=? AND page=? AND publication_id=?`).get(user, doc, page, id);
      if (receipt) return { state: this.readPageText(user, doc, page), changed: false };

      const opMode = this.isOpModePage(user, doc, page);
      if (!opMode || revision.startsWith(this.deviceRevision(user, doc, page) + ".")) {
        const observed = this.readPageText(user, doc, page);
        if (revision === observed.revision && observed.text === draft) return { state: observed, changed: false };
      }
      const before = this.usageBytes(user, "created");
      this.seedSnapshotFromBlob(user, doc, page);
      const head = this.latestOpSeq(user, doc, page);
      const current = this.stateWithErasesAt(user, doc, page, head, true);
      const marker = this.deviceRevision(user, doc, page);
      const [baseMarker, digest] = revision.split(".") as [string, string];
      const baseSeq = parseOpMarker(baseMarker)?.snapSeq ?? 0;
      if (baseMarker !== marker && this.db.query(`SELECT 1 FROM page_snapshots
        WHERE user_id=? AND doc=? AND page=? AND revert=1 AND seq>? LIMIT 1`).get(user, doc, page, baseSeq)) {
        throw new PageTextError(409, "Page was restored. Read the page again.");
      }
      const base = this.nativeCausalBase(user, doc, page, { bytes: current.rm, revision: marker }, baseMarker, false);
      if (!base || sha256hex(base) !== digest) throw new PageTextError(409, "Base revision unavailable. Read the page again.");
      const next = parseTextPage(current.rm);
      const changed = editPageText(base === current.rm ? next : parseTextPage(base), next, draft,
        this.checkpointTextLineage(user, doc, page, baseMarker), current.metadata.textLineage);
      let seq = this.latestSnapshotSeq(user, doc, page);
      let rm = current.rm;
      if (changed) {
        rm = next.serialize();
        // Check the native wire result and size before acknowledging the edit.
        parseTextPage(rm);
        const snapshot = encodeSnapshot(rm, current.overlay);
        admit(snapshot.length + saveReceiptBytes(user, doc, page));
        seq = this.putSnapshot(user, doc, page, snapshot, false, head, current.metadata);
        this.recordOpChange(user, doc, page, "api-text");
      } else {
        admit(saveReceiptBytes(user, doc, page));
      }
      this.db.run(`INSERT INTO page_snapshot_receipts
        (user_id,doc,page,publication_id,request_hash,base_seq,seq,merged) VALUES (?,?,?,?,?,?,?,?)`,
        [user, doc, page, id, id, baseSeq, seq, Number(baseMarker !== marker)]);
      checkQuota(before, this.usageBytes(user, "created"));
      return { state: { revision: opMarker(head, seq) + "." + sha256hex(rm), text: pageText(next) }, changed };
    });
  }

  putAsset(
    user: string,
    doc: string,
    page: string,
    file: string,
    bytes: Uint8Array,
  ): void {
    const digest = sha256hex(bytes);
    this.db.transaction(() => {
      const { digests } = this.exactAssetCatalogue(user, doc, page);
      if (digests[file] !== digest) this.requireDatabaseHeadroom(bytes.length);
      this.db.run(
        `INSERT INTO assets (user_id, doc, page, file, bytes, etag, guarded_write) VALUES (?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(user_id, doc, page, file) DO UPDATE SET bytes=excluded.bytes, etag=excluded.etag`,
        [user, doc, page, file, bytes, digest],
      );
      if (digests[file] !== digest) this.advanceAssetLineage(user, doc, page, digests, file, digest);
    }).immediate();
  }

  /** A raw upload can replace legacy assets. An accepted guarded upload
   *  enrolls that filename so later writes must prove the predecessor. */
  putAssetConditionally<T>(
    user: string, doc: string, page: string, file: string, bytes: Uint8Array,
    expected: string | null | undefined, admit: (growth: number) => T | null,
    lineage?: AssetLineageRequest,
  ): { kind: "accepted"; changed: boolean; digest: string; assetHead?: AssetGeneration | null }
      | { kind: "stale" } | { kind: "blocked"; response: T } {
    const digest = sha256hex(bytes);
    const key: [string, string, string, string] = [user, doc, page, file];
    const guarded = expected !== undefined;
    const write = this.db.transaction(() => {
      const existing = this.db.query<{ bytes: Uint8Array; guarded_write: number }, typeof key>(
        "SELECT bytes, guarded_write FROM assets WHERE user_id=? AND doc=? AND page=? AND file=?",
      ).get(...key);
      const current = existing ? sha256hex(existing.bytes) : null;
      const decision = lineage && this.assetLineageDecision(user, doc, page, lineage);
      const proof = decision?.proof;
      if (lineage && (!proof || (lineage.fingerprint && !proof.legacyMatches))) {
        return { kind: "stale" } as const;
      }
      // An exact retry or same-byte enrollment neither replaces nor charges the asset.
      if (current === digest) {
        if (guarded && !existing?.guarded_write) this.db.run(
          "UPDATE assets SET guarded_write=1 WHERE user_id=? AND doc=? AND page=? AND file=?", key,
        );
        if (lineage && decision && proof?.current) {
          this.offerAssetHead(user, doc, page, decision.device, proof.current, lineage.predecessor,
            proof.legacyMatches ? lineage.fingerprint : null);
        }
        return { kind: "accepted", changed: false, digest,
          ...(proof && { assetHead: proof.current && this.assetGeneration(proof.current) }) } as const;
      }
      if (guarded ? current !== expected : existing?.guarded_write) return { kind: "stale" } as const;
      const response = admit(Math.max(0, bytes.length - (existing?.bytes.length ?? 0)));
      if (response !== null) return { kind: "blocked", response } as const;
      this.requireDatabaseHeadroom(bytes.length);
      const digests = decision?.catalogue.digests ?? this.exactAssetCatalogue(user, doc, page).digests;
      this.db.run(
        "INSERT OR REPLACE INTO assets (user_id, doc, page, file, bytes, etag, guarded_write) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [...key, bytes, digest, guarded ? 1 : 0],
      );
      const head = this.advanceAssetLineage(user, doc, page, digests, file, digest);
      if (lineage && decision) {
        this.offerAssetHead(user, doc, page, decision.device, head, lineage.predecessor,
          decision.proof.legacyMatches ? lineage.fingerprint : null);
      }
      return { kind: "accepted", changed: true, digest,
        ...(lineage && { assetHead: this.assetGeneration(head) }) } as const;
    });
    return withFullDurability(this.db, () => write.immediate(), "at-least-FULL");
  }

  /** Older asset rows may have no stored digest. Recovery still compares their bytes. */
  private assetDigest(user: string, doc: string, page: string, { file, etag }: { file: string; etag: string | null }) {
    if (etag) return etag;
    const bytes = this.getAsset(user, doc, page, file);
    if (!bytes) throw new Error("Asset disappeared from the catalogue");
    return sha256hex(bytes);
  }

  private assetLineageHistory(user: string, doc: string, page: string): AssetGenerationRecord[] {
    const row = this.db.query<{ history: string }, [string, string, string]>(
      "SELECT history FROM page_asset_lineage WHERE user_id=? AND doc=? AND page=?",
    ).get(user, doc, page);
    return row ? JSON.parse(row.history) : [];
  }

  private advanceAssetLineage(
    user: string, doc: string, page: string, before: Record<string, string>, file: string, digest: string,
  ): AssetGenerationRecord {
    const previous = assetFingerprint(before);
    let history = this.assetLineageHistory(user, doc, page);
    // A pre-feature row starts with the exact inventory before its first edit.
    // Untracked mutations start a new history and invalidate earlier proofs.
    if (history[0]?.fingerprint !== previous || !history[0].root) {
      const root = crypto.randomUUID();
      history = [{ generation: 0, token: root, fingerprint: previous, root }];
    }
    const next = {
      generation: history[0]!.generation + 1,
      token: crypto.randomUUID(),
      fingerprint: assetFingerprint({ ...before, [file]: digest }),
      root: history[0]!.root,
    };
    this.db.run(
      `INSERT INTO page_asset_lineage (user_id, doc, page, head, history) VALUES (?,?,?,?,?)
       ON CONFLICT(user_id, doc, page) DO UPDATE SET head=excluded.head, history=excluded.history`,
      [user, doc, page, next.token, JSON.stringify([next, ...history.slice(0, ASSET_LINEAGE_KEEP)])],
    );
    return next;
  }

  private assetGeneration(record: AssetGenerationRecord): AssetGeneration {
    return { generation: record.generation, token: record.token };
  }

  private offerAssetHead(
    user: string, doc: string, page: string, device: string, head: AssetGenerationRecord,
    confirmed: string | null, legacyFingerprint: string | null,
  ) {
    this.db.run(`INSERT INTO page_asset_observations
      (user_id,doc,page,device,root,confirmed_token,offered_token,legacy_fingerprint) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(user_id,doc,page,device) DO UPDATE SET
        confirmed_token=CASE WHEN root=excluded.root THEN COALESCE(excluded.confirmed_token,confirmed_token)
          ELSE excluded.confirmed_token END,
        legacy_fingerprint=CASE WHEN root=excluded.root THEN COALESCE(excluded.legacy_fingerprint,legacy_fingerprint)
          ELSE excluded.legacy_fingerprint END,
        root=excluded.root, offered_token=excluded.offered_token
      WHERE root<>excluded.root OR offered_token<>excluded.offered_token OR
        (excluded.confirmed_token IS NOT NULL AND confirmed_token IS NOT excluded.confirmed_token) OR
        (excluded.legacy_fingerprint IS NOT NULL AND legacy_fingerprint IS NOT excluded.legacy_fingerprint)`,
      [user, doc, page, device, head.root, confirmed, head.token, legacyFingerprint]);
  }

  private assetLineageDecision(user: string, doc: string, page: string, basis: AssetLineageRequest) {
    const device = this.observationDevice(user, basis.deviceToken);
    if (!device) return null;
    const catalogue = this.exactAssetCatalogue(user, doc, page);
    const fingerprint = assetFingerprint(catalogue.digests);
    const history = this.assetLineageHistory(user, doc, page);
    const head = history[0];
    const current = head?.root && head.fingerprint === fingerprint ? head : null;
    if (basis.predecessor) {
      if (!current) return null;
      const inHistory = history.some(item => item.token === basis.predecessor);
      const observed = inHistory || this.db.query(
        `SELECT 1 FROM page_asset_observations WHERE user_id=?1 AND doc=?2 AND page=?3 AND device=?4
          AND root=?5 AND (confirmed_token=?6 OR offered_token=?6)`,
      ).get(user, doc, page, device, current.root, basis.predecessor) !== null;
      if (!observed) return null;
    }
    const legacyMatches = basis.fingerprint !== null && (basis.fingerprint === fingerprint ||
      (current !== null && (history.some(item => item.fingerprint === basis.fingerprint) || this.db.query(
        `SELECT 1 FROM page_asset_observations
          WHERE user_id=? AND doc=? AND page=? AND device=? AND root=? AND legacy_fingerprint=?`,
      ).get(user, doc, page, device, current.root, basis.fingerprint) !== null)));
    return { device, catalogue, proof: { current, legacyMatches } };
  }

  private readAssetLineage(user: string, doc: string, page: string, basis: AssetLineageRequest) {
    const decision = this.assetLineageDecision(user, doc, page, basis);
    if (!decision) return null;
    const { current, legacyMatches } = decision.proof;
    if (current) {
      this.offerAssetHead(user, doc, page, decision.device, current, basis.predecessor,
        legacyMatches ? basis.fingerprint : null);
    }
    return {
      catalogue: decision.catalogue,
      assetLineage: {
        predecessor: basis.predecessor, fingerprint: basis.fingerprint,
        current: current && this.assetGeneration(current), legacyMatches,
      },
    };
  }

  private assetLineageHead(user: string, doc: string, page: string): string | null {
    if (!this.hasAssetLineage) return null;
    return this.db.query<{ head: string }, [string, string, string]>(
      "SELECT head FROM page_asset_lineage WHERE user_id=? AND doc=? AND page=?",
    ).get(user, doc, page)?.head ?? null;
  }

  private recoveryAssetMarker(
    rows: { file: string; etag: string | null }[], legacyOverlay: string | null = null, assetHead: string | null = null,
  ): string {
    if (!rows.length && legacyOverlay === null && assetHead === null) return "";
    const identity = [rows.map(({ file, etag }) => [file, etag]), legacyOverlay];
    // Legacy rows without digests cannot identify an asset across relay
    // restarts. Recheck those pages once without hashing the whole library.
    if (rows.some(({ etag }) => !etag)) identity.push(this.revisionInventoryScope);
    if (assetHead) identity.push(assetHead);
    return sha256hex(Buffer.from(JSON.stringify(identity)));
  }

  /** A separate marker per page lets an asset-only overwrite wake the tablet
   * even if the native revision and the retained change feed did not change.
   * Legacy blob overlays can change independently of the native revision too. */
  recoveryAssetRevisions(user: string): Record<string, string> {
    const rows = this.db.query<
      { doc: string; page: string; file: string; etag: string | null }, [string]
    >("SELECT doc, page, file, etag FROM assets WHERE user_id=? ORDER BY doc, page, file").all(user);
    const groups = new Map<string, typeof rows>();
    for (const row of rows) {
      const key = `${row.doc}/${row.page}`;
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }
    const legacy = this.db.query<{ doc: string; page: string; json: string }, [string]>(`
      SELECT o.doc, o.page, o.json FROM overlays o
      WHERE o.user_id=?1
        AND NOT EXISTS (SELECT 1 FROM page_ops p WHERE p.user_id=?1 AND p.doc=o.doc AND p.page=o.page)
        AND NOT EXISTS (SELECT 1 FROM page_snapshots s WHERE s.user_id=?1 AND s.doc=o.doc AND s.page=o.page)
    `).all(user);
    const legacyByPage = new Map(legacy.map(({ doc, page, json }) => [`${doc}/${page}`, json]));
    const lineage = this.hasAssetLineage
      ? this.db.query<{ doc: string; page: string; head: string }, [string]>(
        "SELECT doc, page, head FROM page_asset_lineage WHERE user_id=?",
      ).all(user)
      : [];
    const headByPage = new Map(lineage.map(({ doc, page, head }) => [`${doc}/${page}`, head]));
    const keys = new Set([...groups.keys(), ...legacyByPage.keys(), ...headByPage.keys()]);
    return Object.fromEntries([...keys].map((key) => [
      key, this.recoveryAssetMarker(groups.get(key) ?? [], legacyByPage.get(key) ?? null, headByPage.get(key) ?? null),
    ]));
  }

  revisionInventoryEtag(user: string) {
    return `"${this.revisionInventoryScope}-${this.latestChangeSeq(user)}"`;
  }

  readRecoveryRevisions(user: string, ifNoneMatch: string | null) {
    return this.db.transaction(() => {
      const epoch = this.db.query<{ epoch: number }, [string]>(
        "SELECT epoch FROM recovery_epochs WHERE user_id=?",
      ).get(user)?.epoch ?? 0;
      const etag = `"recovery-v1-${this.revisionInventoryScope}-${this.latestChangeSeq(user)}-${epoch}"`;
      return ifNoneMatch === etag
        ? { etag, body: null }
        : { etag, body: { pages: this.pageRevisions(user), assets: this.recoveryAssetRevisions(user) } };
    })();
  }

  /** A separate read-only connection holds a stable WAL read snapshot
   * without pinning a transaction on the relay's normal writer. */
  openAccountExportSnapshot() {
    const path = this.db.filename;
    const reader = new CloudStore(path, { readOnly: true });
    const walSize = () => statSync(path + "-wal", { throwIfNoEntry: false })?.size ?? 0;
    try {
      reader.db.run("BEGIN");
      // BEGIN is deferred; this read pins the view before the first TAR byte.
      reader.db.query("SELECT 1 FROM config LIMIT 1").get();
      const initialSize = walSize();
      return {
        reader,
        canContinue: () => walSize() - initialSize < 128 * 1024 * 1024,
        close: () => reader.db.close(),
      };
    } catch (error) {
      reader.db.close();
      throw error;
    }
  }

  accountExportTemplates(user: string): Array<{ name: string; mime: string }> {
    return this.db.query<{ name: string; mime: string }, [string]>(
      "SELECT name, mime FROM templates WHERE user_id=? ORDER BY name",
    ).all(user);
  }

  /** Read all members of the recovery revision in the same SQLite snapshot.
   * Missing checkpoint files fail closed instead of replaying against empty ink. */
  readRecoveryPage(
    user: string, doc: string, page: string,
    knownNative: string | null, ifNoneMatch: string | null,
    { assetPresenceOnly = false, omitNativeBytes = false, verifyNativeAssets = false, checkOverlayInk = false }: {
      assetPresenceOnly?: boolean; omitNativeBytes?: boolean; verifyNativeAssets?: boolean; checkOverlayInk?: boolean;
    } = {},
  ) {
    return this.db.transaction(() => {
      const snapshot = this.latestSnapshotRow(user, doc, page);
      const snapshotSeq = snapshot?.seq ?? 0;
      const opSeq = this.latestOpSeq(user, doc, page);
      const blob = snapshotSeq || opSeq ? null : this.getPage(user, doc, page);
      if (!snapshotSeq && !opSeq && !blob) return null;
      const revision = blob?.revision ?? opMarker(opSeq, snapshotSeq);
      const legacyOverlay = blob ? this.getOverlay(user, doc, page) : null;
      const rows = this.assetCatalogueRows(user, doc, page);
      const assetRevision = this.recoveryAssetMarker(rows, legacyOverlay, this.assetLineageHead(user, doc, page));
      if (this.truncationFloor(user, doc, page) > (snapshot?.op_seq ?? 0)) {
        throw new Error("Recovery checkpoint is below the retained operation floor");
      }
      const checkpoint = snapshot ? decodeSnapshot(this.readRequiredCheckpoint(snapshot)) : null;
      const ops = this.opsInRange(user, doc, page, snapshot?.op_seq ?? 0, opSeq);
      const native = blob?.bytes ?? reconstructRm(
        checkpoint?.rm ?? null, ops, DEVICE_BRIDGE_AUTHOR, storedUnmatchedErases(snapshot?.unmatched_ink_erases),
      );
      const overlay: OverlayDocument = checkpoint?.overlay ?? (legacyOverlay ? JSON.parse(legacyOverlay) : { shapes: [] });
      foldOverlayOps(overlay, ops);
      const nativeSha256 = sha256hex(native);
      const hasLegacyAsset = rows.some(({ etag }) => !etag);
      const etagFor = (digests: string[] = []) =>
        `"${sha256hex(Buffer.from(JSON.stringify([revision, nativeSha256, assetRevision, overlay, digests,
          ...(checkOverlayInk ? ["native-overlay-ink-v1"] : [])])))}"`;
      let etag = etagFor();
      if (!hasLegacyAsset && knownNative === nativeSha256 && ifNoneMatch === etag) return { etag, body: null };
      const document = RmDocument.parse(native);
      if (verifyNativeAssets && document.blocks.some(block => block.type === "raw" &&
          (block.blockType === BlockType.SceneImageItem || block.blockType === BlockType.SceneImageInfo ||
            block.blockType === BlockType.SceneGroupItem))) return null;
      const { required, missingAssets } = referencedImageFiles(document);
      if (verifyNativeAssets && [...required].some(file => !validAssetFilename(file))) return null;
      const assets = [];
      const legacyDigests = [];
      for (const row of rows) {
        // Export preflight only needs to know whether the referenced row exists.
        if (!required.delete(row.file) || assetPresenceOnly) continue;
        const exactBytes = verifyNativeAssets ? this.getAsset(user, doc, page, row.file) : null;
        if (verifyNativeAssets && !exactBytes) {
          missingAssets.add(row.file);
          continue;
        }
        const digest = exactBytes ? sha256hex(exactBytes) : this.assetDigest(user, doc, page, row);
        if (verifyNativeAssets && row.etag && row.etag !== digest) {
          missingAssets.add(row.file);
          continue;
        }
        if (!row.etag) legacyDigests.push(digest);
        assets.push({ name: row.file, sha256: digest });
      }
      if (legacyDigests.length) etag = etagFor(legacyDigests);
      if (knownNative === nativeSha256 && ifNoneMatch === etag) return { etag, body: null };
      for (const file of required) missingAssets.add(file);
      return {
        etag,
        body: {
          revision, snapshotSeq, opSeq, nativeSha256, assetRevision,
          nativeBase64: assetPresenceOnly || omitNativeBytes || nativeSha256 === knownNative ? null : Buffer.from(native).toString("base64"),
          overlay, assets, missingAssets: [...missingAssets],
          ...(checkOverlayInk && { nativeOverlayRefsVerified: hasLiveOverlayInkRefs(document, overlay) }),
        },
      };
    })();
  }

  listAssets(user: string, doc: string, page: string): string[] {
    return this.db
      .query<{ file: string }, [string, string, string]>(
        "SELECT file FROM assets WHERE user_id = ? AND doc = ? AND page = ? ORDER BY file",
      )
      .all(user, doc, page)
      .map((r) => r.file);
  }

  private assetCatalogueRows(user: string, doc: string, page: string) {
    return this.db.query<{ file: string; etag: string | null }, [string, string, string]>(
      "SELECT file, etag FROM assets WHERE user_id=? AND doc=? AND page=? ORDER BY file",
    ).all(user, doc, page);
  }

  assetCatalogue(user: string, doc: string, page: string) {
    const rows = this.assetCatalogueRows(user, doc, page);
    return {
      files: rows.map(({ file }) => file),
      digests: Object.fromEntries(rows.flatMap(({ file, etag }) => etag ? [[file, etag]] : [])),
    };
  }

  private exactAssetCatalogue(user: string, doc: string, page: string) {
    const rows = this.assetCatalogueRows(user, doc, page);
    return {
      files: rows.map(({ file }) => file),
      digests: Object.fromEntries(rows.map(row => [row.file, this.assetDigest(user, doc, page, row)])),
    };
  }

  /** Take the page proof and the live catalogue from the same database view. */
  readNativeAssetCatalogue(user: string, doc: string, page: string, revision: string, sha256: string, lineage?: AssetLineageRequest) {
    const read = this.db.transaction(() => {
      const opMode = this.isOpModePage(user, doc, page);
      if (opMode && this.deviceRevision(user, doc, page) !== revision) return null;
      const native = opMode ? this.reconstructDevicePage(user, doc, page) : this.getPage(user, doc, page);
      if (!native || native.revision !== revision || sha256hex(native.bytes) !== sha256) return null;
      const proof = lineage && this.readAssetLineage(user, doc, page, lineage);
      if (proof === null) return null;
      const catalogue = proof?.catalogue ?? this.exactAssetCatalogue(user, doc, page);
      return { ...catalogue, nativeBasis: { revision, sha256 }, ...(proof && { assetLineage: proof.assetLineage }) };
    });
    return lineage ? read.immediate() : read();
  }

  /** Bind the first-install image list to the binary GET /rm, even across a
   * restore that reuses a revision number. No overlay or recovery download. */
  readInitialAssetManifest(user: string, doc: string, page: string, revision: string, lineage?: AssetLineageRequest) {
    const read = this.db.transaction(() => {
      const opMode = this.isOpModePage(user, doc, page);
      if (opMode && this.deviceRevision(user, doc, page) !== revision) return null;
      const native = opMode ? this.reconstructDevicePage(user, doc, page) : this.getPage(user, doc, page);
      if (!native || native.revision !== revision) return null;
      const proof = lineage && this.readAssetLineage(user, doc, page, lineage);
      if (proof === null) return null;
      const head = { revision, nativeSha256: sha256hex(native.bytes), ...(proof && { assetLineage: proof.assetLineage }) };

      let references: ReturnType<typeof referencedImageFiles> | undefined;
      try {
        const document = RmDocument.parse(native.bytes);
        // Preserve ordinary legacy sync for images the current codec cannot
        // inspect. An opaque image or group is no proof of an empty list.
        const opaque = document.blocks.some(block => block.type === "raw" &&
          (block.blockType === BlockType.SceneImageItem || block.blockType === BlockType.SceneImageInfo ||
            block.blockType === BlockType.SceneGroupItem));
        if (!opaque) references = referencedImageFiles(document);
      } catch {
        // Unknown .rm formats, including pre-v6 blobs, stay importable.
      }
      if (!references || [...references.required].some(name => !validAssetFilename(name))) {
        return { ...head, status: "unsupported", ...(proof?.catalogue ?? this.assetCatalogue(user, doc, page)) };
      }

      const { required, missingAssets } = references;
      const assets: { name: string; sha256: string }[] = [];
      if (required.size) {
        const { files, digests } = proof?.catalogue ?? this.assetCatalogue(user, doc, page);
        const available = new Set(files);
        for (const name of required) {
          if (!available.has(name)) {
            missingAssets.add(name);
            continue;
          }
          const sha256 = digests[name];
          const legacyBytes = sha256 ? null : this.getAsset(user, doc, page, name);
          if (!sha256 && !legacyBytes) throw new Error("Initial page asset disappeared");
          assets.push({ name, sha256: sha256 ?? sha256hex(legacyBytes!) });
        }
      }
      return { ...head, status: "verified", assets, missingAssets: [...missingAssets] };
    });
    return lineage ? read.immediate() : read();
  }

  getAsset(
    user: string,
    doc: string,
    page: string,
    file: string,
  ): Uint8Array | null {
    const row = this.db
      .query<
        { bytes: Uint8Array },
        [string, string, string, string]
      >("SELECT bytes FROM assets WHERE user_id = ? AND doc = ? AND page = ? AND file = ?")
      .get(user, doc, page, file);
    return row ? new Uint8Array(row.bytes) : null;
  }

  // Page thumbnails: xochitl's own rendered preview (PNG), pushed by the
  // daemon so the hosted library can show the same image the tablet shows.
  // The etag (sha256 of the bytes) backs the client's stale-while-revalidate
  // cache: If-None-Match answers 304 instead of re-sending every PNG.
  putThumbnail(
    user: string,
    doc: string,
    page: string,
    bytes: Uint8Array,
  ): boolean {
    return this.db.run(
      `INSERT INTO thumbnails (user_id, doc, page, bytes, etag) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, doc, page) DO UPDATE SET bytes=excluded.bytes, etag=excluded.etag
       WHERE thumbnails.etag IS NOT excluded.etag`,
      [user, doc, page, bytes, sha256hex(bytes)],
    ).changes > 0;
  }

  getThumbnail(
    user: string,
    doc: string,
    page: string,
  ): { bytes: Uint8Array; etag: string } | null {
    const row = this.db
      .query<
        { bytes: Uint8Array; etag: string | null },
        [string, string, string]
      >("SELECT bytes, etag FROM thumbnails WHERE user_id = ? AND doc = ? AND page = ?")
      .get(user, doc, page);
    if (!row) return null;
    const bytes = new Uint8Array(row.bytes);
    let etag = row.etag;
    if (!etag) {
      // pre-etag row: backfill once on read
      etag = sha256hex(bytes);
      this.db.run(
        "UPDATE thumbnails SET etag=? WHERE user_id=? AND doc=? AND page=?",
        [etag, user, doc, page],
      );
    }
    return { bytes, etag };
  }

  /** A reviewed page includes both editable content and asset/overlay sidecars. */
  importPageHead(user: string, doc: string, page: string) {
    const snapshot = this.latestSnapshotRow(user, doc, page);
    const op = this.latestOpSeq(user, doc, page);
    const overlay = this.getOverlay(user, doc, page);
    let native: string | null = null;
    if (op || snapshot) {
      native = opMarker(op, snapshot?.seq ?? 0);
      // An editor read can seed the first checkpoint from the legacy page.
      // Only equate it with that page after proving both ink and overlay bytes.
      if (!op && snapshot?.sha256 && !snapshot.revert && !snapshot.unmatched_ink_erases) {
        const blob = this.getPage(user, doc, page);
        if (blob && snapshot.sha256 === sha256hex(legacyCheckpoint(blob.bytes, overlay))) native = blob.revision;
      }
    } else {
      native = this.db.query<{ revision: string }, [string, string, string]>(
        "SELECT revision FROM pages WHERE user_id=? AND doc=? AND page=?",
      ).get(user, doc, page)?.revision ?? null;
    }
    return { native, assets: this.exactAssetCatalogue(user, doc, page).digests,
      overlay: sha256hex(Buffer.from(overlay ?? "")) };
  }

  importPageAssets(user: string, doc: string, page: string, required: ReadonlySet<string>) {
    const assets: { name: string; bytes: Uint8Array }[] = [];
    let total = 0;
    for (const name of required) {
      if (!validAssetFilename(name)) throw new ImportError("Unsupported native image filename.");
      const meta = this.db.query<{ size: number; etag: string | null }, [string, string, string, string]>(
        "SELECT length(bytes) AS size,etag FROM assets WHERE user_id=? AND doc=? AND page=? AND file=?",
      ).get(user, doc, page, name);
      if (!meta) throw new ImportError("A native image sidecar is missing. Sync it before copying this page.", 409);
      total += meta.size;
      if (total > 64 * 1024 * 1024) throw new ImportError("The page images exceed the revision limit.", 413);
      const bytes = this.getAsset(user, doc, page, name)!;
      if (meta.etag && sha256hex(bytes) !== meta.etag) throw new ImportError("The native image bytes do not match their digest.", 409);
      assets.push({ name, bytes });
    }
    return assets;
  }

  importedDocument(user: string, key: string, digest: string) {
    const receipt = this.db.query<{ doc: string; request_hash: string }, [string, string]>(
      "SELECT doc,request_hash FROM document_imports WHERE user_id=? AND request_id=?",
    ).get(user, key);
    if (receipt && receipt.request_hash !== digest) throw new ImportError("This import request has already been used.", 409);
    return receipt?.doc;
  }

  /** Create pages, sidecars, manifest, source and replay receipt under one lock.
   * A staged source follows the same fsync/restart cleanup contract as putFile. */
  importDocument(user: string, data: DocumentImport, check: (parent: string, bytes: number, sourceBytes: number) => void) {
    const doc = crypto.randomUUID();
    let staged: string | undefined;
    try {
      return this.publishPage(user, doc, "", () => {
        if (this.isAccountFenced(user)) throw new ImportError("This account is closed.", 403);
        const prior = this.importedDocument(user, data.key, data.digest);
        if (prior) return { id: prior, created: false };
        validateImportParent(this, user, data.parent);
        const preparePage = data.prepare();
        check(data.parent, 0, data.pdf?.bytes.length ?? 0);
        const pages = [];
        let size = 0;
        for (let index = 0; index < data.pageCount; index++) {
          const id = crypto.randomUUID();
          const state = preparePage(index) ?? { native: RmDocument.empty(crypto.randomUUID()).serialize() };
          const pageBytes = state.native.length + Buffer.byteLength(state.overlay ?? "") +
            (state.assets?.reduce((sum, asset) => sum + asset.bytes.length, 0) ?? 0);
          size += pageBytes;
          if (size > 128 * 1024 * 1024) throw new ImportError("The selected notes exceed the 128 MiB revision limit.", 413);
          check(data.parent, pageBytes, 0);
          for (const asset of state.assets ?? []) this.putAsset(user, doc, id, asset.name, asset.bytes);
          if (state.overlay) this.putOverlay(user, doc, id, state.overlay);
          this.putPage(user, doc, id, "", state.native, "web-import");
          pages.push(data.pdf ? { id, fileIndex: index } : { id, template: "Blank" });
        }
        const now = Date.now();
        if (data.pdf) {
          staged = this.stageSource(data.pdf.bytes);
          this.db.run("INSERT INTO files (user_id,doc,path,size,mime,etag) VALUES (?,?,?,?,?,?)",
            [user, doc, staged, data.pdf.bytes.length, "application/pdf", data.pdf.sha256]);
        }
        this.db.run("INSERT INTO document_imports VALUES (?,?,?,?,?,?)",
          [user, data.key, data.digest, doc, data.pdf?.sha256 ?? null, data.pdf ? data.pageCount : null]);
        this.mergeDocuments(user, JSON.stringify({ documents: [{
          id: doc, type: data.pdf ? "pdf" : "notebook", name: data.name, parent: data.parent,
          create: true, createdTime: now, lastModified: now, lastOpened: now, pages,
          ...(data.pdf && { pdfPageMapVerified: true }),
          ...(data.pdf?.zoom && { zoom: data.pdf.zoom }),
          ...(data.pdf?.orientation && { orientation: data.pdf.orientation }),
        }] }), null);
        check(data.parent, 0, 0);
        return { id: doc, created: true };
      });
    } catch (error) {
      if (staged && this.sourceRow(user, doc)?.path !== staged) this.unlinkSource(staged);
      throw error;
    }
  }

  private stageSource(bytes: Uint8Array): string {
    this.requireDatabaseHeadroom();
    requireStorageHeadroom(this.filesDir, this.storageReserve, bytes.length);
    const path = join(this.filesDir, sha256hex(Buffer.from(crypto.randomUUID())));
    const fd = openSync(path, "wx", 0o600);
    try {
      try { writeFileSync(fd, bytes); fsyncSync(fd); }
      finally { closeSync(fd); }
      this.syncPath(this.filesDir);
      this.syncPath(dirname(this.filesDir));
      return path;
    } catch (error) {
      this.unlinkSource(path);
      throw error;
    }
  }

  private sourceAdmission(user: string, doc: string, length: number, limit: number) {
    const old = this.sourceRow(user, doc);
    const growth = length - (old?.size ?? 0);
    const projected = this.usageBytes(user, "sources") + growth;
    const cap = this.retentionCap(user);
    const aggregateNeeded = cap === null || growth <= 0 ? 0 : this.usageTotal(user) + growth - cap;
    const needed = Math.max(aggregateNeeded, limit > 0 ? projected - limit : 0);
    return { old, cap, aggregateNeeded, needed };
  }

  async putHostedFile(
    user: string, doc: string, bytes: Uint8Array, mime: string, sourceLimit: () => number,
    archives: readonly CloudStore[] | undefined, signal: AbortSignal,
  ): Promise<boolean> {
    const limit = sourceLimit();
    if (!archives?.length) return this.putFile(user, doc, bytes, mime, limit, archives);
    const { needed } = this.sourceAdmission(user, doc, bytes.length, limit);
    if (needed <= 0) return this.putFile(user, doc, bytes, mime, limit, archives);
    requireStorageHeadroom(this.filesDir, this.storageReserve, bytes.length);
    if (this.pressureVerificationActive) throw new SourceProofBusy("Another source proof is running; retry the upload");
    if (this.isAccountFenced(user)) throw new Error("Account is fenced");
    if (this.dbPath === ":memory:") return this.putFile(user, doc, bytes, mime, limit, archives);
    const db = resolve(this.dbPath);
    const observer = new Database(db, { readonly: true });
    const dataVersion = () => observer.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
    this.pressureVerificationActive = true;
    let verifier: ReturnType<typeof verifySourcePressure> | undefined;
    try {
      // A separate connection sees ALL writers, including this relay's own
      // connections. Its counter may only be compared against itself.
      const version = dataVersion();
      const identity = liveSourceDatabaseIdentity(db);
      const archivePaths = archives.map(archive => resolve(archive.dbPath));
      const databases = archivePaths.flatMap(path => [sourceStamp(path, true), sourceStamp(path + "-wal", true)]);
      verifier = verifySourcePressure({ db, archives: archivePaths, user, doc, needed }, signal);
      const result = await verifier.result;
      signal.throwIfAborted();
      return this.putFile(user, doc, bytes, mime, sourceLimit(), archives, {
        result,
        check() {
          if (dataVersion() !== version || liveSourceDatabaseIdentity(db) !== identity || !sourceStampsMatch(databases) ||
              (result && !sourceStampsMatch(result.files))) throw new SourceProofBusy("Source proof changed; retry the upload");
        },
      });
    } finally {
      const release = () => { this.pressureVerificationActive = false; };
      if (verifier) void verifier.exited.then(release, release);
      else release();
      observer.close();
    }
  }

  /** Run only on the read-only verifier connection, with one live snapshot. */
  proveSourcePressure(user: string, doc: string, needed: number, archives: readonly CloudStore[]): SourcePressureResult {
    if (!this.readOnly) throw new Error("Source proof requires a read-only store");
    return this.db.transaction(() => {
      const candidates = this.colderSourceCandidates(user, doc);
      if (candidates.reduce((total, candidate) => total + candidate.size, 0) < needed) return null;
      const files: SourceStamp[] = [];
      const victims = this.verifiedSourceVictims(user, candidates, needed, archives, Date.now(), files);
      return victims ? { victims: victims.map(victim => victim.doc), files } : null;
    })();
  }

  // Document source file (PDF, or xochitl's EPUB->PDF conversion): the
  // underlay the editor renders behind the ink. One per document. The etag
  // (sha256 of the bytes — the file's REVISION; a re-imported PDF is a new
  // one) backs the browser's Cache API layer via If-None-Match.
  putFile(
    user: string,
    doc: string,
    bytes: Uint8Array,
    mime = "application/pdf",
    limit = 0,
    archives?: readonly CloudStore[],
    checked?: { result: SourcePressureResult; check(): void },
  ): boolean {
    const etag = sha256hex(bytes);
    let staged: string | undefined;
    const retired: string[] = [];
    let aggregateRefused = false;
    try {
      const published = this.commitSources(() => {
        // A source admitted through HTTP before an account closes cannot stage
        // a file after the fence commits. This is inside BEGIN IMMEDIATE.
        if (this.isAccountFenced(user)) throw new Error("Account is fenced");
        const imported = this.importedPdf(user, doc);
        if (imported && (etag !== imported.pdf_sha256 || mime !== "application/pdf")) {
          throw new ImportError("An imported PDF source is immutable. Import the new revision separately.", 409);
        }
        const { old, cap, aggregateNeeded, needed } = this.sourceAdmission(user, doc, bytes.length, limit);
        const candidates = needed > 0 ? this.colderSourceCandidates(user, doc) : [];
        const verifiedOnly = archives !== undefined || cap !== null;
        const now = Date.now();
        const canFit = candidates.reduce((total, candidate) => total + candidate.size, 0) >= needed;
        let victims: typeof candidates | null = [];
        if (!canFit) victims = null;
        else if (needed > 0) {
          if (checked) {
            checked.check();
            const verified = new Set((checked.result?.victims ?? []).filter(id => this.freshRetentionSource(user, id, now)));
            victims = this.sourceVictims(candidates, needed, verified);
          } else victims = verifiedOnly ? null : this.sourceVictims(candidates, needed);
        }
        if (!victims) {
          aggregateRefused = aggregateNeeded > 0;
          if (canFit && archives?.length) this.requestRetentionSources(user, candidates, now);
          return false;
        }

        // Do not truncate the live source (including a pre-upgrade file).
        // Put the replacement on durable storage before publishing its row.
        const path = this.stageSource(bytes);
        staged = path;
        for (const victim of victims) {
          this.db.run("DELETE FROM files WHERE user_id=? AND doc=?", [user, victim.doc]);
          if (verifiedOnly) this.db.run("UPDATE document_retention SET source_missing=1 WHERE user_id=? AND doc=?",
            [user, victim.doc]);
          retired.push(victim.path);
        }
        this.db.run(
          `INSERT INTO files (user_id, doc, path, size, mime, etag) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, doc) DO UPDATE SET path=excluded.path, size=excluded.size,
             mime=excluded.mime, etag=excluded.etag`,
          [user, doc, path, bytes.length, mime, etag],
        );
        this.db.run(`UPDATE document_retention SET source_missing=0, source_requested=0
          WHERE user_id=? AND doc=? AND (source_missing=1 OR source_requested=1)`, [user, doc]);
        if (old) retired.push(old.path);
        return true;
      });
      // Commit pressure verification requests even when admission fails.
      if (aggregateRefused) throw new Error(RETENTION_QUOTA_ERROR);
      // A stale reader may still hold the old inode; unlink is safe for it.
      this.cleanupRetiredBlobs(retired.map(path => ({ path, snapshot: false })));
      return published;
    } catch (error) {
      // Never remove a possibly committed blob if checking the DB also fails.
      // Startup reconciles either side of an interrupted publication.
      if (staged) {
        try {
          if (this.sourceRow(user, doc)?.path !== staged) this.unlinkSource(staged);
        } catch {}
      }
      throw error;
    }
  }

  private importedPdf(user: string, doc: string) {
    return this.db.query<{ pdf_sha256: string; pdf_pages: number }, [string, string]>(
      "SELECT pdf_sha256,pdf_pages FROM document_imports WHERE user_id=? AND doc=? AND pdf_sha256 IS NOT NULL",
    ).get(user, doc);
  }

  private sourceRow(user: string, doc: string) {
    return this.db.query<{ path: string; size: number; mime: string; etag: string }, [string, string]>(
      "SELECT path, size, mime, etag FROM files WHERE user_id=? AND doc=?",
    ).get(user, doc);
  }

  private commitSources<T>(write: () => T): T {
    // No autocommit ROW can be lost to a WAL reset after deleting its old
    // files. BEGIN IMMEDIATE also serializes quota planning with other writers.
    return withFullDurability(this.db, () => this.db.transaction(write).immediate());
  }

  private unlinkSource(stored: string): void {
    const path = this.storedBlobPath(stored);
    if (!path) return;
    try { rmSync(path, { force: true }); }
    catch (error) { console.error("weft-cloud: source cleanup deferred:", (error as NodeJS.ErrnoException).code); }
  }

  private cleanupRetiredBlobs(retired: readonly { path: string; snapshot: boolean }[]): void {
    if (!retired.length) return;
    try {
      this.db.transaction(() => {
        for (const { path, snapshot } of retired) {
          const folder = snapshot ? "snapshots" : "";
          const table = snapshot ? "page_snapshots" : "files";
          if (!this.storedBlobPath(path, folder)) continue;
          const name = win32.basename(path);
          if (this.db.query(`SELECT 1 FROM ${table} WHERE substr(path,-64)=? LIMIT 1`).get(name) ||
            this.db.query("SELECT 1 FROM account_purge_files WHERE folder=? AND name=? LIMIT 1").get(folder, name)) continue;
          if (snapshot) this.removeSnapshotFile(path);
          else this.unlinkSource(path);
        }
      }).immediate();
    } catch (error) {
      console.error("weft-cloud: retired blob cleanup deferred", error);
    }
  }

  private reclaimOrphanBlobs(): void {
    // Covers a crash before COMMIT (staged candidate) or after it (retired
    // blobs). The writer lock prevents sweeping another process's candidate.
    this.db.transaction(() => {
      if (!lstatSync(this.filesDir).isDirectory()) return;
      for (const [folder, table] of [["", "files"], ["snapshots", "page_snapshots"]] as const) {
        const dir = join(this.filesDir, folder);
        if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
        const live = new Set(this.db.query<{ path: string }, []>(`SELECT path FROM ${table}`).all()
          .map(({ path }) => win32.basename(path)));
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || !/^[0-9a-f]{64}$/.test(entry.name) || live.has(entry.name)) continue;
          if (folder) this.removeSnapshotFile(entry.name);
          else this.unlinkSource(entry.name);
        }
      }
    }).immediate();
  }

  /** Disk reference for a document's source file (for streaming + Range), or
   *  null if absent. A stale row whose file vanished is treated as absent. */
  getFileRef(
    user: string,
    doc: string,
  ): { path: string; size: number; mime: string; etag: string } | null {
    const row = this.sourceRow(user, doc);
    if (!row) return null;
    const path = this.storedBlobPath(row.path);
    if (!path) return null;
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat ? { path, size: stat.size, mime: row.mime, etag: row.etag } : null;
  }

  /** Full bytes of a document's source file (used by tests/back-compat). */
  getFile(user: string, doc: string): Uint8Array | null {
    const ref = this.getFileRef(user, doc);
    return ref ? new Uint8Array(readFileSync(ref.path)) : null;
  }

  /** Doc ids that currently have a RESIDENT source file (the daemon reads this
   *  to learn which sources the cloud evicted, so it can re-push a re-opened
   *  one — #81). */
  residentSources(user: string): string[] {
    return this.db
      .query<{ doc: string }, [string]>(
        "SELECT doc FROM files WHERE user_id=? ORDER BY doc",
      )
      .all(user)
      .map((r) => r.doc);
  }

  /** Source IDs with their full expected backing file at the time of the
   * settings check. Unlike the daemon inventory, this checks the disk without
   * reading file contents or changing the existing quota/eviction behavior. */
  availableSources(user: string): string[] {
    const rows = this.db
      .query<{ doc: string; path: string; size: number }, [string]>(
        "SELECT doc, path, size FROM files WHERE user_id=? ORDER BY doc",
      )
      .all(user);
    return rows.filter(({ path, size }) => {
      const resolved = this.storedBlobPath(path);
      if (!resolved || size <= 0) return false;
      const stat = statSync(resolved, { throwIfNoEntry: false });
      return stat?.isFile() && stat.size === size;
    }).map(({ doc }) => doc);
  }

  /** Delete a document's source file (row + bytes on disk). Returns the freed
   *  bytes. The source is NOT lost — it still lives on the tablet and re-pushes
   *  when it's hot enough to be resident again. */
  deleteFile(user: string, doc: string): number {
    const ref = this.commitSources(() => {
      const row = this.sourceRow(user, doc);
      if (this.importedPdf(user, doc)) return null;
      if (row) this.db.run("DELETE FROM files WHERE user_id=? AND doc=?", [user, doc]);
      return row;
    });
    if (!ref) return 0;
    const path = this.storedBlobPath(ref.path);
    const size = path ? statSync(path, { throwIfNoEntry: false })?.size ?? 0 : 0;
    this.unlinkSource(ref.path);
    return size;
  }

  /** Match the first catalogue entry for each document. Missing or invalid
   * recency retains the legacy zero priority. */
  private sourceRecency(user: string): Map<string, number> {
    const lastOpened = new Map<string, number>();
    try {
      const list = JSON.parse(this.getDocuments(user)) as {
        documents?: ({ id?: unknown; lastOpened?: unknown } | null)[];
      };
      for (const entry of list.documents ?? []) {
        if (entry === null) break;
        if (typeof entry.id !== "string" || lastOpened.has(entry.id)) continue;
        const value = typeof entry.lastOpened === "string" ? Number(entry.lastOpened) : entry.lastOpened;
        lastOpened.set(entry.id, typeof value === "number" && Number.isFinite(value) ? value : 0);
      }
    } catch {}
    return lastOpened;
  }

  private freshRetentionSource(user: string, doc: string, now: number): string | null {
    const row = this.retentionRow(user, doc);
    return row?.status === "ready" && !hasCapsuleMetadata(row) && row.native && row.verified_at !== null && row.verified_at <= now &&
      now - row.verified_at <= RETENTION_PROOF_FRESH_MS ? row.native : null;
  }

  private verifiedSourceVictims<T extends { doc: string; size: number }>(user: string, candidates: readonly T[],
    needed: number, archives: readonly CloudStore[], now: number, proofFiles?: SourceStamp[]): T[] | null {
    const independent = archives.filter(archive => {
      try { return this.independentRetentionStore(archive); }
      catch { return false; }
    });
    if (!independent.length) return null;
    const victims: T[] = [];
    // Verify one candidate at a time in recency order, with at most one
    // document's proof in memory. Stop once the upload fits and keep the
    // verified plan inside the source write transaction.
    for (const candidate of candidates) {
      const native = this.freshRetentionSource(user, candidate.doc, now);
      if (!native) continue;
      const source = this.sourceRow(user, candidate.doc);
      if (!source) continue;
      const matched = independent.some(archive => {
        try {
          return archive.db.transaction(() => {
            const copy = archive.sourceRow(user, candidate.doc);
            // Check source metadata before hashing a potentially large mismatched archive.
            return copy?.size === source.size && copy.etag === source.etag && copy.mime === source.mime &&
              this.compareRetentionArchive(user, candidate.doc, archive, native, proofFiles);
          })();
        } catch { return false; }
      });
      if (!matched) continue;
      victims.push(candidate);
      needed -= candidate.size;
      if (needed <= 0) return victims;
    }
    return null;
  }

  private requestRetentionSources(user: string, candidates: readonly { doc: string }[], now: number): void {
    const catalogue = new Set(retentionCatalogue(this, user).map(doc => doc.id));
    const queue = this.db.query(`INSERT INTO document_retention(user_id,doc,status,pressure_requested_at)
      VALUES (?1,?2,'ready',?3) ON CONFLICT(user_id,doc) DO UPDATE SET pressure_requested_at=excluded.pressure_requested_at
      WHERE status='ready' AND (verified_at IS NULL OR verified_at NOT BETWEEN ?4 AND ?3)
        AND (pressure_requested_at IS NULL OR pressure_requested_at NOT BETWEEN ?4 AND ?3)`);
    const cutoff = now - RETENTION_PROOF_FRESH_MS;
    let queued = 0;
    for (const { doc } of candidates) {
      if (!catalogue.has(doc)) continue;
      // Existing requests do not consume this retry's batch.
      queued += queue.run(user, doc, now, cutoff).changes;
      if (queued >= RETENTION_PRESSURE_BATCH) break;
    }
  }

  private colderSourceCandidates(user: string, incomingDoc: string) {
    const lastOpened = this.sourceRecency(user);
    const incomingLastOpened = lastOpened.get(incomingDoc) ?? 0;
    return this.db.query<{ doc: string; path: string; size: number }, [string, string]>(
      `SELECT f.doc,f.path,f.size FROM files f WHERE f.user_id=? AND f.doc!=? ${this.hasDocumentImports ?
        "AND NOT EXISTS (SELECT 1 FROM document_imports i WHERE i.user_id=f.user_id AND i.doc=f.doc AND i.pdf_sha256 IS NOT NULL)" : ""}
       ORDER BY f.doc`,
    ).all(user, incomingDoc)
      .map(row => ({ ...row, lastOpened: lastOpened.get(row.doc) ?? 0 }))
      .filter(row => row.lastOpened < incomingLastOpened)
      .sort((a, b) => a.lastOpened - b.lastOpened);
  }

  private sourceVictims<T extends { doc: string; size: number }>(candidates: T[], needed: number, eligible?: ReadonlySet<string>) {
    const victims: T[] = [];
    for (const candidate of candidates) {
      if (eligible && !eligible.has(candidate.doc)) continue;
      needed -= candidate.size;
      victims.push(candidate);
      if (needed <= 0) return victims;
    }
    return null;
  }

  // Page templates (reMarkable's line/grid backgrounds), per user so one
  // user can never overwrite another's. The daemon pushes the ones its
  // notebooks reference.
  putTemplate(
    user: string,
    name: string,
    mime: string,
    bytes: Uint8Array,
  ): void {
    this.db.run(
      "INSERT OR REPLACE INTO templates (user_id, name, mime, bytes) VALUES (?, ?, ?, ?)",
      [user, name, mime, bytes],
    );
  }

  getTemplate(
    user: string,
    name: string,
  ): { mime: string; bytes: Uint8Array } | null {
    const row = this.db
      .query<
        { mime: string; bytes: Uint8Array },
        [string, string]
      >("SELECT mime, bytes FROM templates WHERE user_id = ? AND name = ?")
      .get(user, name);
    return row ? { mime: row.mime, bytes: new Uint8Array(row.bytes) } : null;
  }

  /**
   * The user's synced templates with display metadata for a picker (#60/C).
   * `name` is the KEY (the on-device filename stem a page's `template` field
   * references, e.g. "LS Grid bottom"); display name/categories/orientation
   * are read from inside each JSON-DSL template. Legacy image templates
   * (png/svg, rm2-era) carry no metadata — kind "image", name as label.
   */
  listTemplates(user: string): {
    name: string;
    kind: "json" | "image";
    displayName: string;
    orientation: string | null;
    categories: string[];
  }[] {
    const rows = this.db
      .query<
        { name: string; mime: string; bytes: Uint8Array },
        [string]
      >("SELECT name, mime, bytes FROM templates WHERE user_id = ? ORDER BY name")
      .all(user);
    return rows.map((r) => {
      if (r.mime.includes("json")) {
        try {
          const t = JSON.parse(new TextDecoder().decode(r.bytes)) as {
            name?: unknown;
            orientation?: unknown;
            categories?: unknown;
          };
          return {
            name: r.name,
            kind: "json" as const,
            displayName: typeof t.name === "string" ? t.name : r.name,
            orientation:
              typeof t.orientation === "string" ? t.orientation : null,
            categories: Array.isArray(t.categories)
              ? t.categories.filter((c): c is string => typeof c === "string")
              : [],
          };
        } catch {
          /* fall through to the image shape */
        }
      }
      return {
        name: r.name,
        kind: "image" as const,
        displayName: r.name,
        orientation: null,
        categories: [],
      };
    });
  }

  private pairedNotebookTitle(user: string, id: string, token: string) {
    if (this.isAccountFenced(user)) return { status: "closed" } as const;
    const device = this.observationDevice(user, token);
    if (!device) return { status: "unauthorized" } as const;
    if (this.isDocExcluded(user, id)) return { status: "excluded" } as const;
    const row = this.db.query<{ json: string; generations: string; receipts: string }, [string]>(`
      SELECT json, notebook_title_generations AS generations, notebook_title_receipts AS receipts
      FROM documents WHERE user_id=?`).get(user);
    if (!row) return { status: "unavailable" } as const;
    type StoredDocument = DocumentInfo & { deleted?: boolean; fieldStamps?: Record<string, number> };
    const docs = (JSON.parse(row.json) as { documents?: unknown[] }).documents;
    if (!Array.isArray(docs)) return { status: "unavailable" } as const;
    const isDocument = (value: unknown): value is StoredDocument =>
      !!value && typeof value === "object" && typeof (value as StoredDocument).id === "string";
    const index = docs.findIndex(doc => isDocument(doc) && doc.id === id);
    const doc = docs[index];
    if (!isDocument(doc) || docs.findIndex((candidate, i) => i > index && isDocument(candidate) && candidate.id === id) !== -1
        || doc.deleted || doc.type !== "notebook" || typeof doc.name !== "string" || !doc.name) {
      return { status: "unavailable" } as const;
    }
    const byId = new Map(docs.filter(isDocument).map(doc => [doc.id, doc]));
    const visited = new Set([id]);
    for (let parent = doc.parent; parent; ) {
      const folder = byId.get(parent);
      if (!folder || folder.type !== "folder" || folder.deleted || visited.has(parent)) {
        return { status: "unavailable" } as const;
      }
      visited.add(parent);
      parent = folder.parent;
    }
    const retention = this.retentionState(user, id);
    if (retention && retention !== "ready") return { status: "retention" } as const;
    const generations = JSON.parse(row.generations) as Record<string, string>;
    const stamp = doc.fieldStamps?.name ?? (Number(doc.lastModified) || 0);
    if (!Number.isSafeInteger(stamp) || stamp < 0) return { status: "unavailable" } as const;
    return { status: "ready", doc, index, device, stamp, generation: generations[id], generations, receipts: row.receipts,
      storedBytes: Buffer.byteLength(row.json) + Buffer.byteLength(row.receipts) } as const;
  }

  readPairedNotebookTitle(user: string, id: string, token: string) {
    return this.db.transaction(() => {
      const current = this.pairedNotebookTitle(user, id, token);
      if (current.status !== "ready") return current;
      const generation = current.generation ?? crypto.randomUUID().replaceAll("-", "");
      if (!current.generation) {
        const enrolled = Object.keys(current.generations);
        for (const old of enrolled.slice(0, Math.max(0, enrolled.length - 127))) delete current.generations[old];
        current.generations[id] = generation;
        const generations = JSON.stringify(current.generations);
        this.requireDatabaseHeadroom(Buffer.byteLength(generations) + 4096);
        this.db.run("UPDATE documents SET notebook_title_generations=? WHERE user_id=?", [generations, user]);
      }
      return { status: "ready", name: current.doc.name, stamp: current.stamp, generation } as const;
    }).immediate();
  }

  renamePairedNotebook(
    user: string, id: string, token: string, request: {
      requestId: string; name: string; expectedName: string; expectedStamp: number;
      expectedGeneration: string; authority: string;
    }, authority: string,
  ) {
    return withFullDurability(this.db, () => this.db.transaction(() => {
      const current = this.pairedNotebookTitle(user, id, token);
      if (current.status !== "ready") return current;
      const key = JSON.stringify([id, current.device, request.requestId]);
      const fingerprint = sha256hex(Buffer.from(JSON.stringify([
        request.authority, request.expectedName, request.expectedStamp, request.expectedGeneration, request.name,
      ])));
      const receipts = JSON.parse(current.receipts) as Record<string, {
        fingerprint: string; stamp: number; generation: string;
      }>;
      const previous = Object.hasOwn(receipts, key) ? receipts[key] : undefined;
      if (previous) {
        if (previous.fingerprint !== fingerprint) return { status: "reused-request" } as const;
        return { status: "renamed", name: request.name, stamp: previous.stamp,
          generation: previous.generation, changed: false, replayed: true } as const;
      }
      if (request.authority !== authority || current.doc.name !== request.expectedName
          || current.stamp !== request.expectedStamp || current.generation !== request.expectedGeneration) {
        return { status: "changed" } as const;
      }
      this.requireDatabaseHeadroom(current.storedBytes + 4096);
      const remember = (stamp: number, generation: string, changed: boolean) => {
        // An older evicted replay cannot pass the original title generation,
        // even if the public title and stamp recur.
        const keys = Object.keys(receipts);
        for (const old of keys.slice(0, Math.max(0, keys.length - 127))) delete receipts[old];
        receipts[key] = { fingerprint, stamp, generation };
        this.db.run("UPDATE documents SET notebook_title_receipts=? WHERE user_id=?",
          [JSON.stringify(receipts), user]);
        return { status: "renamed", name: request.name, stamp, generation, changed, replayed: false } as const;
      };
      if (request.name === current.doc.name) {
        return remember(current.stamp, current.generation, false);
      }
      const stamp = Math.max(Date.now(), current.stamp + 1, (Number(current.doc.lastModified) || 0) + 1);
      if (!Number.isSafeInteger(stamp)) return { status: "unavailable" } as const;
      const path = `$.documents[${current.index}]`;
      const fields = { ...current.doc.fieldStamps, name: stamp };
      this.db.run(`UPDATE documents SET json=json_set(json, ?, ?, ?, json(?)), updated_at=?
        WHERE user_id=?`, [`${path}.name`, request.name, `${path}.fieldStamps`, JSON.stringify(fields), Date.now(), user]);
      // The title trigger updates the private generation in the same write.
      const renamed = this.pairedNotebookTitle(user, id, token);
      if (renamed.status !== "ready" || !renamed.generation || renamed.generation === current.generation) {
        throw new Error("Notebook title generation did not advance");
      }
      return remember(stamp, renamed.generation, true);
    }).immediate(), "at-least-FULL");
  }

  pairedLibraryParents(user: string, token: string, revision: string | null, scope: string | null) {
    return this.db.transaction(() => {
      const inventory = this.deviceInventoryState(user, token);
      if (!inventory?.paired || inventory.revision !== revision || scope !== this.syncExclusionsRevision(user) ||
          this.isAccountFenced(user)) return null;
      const documents = JSON.parse(this.getDocuments(user)).documents as (DocumentInfo & {
        deleted?: boolean; fieldStamps?: Record<string, number>;
      })[];
      const excluded = this.catalogueExclusions(documents, new Set(this.getSyncExclusions(user)));
      const admitted = this.deviceManifest(user, sha256hex(Buffer.from(token)));
      const byId = new Map(documents.map(doc => [doc.id, doc]));
      return documents.flatMap(doc => {
        if (doc.deleted || excluded.has(doc.id) || !pairedCatalogueId(doc.id) || !admitted.has(doc.id)) return [];
        const ancestors = new Set<string>();
        for (let parent = doc.parent; parent !== ""; ) {
          if (!pairedCatalogueId(parent) || parent === doc.id || ancestors.has(parent) || excluded.has(parent)) return [];
          const folder = byId.get(parent);
          if (!folder || folder.deleted || folder.type !== "folder") return [];
          ancestors.add(parent);
          parent = folder.parent;
        }
        return [{ id: doc.id, parent: doc.parent, stamp: parentStamp(doc), ancestors: [...ancestors] }];
      });
    })();
  }

  movePairedLibraryItem(user: string, token: string, revision: string | null, scope: string | null,
    id: string, source: LibraryParent, destination: string, ancestors: string[],
    requestId: string, expectedScope: string | null, receiptOnly: boolean) {
    return withFullDurability(this.db, () => this.db.transaction(() => {
      if (this.isAccountFenced(user)) return "closed" as const;
      const inventory = this.deviceInventoryState(user, token);
      const device = sha256hex(Buffer.from(token));
      if (!inventory?.paired || scope !== this.syncExclusionsRevision(user) ||
          !this.deviceManifest(user, device).has(id) || this.isDocExcluded(user, id)) {
        return "stale-inventory" as const;
      }
      const row = this.db.query<{ receipts: string }, [string]>(
        "SELECT parent_move_receipts AS receipts FROM documents WHERE user_id=?",
      ).get(user);
      const receipts = JSON.parse(row?.receipts ?? "{}") as Record<string, { fingerprint: string; stamp: number }>;
      const key = `${device}:${requestId}`;
      const fingerprint = sha256hex(Buffer.from(JSON.stringify([
        id, source.parent, source.stamp, source.ancestors, destination, ancestors, expectedScope,
      ])));
      const prior = receipts[key];
      if (prior) return prior.fingerprint === fingerprint ? { parent: destination, stamp: prior.stamp, changed: false } : "stale" as const;
      if (receiptOnly) return "unknown-request" as const;
      if (inventory.revision !== revision || scope !== expectedScope) return "stale-inventory" as const;
      const catalogue = nativeOriginCatalogue(this.getDocuments(user));
      const excluded = new Set(this.getSyncExclusions(user));
      const oldChain = pairedCatalogueChain(catalogue, id, excluded, {})?.slice(1);
      const newChain = destination === "" ? [] : pairedCatalogueChain(catalogue, destination, excluded, {});
      if (!oldChain || !newChain || !samePageOrder(oldChain, source.ancestors) || !samePageOrder(newChain, ancestors)) {
        return "stale" as const;
      }

      this.requireDatabaseHeadroom(Buffer.byteLength(row?.receipts ?? "") + 4096);
      const result = this.moveLibraryItems(user, [id], source.parent, destination, source.stamp);
      if (result !== "moved") return result;
      const documents = JSON.parse(this.getDocuments(user)).documents as (DocumentInfo & {
        fieldStamps?: Record<string, number>;
      })[];
      const moved = documents.find(doc => doc.id === id)!;
      const stamp = parentStamp(moved);
      const keys = Object.keys(receipts);
      for (const old of keys.slice(0, Math.max(0, keys.length - 127))) delete receipts[old];
      receipts[key] = { fingerprint, stamp };
      this.db.run("UPDATE documents SET parent_move_receipts=? WHERE user_id=?", [JSON.stringify(receipts), user]);
      return { parent: moved.parent, stamp, changed: true };
    }).immediate(), "at-least-FULL");
  }

  moveLibraryItems(
    user: string, ids: readonly string[], source: string, destination: string, expectedStamp?: number,
  ): "moved" | "unchanged" | "stale" | "invalid-destination" | "closed" {
    return this.db.transaction(() => {
      if (this.isAccountFenced(user)) return "closed";
      const list = JSON.parse(this.getDocuments(user)) as {
        documents: (DocumentInfo & { deleted?: boolean; fieldStamps?: Record<string, number> })[];
      };
      const byId = new Map(list.documents.map(doc => [doc.id, doc]));
      const excluded = new Set(this.getSyncExclusions(user));
      const selected = new Set(ids);
      const liveFolderPath = (parent: string, disallowed?: ReadonlySet<string>): boolean => {
        const seen = new Set<string>();
        while (parent !== "") {
          if (seen.has(parent) || excluded.has(parent) || disallowed?.has(parent)) return false;
          const folder = byId.get(parent);
          if (!folder || folder.deleted === true || folder.type !== "folder" || typeof folder.parent !== "string") return false;
          seen.add(parent);
          parent = folder.parent;
        }
        return true;
      };
      if (!liveFolderPath(source)) return "stale";
      if (source === destination || !liveFolderPath(destination, selected)) return "invalid-destination";

      const moving = [];
      for (const id of selected) {
        const doc = byId.get(id);
        if (!doc || doc.deleted === true || excluded.has(id) ||
            (doc.parent !== source && doc.parent !== destination) ||
            (expectedStamp !== undefined && (doc.parent !== source || parentStamp(doc) !== expectedStamp))) return "stale";
        if (doc.parent !== destination) moving.push(doc);
      }
      if (!moving.length) return "unchanged";

      // Edit the current record in place, inside the write transaction. Only
      // the parent register advances; the whole-document stamp (and therefore
      // catalogue ordering, deletion fences, and all other metadata) does not.
      for (const doc of moving) {
        const stamps = doc.fieldStamps ??= {};
        const stamp = Math.max(Date.now(), parentStamp(doc) + 1);
        doc.parent = destination;
        stamps.parent = stamp;
      }
      this.putDocuments(user, JSON.stringify(list));
      return "moved";
    }).immediate();
  }

  renameNotebook(user: string, id: string, name: string): boolean {
    return this.db.transaction(() => {
      const list = JSON.parse(this.getDocuments(user)) as {
        documents: (DocumentInfo & { deleted?: boolean; fieldStamps?: Record<string, number> })[]
      };
      const doc = list.documents.find(d => d.id === id && !d.deleted && d.parent !== "trash");
      if (!doc || doc.type === "folder") return false;
      if (doc.name === name) return true;
      const stamp = Math.max(Date.now(), (Number(doc.lastModified) || 0) + 1, (doc.fieldStamps?.name ?? 0) + 1);
      doc.name = name;
      doc.lastModified = stamp;
      (doc.fieldStamps ??= {}).name = stamp;
      this.putDocuments(user, JSON.stringify(list));
      return true;
    }).immediate();
  }

  renameNotebookPage(user: string, id: string, page: string, name: string): boolean {
    return this.db.transaction(() => {
      const list = JSON.parse(this.getDocuments(user)) as { documents: (DocumentInfo & { deleted?: boolean })[] };
      const doc = list.documents.find(d => d.id === id && !d.deleted && d.parent !== "trash");
      const entry = doc?.pages.find(p => p.id === page);
      if (!entry) return false;
      entry.name = name;
      this.putDocuments(user, JSON.stringify(list));
      return true;
    }).immediate();
  }

  appendNotebookPage(user: string, id: string, page: string, admit: (bytes: number) => Response | null): Response | number {
    return this.publishPage(user, id, page, () => {
      const list = JSON.parse(this.getDocuments(user)) as { documents: (DocumentInfo & { deleted?: boolean })[] };
      const doc = list.documents.find(d => d.id === id && !d.deleted && d.parent !== "trash");
      if (!doc) return 404;
      if (doc.type !== "notebook") return 409;
      if (doc.pages.some(p => p.id === page)) return 200;
      if (this.isAccountFenced(user)) return 410;
      const retired = JSON.parse(this.db.query<{ retired: string }, [string]>(
        "SELECT retired_notebook_pages AS retired FROM documents WHERE user_id=?",
      ).get(user)?.retired ?? "{}") as Record<string, string[]>;
      if (retired[id]?.includes(page) || this.getPage(user, id, page)) return 409;
      const seed = RmDocument.empty(crypto.randomUUID()).serialize();
      const gate = admit(seed.length);
      if (gate) return gate;
      this.putPage(user, id, page, "", seed, "web-new");
      doc.pages.push({ id: page, template: "Blank" });
      doc.lastModified = Math.max(Date.now(), (Number(doc.lastModified) || 0) + 1);
      this.putDocuments(user, JSON.stringify(list));
      return 201;
    });
  }

  /**
   * Set one page's template in the stored doc list (#60/C: the web picker's
   * write path). Mutates the page entry's `template` and bumps the DOC's
   * lastModified to `now` so the daemon's per-doc LWW pull (D11) applies it
   * device-ward once the daemon learns page templates. Returns false when
   * the doc/page isn't in the list (nothing written).
   */
  setPageTemplate(
    user: string,
    doc: string,
    page: string,
    template: string,
  ): boolean {
    type PageEntry = { id?: unknown; template?: unknown };
    type Doc = {
      id?: unknown;
      lastModified?: unknown;
      pages?: PageEntry[];
    };
    let parsed: { documents?: Doc[] };
    try {
      parsed = JSON.parse(this.getDocuments(user)) as { documents?: Doc[] };
    } catch {
      return false;
    }
    const docs = Array.isArray(parsed.documents) ? parsed.documents : [];
    const d = docs.find((x) => x.id === doc);
    const p = d?.pages?.find((x) => x.id === page);
    if (!d || !p) return false;
    const fs = ((d as { fieldStamps?: Record<string, unknown> }).fieldStamps ??= {});
    const field = `t:${page}`;
    const current = fs[field];
    const modified = Number(d.lastModified);
    const stamp = Math.max(Date.now(),
      typeof current === "number" && Number.isSafeInteger(current) ? current + 1 : 0,
      Number.isSafeInteger(modified) ? modified + 1 : 0);
    if (!Number.isSafeInteger(stamp)) return false;
    p.template = template;
    d.lastModified = stamp;
    fs[field] = stamp;
    this.putDocuments(user, JSON.stringify({ documents: docs }));
    return true;
  }

  putOverlay(userId: string, doc: string, page: string, json: string): void {
    this.db.run(
      `INSERT INTO overlays (user_id, doc, page, json) VALUES (?,?,?,?)
             ON CONFLICT(user_id, doc, page) DO UPDATE SET json=excluded.json`,
      [userId, doc, page, json],
    );
  }

  getDocuments(userId: string): string {
    const row = this.db
      .query("SELECT json FROM documents WHERE user_id=?")
      .get(userId) as { json: string } | null;
    return row?.json ?? '{"documents":[]}';
  }

  putDocuments(userId: string, json: string): void {
    const write = () => {
      if (this.storageReserve && !this.db.query("SELECT 1 FROM documents WHERE user_id=? AND json=?").get(userId, json)) {
        this.requireDatabaseHeadroom(Buffer.byteLength(json));
      }
      const active = this.db.query<{ doc: string; page: string }, [string]>(`
        SELECT DISTINCT doc,page FROM page_native_ink_origins WHERE user_id=? AND active=1`).all(userId);
      if (active.length) {
        // Retiring, hiding or recreating an exact page UUID closes its old
        // producer enrollment before the catalogue change can be observed.
        const entries = nativeOriginCatalogue(json);
        const pages = new Map<string, Set<string> | null>();
        const invalidate = this.db.query(`UPDATE page_native_ink_origins SET active=0
          WHERE user_id=? AND doc=? AND page=? AND active=1`);
        for (const item of active) {
          if (!pages.has(item.doc)) pages.set(item.doc, nativeOriginLivePages(entries, item.doc));
          if (!pages.get(item.doc)?.has(item.page)) invalidate.run(userId, item.doc, item.page);
        }
      }
      this.db.run(
        `INSERT INTO documents (user_id, json, updated_at) VALUES (?,?,?)
               ON CONFLICT(user_id) DO UPDATE SET json=excluded.json, updated_at=excluded.updated_at`,
        [userId, json, Date.now()],
      );
    };
    if (this.db.inTransaction) write();
    else this.db.transaction(write).immediate();
  }

  /**
   * Per-doc LWW merge of an incoming doc list into the stored one (#50-lite,
   * D11) — replaces the old blind whole-list swap, which lost a web rename
   * whenever the daemon pushed its (stale) list in the same window.
   *
   * Rules:
   *  - Docs are merged BY ID; for a doc present on both sides the newer
   *    `lastModified` wins. A missing/unparseable lastModified counts as 0
   *    (pre-#50 lists and daemon docs without one — always-oldest, matching
   *    the daemon's own pull-side rule that such docs are excluded from LWW).
   *    Ties go to the INCOMING doc (degenerates to today's behavior for
   *    no-op re-pushes). lastModified may be a number or numeric string.
   *  - Absence: only an AUTHORITATIVE writer (the daemon — its list is the
   *    device's complete tree, `via === 'device'`) removes stored docs that
   *    are absent from its push; this is exactly how tablet deletions have
   *    always propagated. Non-authoritative writers (browser, API keys)
   *    merge only — a partial third-party PUT can never wipe the library.
   *  - Cycle/dangling guard: after merging, any doc whose parent chain
   *    revisits a node or references a folder id that does not exist is
   *    clamped to root ("") — nothing is ever lost, worst case it surfaces
   *    at the top level. ("trash" is a terminal parent, like root.)
   *
   * Returns the merged JSON that was stored.
   */
  mergeDocuments(
    userId: string,
    incomingJson: string,
    /** sha256 of the pushing DEVICE's token; null for web/API writers
     *  (merge-only, no deletion authority). */
    deviceKey: string | null,
  ): string {
    return this.db.transaction(() => this.mergeDocumentsLocked(userId, incomingJson, deviceKey).json).immediate();
  }

  deviceInventoryState(user: string, token: string): { revision: string; requiresBase: boolean; paired: boolean } | null {
    const stored = this.db.query<{ inventory_revision: string }, [string, string]>(
      "SELECT inventory_revision FROM device_tokens WHERE user_id=? AND token=?",
    ).get(user, token)?.inventory_revision;
    if (stored === undefined) return null;
    // Keep capability durable without changing the wire UUID or adding
    // another column. Existing revisions and restored legacy rows are plain.
    const paired = stored.startsWith("v2:");
    const requiresBase = paired || stored.startsWith("v1:");
    return { revision: requiresBase ? stored.slice(3) : stored, requiresBase, paired };
  }

  private advanceDeviceInventory(user: string, token: string, requiresBase: boolean, paired = false): string {
    const revision = crypto.randomUUID();
    this.db.run(
      "UPDATE device_tokens SET inventory_revision=? WHERE user_id=? AND token=?",
      [paired ? `v2:${revision}` : requiresBase ? `v1:${revision}` : revision, user, token],
    );
    return revision;
  }

  commitDeviceInventory(
    user: string, token: string, deviceKey: string, base: string, offeredBase: string | null,
    incomingJson: string, seedRetention: boolean, pairedScope?: string, firstDelivery = false,
  ): { status: "closed" | "revoked" } | { status: "stale" | "scope-changed"; revision: string }
    | { status: "committed"; revision: string; deferred: boolean } {
    return this.db.transaction(() => {
      if (this.isAccountFenced(user)) return { status: "closed" } as const;
      const current = this.deviceInventoryState(user, token);
      if (current === null) return { status: "revoked" } as const;
      const paired = pairedScope !== undefined;
      if (paired && pairedScope !== this.syncExclusionsRevision(user)) {
        return { status: "scope-changed", revision: current.revision } as const;
      }
      if (current.revision !== base ||
          (offeredBase === null ? current.requiresBase || paired : offeredBase !== current.revision)) {
        return { status: "stale", revision: current.revision } as const;
      }

      const priorIds = seedRetention
        ? new Set<string>(JSON.parse(this.getDocuments(user)).documents.map((doc: { id: string }) => doc.id))
        : null;
      // Stock can unload an entry without deleting it. Keep this rule even
      // if the tablet later retries with an older companion.
      const preserveAbsent = paired || current.paired;
      const { deferred, observed } = this.mergeDocumentsLocked(user, incomingJson, deviceKey, preserveAbsent, paired && firstDelivery);
      const report = JSON.parse(incomingJson) as {
        documents?: { id?: unknown; lastOpened?: unknown }[];
        excludedInfo?: { id?: unknown; name?: unknown; type?: unknown; parent?: unknown }[];
      } | null;
      if (priorIds && Array.isArray(report?.documents)) {
        this.seedRetentionDocuments(user, report.documents.filter(
          (doc): doc is { id: string; lastOpened?: unknown } =>
            typeof doc?.id === "string" && !priorIds.has(doc.id) && (!preserveAbsent || observed.has(doc.id)),
        ), Date.now());
      }
      if (!firstDelivery && Array.isArray(report?.excludedInfo)) {
        const entries = report.excludedInfo.flatMap(entry =>
          typeof entry?.id === "string" && typeof entry.name === "string" ? [{
            id: entry.id,
            name: entry.name,
            ...(typeof entry.type === "string" ? { type: entry.type } : {}),
            ...(typeof entry.parent === "string" ? { parent: entry.parent } : {}),
          }] : [],
        );
        this.backfillExclusionInfo(user, entries);
        this.reconcileExcludedPresence(user, deviceKey, entries.map(entry => entry.id), preserveAbsent);
      }
      const revision = this.advanceDeviceInventory(user, token, offeredBase !== null, preserveAbsent);
      return { status: "committed", revision, deferred } as const;
    }).immediate();
  }

  private mergeDocumentsLocked(userId: string, incomingJson: string, deviceKey: string | null, preserveAbsent = false, firstDelivery = false) {
    type Doc = { id?: unknown; parent?: unknown; lastModified?: unknown; type?: unknown; pages?: unknown } & {
      [k: string]: unknown;
    };
    const parseManifest = (json: string): { documents?: unknown; nativeDeletedPages?: unknown; nativeBlankTemplates?: unknown; nativeMetadataEchoes?: unknown; nativeMetadataBases?: unknown; nativeMetadataSha256?: unknown; nativeNotebookContents?: unknown; nativeNotebookOrderEchoes?: unknown; excludedInfo?: unknown; pairedCreationInstalls?: unknown } => {
      try { return JSON.parse(json) ?? {}; }
      catch { return {}; }
    };
    const parseDocs = (documents: unknown): Doc[] => Array.isArray(documents) ? documents : [];
    const lm = (d: Doc): number => {
      const v = d.lastModified;
      const n = typeof v === "string" ? Number(v) : v;
      return typeof n === "number" && Number.isFinite(n) ? n : 0;
    };
    // entries can be ANY JSON (null, numbers, id-less junk) — never trust them
    const isDoc = (d: unknown): d is Doc & { id: string } =>
      typeof d === "object" &&
      d !== null &&
      typeof (d as Doc).id === "string" &&
      ((d as Doc).id as string).length > 0;
    const report = parseManifest(incomingJson);
    const candidates = parseDocs(report.documents).filter(isDoc);
    const stored = parseDocs(parseManifest(this.getDocuments(userId)).documents).filter(isDoc);
    const priorReports = deviceKey ? this.deviceReports(userId, deviceKey) : undefined;
    // Protect live offers under the same transaction as the inventory write.
    // A native document can appear with the same ID before the companion sees
    // the offer and records the collision locally.
    const installs = new Set(Array.isArray(report.pairedCreationInstalls) ? report.pairedCreationInstalls : []);
    const waitingForInstall = firstDelivery ? this.catalogueExclusions([...stored, ...candidates], new Set(
      stored.filter(d => d.create === true && !priorReports?.has(d.id) && !installs.has(d.id)).map(d => d.id),
    )) : undefined;
    const incoming = waitingForInstall?.size ? candidates.filter(d => !waitingForInstall.has(d.id)) : candidates;
    const metadataProofs = preserveAbsent && report.nativeMetadataSha256 && typeof report.nativeMetadataSha256 === "object"
      ? new Map(Object.entries(report.nativeMetadataSha256)) : new Map<string, unknown>();
    const contentProofs = preserveAbsent && report.nativeNotebookContents && typeof report.nativeNotebookContents === "object"
      ? new Map(Object.entries(report.nativeNotebookContents)) : new Map<string, unknown>();
    const orderEchoes = preserveAbsent && report.nativeNotebookOrderEchoes && typeof report.nativeNotebookOrderEchoes === "object"
      ? new Map(Object.entries(report.nativeNotebookOrderEchoes)) : new Map<string, unknown>();
    const reportedNotebookOrders = new Map<string, string[] | null>();
    const deletedSidecar = !firstDelivery && deviceKey && report.nativeDeletedPages && typeof report.nativeDeletedPages === "object"
      ? new Map(Object.entries(report.nativeDeletedPages)) : new Map<string, unknown>();
    const echoes = deviceKey && report.nativeMetadataEchoes && typeof report.nativeMetadataEchoes === "object"
      ? new Map(Object.entries(report.nativeMetadataEchoes)) : new Map<string, unknown>();
    const bases = deviceKey && report.nativeMetadataBases && typeof report.nativeMetadataBases === "object"
      ? new Map(Object.entries(report.nativeMetadataBases)) : new Map<string, unknown>();
    const blankTemplates = deviceKey && report.nativeBlankTemplates && typeof report.nativeBlankTemplates === "object"
      ? new Map(Object.entries(report.nativeBlankTemplates)) : new Map<string, unknown>();
    // A returning notebook can have a deliberately absent ordinary manifest.
    const priorExcluded = deviceKey ? new Map(this.db.query<{ doc: string; verified_ancestry: number }, [string, string]>(
      "SELECT doc, verified_ancestry FROM device_excluded_present WHERE user_id=? AND device=?",
    ).all(userId, deviceKey).map(row => [row.doc, row.verified_ancestry])) : undefined;
    const retired = new Map(Object.entries(JSON.parse(
      this.db.query<{ retired: string }, [string]>(
        "SELECT retired_notebook_pages AS retired FROM documents WHERE user_id=?",
      ).get(userId)?.retired ?? "{}",
    ) as Record<string, string[]>));
    let retiredChanged = false;
    const reportedMetadata = new Map<string, DeviceMetadataReport>();
    const reportedCatalogues = new Map<string, string[]>();

    // #80: per-field LWW for name and parent, so a web MOVE can never clobber
    // a concurrent tablet RENAME (and vice versa). Each doc may carry
    // `fieldStamps: { name?, parent? }`:
    //  - a writer WITH fieldStamps claims ONLY the listed fields at those
    //    stamps (the web's moveDoc stamps just `parent`) — unlisted fields
    //    claim nothing, so carried-through values can't win;
    //  - a writer WITHOUT them (the daemon; legacy clients) claims both at
    //    its whole-doc lastModified, matching the device's single-stamp
    //    model. Unversioned metadata follows the whole-doc winner, while
    //    notebook membership compares the device's own previous report. The
    //    stored document records merged stamps for the next round.
    type Stamps = { name?: number; parent?: number };
    const stampsOf = (d: Doc): Stamps | null => {
      const fs = (d as { fieldStamps?: unknown }).fieldStamps;
      if (typeof fs !== "object" || fs === null) return null;
      const pick = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
      const s = fs as { name?: unknown; parent?: unknown };
      const stamps: Stamps = {};
      for (const field of ["name", "parent"] as const) {
        const stamp = pick(s[field]);
        if (stamp !== undefined) stamps[field] = stamp;
      }
      return stamps;
    };
    const held = (d: Doc, f: "name" | "parent"): number => {
      // what the STORED doc defends a field with: its recorded stamp, or its
      // whole-doc lastModified for pre-#80 rows
      const s = stampsOf(d);
      return s?.[f] ?? lm(d);
    };
    const repairParent = (doc: Doc, parent: string): void => {
      if (doc.parent === parent) return;
      const stamp = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(held(doc, "parent")) + 1));
      doc.fieldStamps = { ...(doc.fieldStamps as Stamps | undefined), parent: stamp };
      doc.parent = parent;
    };
    type PageEnt = { id?: unknown; template?: unknown; name?: unknown };
    const pagesOf = (d: Doc): Map<string, PageEnt> => {
      const pages = new Map<string, PageEnt>();
      if (Array.isArray(d.pages)) {
        for (const page of d.pages as PageEnt[]) {
          if (page && typeof page.id === "string") pages.set(page.id, page);
        }
      }
      return pages;
    };
    const mergeDoc = (id: string, prev: Doc, next: Doc, reported: string[] | null, nativeDeletes: ReadonlySet<string>): Doc => {
      // whole-doc winner supplies everything except the per-field registers
      const nextWins = lm(next) >= lm(prev);
      const out: Doc = nextWins && !firstDelivery ? { ...next } : { ...prev };
      const stamps: Stamps = {};
      const explicit = stampsOf(next);
      const previousReport = priorReports?.get(id)?.metadata;
      const echo = echoes.get(id);
      const base = bases.get(id);
      for (const f of ["name", "parent"] as const) {
        // A page edit advances the tablet's whole-document clock. It can
        // carry an old folder or title through several uploads and restarts.
        let nextClaim = explicit?.[f];
        if (explicit === null && typeof next[f] === "string" && next[f] !== prev[f]) {
          const currentReport = !previousReport || lm(next) >= previousReport.lastModified;
          const changed = previousReport?.[f] !== undefined ? next[f] !== previousReport[f]
            : !deviceKey || stampsOf(prev)?.[f] === undefined || (f === "parent" && priorExcluded?.has(id));
          // The relay can move A→B→C before this tablet reports applying B.
          // A newer page timestamp gives that intermediate folder no authority.
          const applied = echo && typeof echo === "object" ? (echo as Stamps)[f] : undefined;
          // If the two replicas have already diverged on this field, a
          // bare inventory cannot identify which folder change happened last.
          // Keep the committed register until the tablet has observed it.
          const commonBase = previousReport?.[f] === undefined || previousReport[f] === prev[f];
          const from = base && typeof base === "object" ? (base as Record<string, unknown>)[f] : undefined;
          const priorStamp = held(prev, f);
          if (Array.isArray(from) && from.length === 2 && from[0] === prev[f] &&
              Number.isSafeInteger(from[1]) && from[1] === priorStamp && priorStamp < Number.MAX_SAFE_INTEGER) {
            // The tablet applied this exact folder or title, then changed it
            // again before its inventory tick. Its wall clock can lag the relay.
            nextClaim = Math.max(lm(next), priorStamp + 1);
          } else if (!Array.isArray(from) && currentReport && commonBase && changed &&
              !(typeof applied === "number" && Number.isSafeInteger(applied) && applied >= 0)) {
            nextClaim = lm(next);
          }
        }
        const prevHeld = held(prev, f);
        if (nextClaim !== undefined && nextClaim >= prevHeld) {
          out[f] = next[f];
          stamps[f] = Math.max(nextClaim, prevHeld);
        } else {
          out[f] = prev[f];
          stamps[f] = prevHeld;
        }
      }
      if (firstDelivery) {
        out.parent = prev.parent;
        stamps.parent = held(prev, "parent");
        out.fieldStamps = { ...prev.fieldStamps as Record<string, unknown> | undefined, ...stamps };
        out.lastModified = Math.max(lm(prev), lm(next));
        return out;
      }
      // A page edit can carry a template the tablet has not refreshed yet.
      const rawStamps = (d: Doc): Record<string, unknown> =>
        ((d as { fieldStamps?: unknown }).fieldStamps ?? {}) as Record<string, unknown>;
      const tplStamp = (d: Doc, pid: string): number | undefined => {
        const v = rawStamps(d)[`t:${pid}`];
        return typeof v === "number" && Number.isFinite(v) ? v : undefined;
      };
      const prevPages = pagesOf(prev);
      const nextPages = pagesOf(next);
      const previouslyRetired = retired.get(id);
      // A missing .content is reported as an empty notebook by old daemons.
      // Let a later valid PDF/EPUB repair that placeholder; do not guess
      // notebook membership without any positive notebook evidence.
      const knownNotebook = (prev.type === "notebook" && next.type === "notebook") || !!previouslyRetired?.length;
      const current = notebookPageIds(prev) ?? (knownNotebook ? [] : null);
      if (current) {
        const deleted = new Set(previouslyRetired);
        // Session/API clients can still submit an explicit, newer catalogue
        // for this supplied doc (legacy PUT contract). Unlike tablet reports,
        // that is not a partial local observation, but it cannot retire or
        // restore a natively retired page, or erase the last live page.
        const requested = !deviceKey && nextWins
          ? notebookPageIds(next)?.filter(pid => !deleted.has(pid)) : undefined;
        const previousOrder = previousReport?.notebookOrder;
        const agreed = previousOrder?.agreed;
        const exactOrder = reported && pairedContentDigest(contentProofs.get(id));
        const installedOffer = exactOrder && previousOrder?.offers?.some(offer =>
          offer.etag === orderEchoes.get(id) && samePageOrder(offer.order, reported));
        const divergentOrder = !!reported && (installedOffer || (agreed
          ? !samePageOrder(current, agreed) && !samePageOrder(reported, agreed)
          : !!exactOrder && !samePageOrder(current, reported)));
        const nativeOrder = installedOffer && reported
          ? reported.filter(page => current.includes(page) || agreed?.includes(page)) : reported;
        const catalogue = requested?.length
          ? requested
          : mergeNotebookCatalogue(current, nativeOrder, priorReports?.get(id)?.pages, deleted, nativeDeletes, divergentOrder);
        const preferred = nextWins ? nextPages : prevPages;
        out.type = "notebook";
        out.pages = catalogue.map(pid => ({ ...(preferred.get(pid) ?? prevPages.get(pid) ?? nextPages.get(pid)) }));
        const live = new Set(catalogue);
        for (const field of ["coverPage", "lastOpenedPage"]) {
          if (typeof out[field] === "string" && !live.has(out[field])) delete out[field];
        }
        if (deleted.size > (previouslyRetired?.length ?? 0)) {
          retired.set(id, [...deleted]);
          retiredChanged = true;
        }
      }
      const basePages = pagesOf(out);
      const allStamps = stamps as unknown as Record<string, number>;
      for (const [pid, basePage] of basePages) {
        // Page labels are Weft metadata. Device catalogues carry no labels.
        const name = prevPages.get(pid)?.name;
        if (typeof name === "string") basePage.name = name;
        const pv = prevPages.get(pid)?.template;
        const nv = nextPages.get(pid)?.template;
        const field = `t:${pid}`;
        const prevStamp = tplStamp(prev, pid);
        const prevHeld = prevStamp ?? lm(prev);
        let nextClaim = explicit === null ? undefined : tplStamp(next, pid);
        if (explicit === null && typeof nv === "string" && nv && nv !== pv) {
          const prior = previousReport?.templates?.[field];
          const applied = echo && typeof echo === "object" ? (echo as Record<string, unknown>)[field] : undefined;
          const from = base && typeof base === "object" ? (base as Record<string, unknown>)[field] : undefined;
          if (!deviceKey) {
            nextClaim = lm(next);
          } else if (Array.isArray(from) && from.length === 2 && from[0] === pv
              && from[1] === prevStamp && Number.isSafeInteger(prevStamp)) {
            const stamp = Math.max(lm(next), prevHeld + 1);
            if (Number.isSafeInteger(stamp)) nextClaim = stamp;
          } else if (!Array.isArray(from) && !Number.isSafeInteger(applied)
              && lm(next) >= (previousReport?.lastModified ?? 0)
              && (prior === undefined ? prevStamp === undefined : prior === pv)) {
            const stamp = prior === undefined ? lm(next) : Math.max(lm(next), prevHeld + 1);
            if (Number.isSafeInteger(stamp)) nextClaim = stamp;
          }
        }
        if (nextClaim !== undefined && nextClaim >= prevHeld && nv !== undefined) {
          basePage.template = nv;
          allStamps[field] = Math.max(nextClaim, prevHeld);
        } else if (pv !== undefined) {
          basePage.template = pv;
          allStamps[field] = prevHeld;
        } else if (prevPages.has(pid)) {
          delete basePage.template;
        }
      }
      (out as { fieldStamps?: Stamps }).fieldStamps = stamps;
      // the merged doc's lastModified is the max both sides saw, so the
      // daemon's device-ward apply (per-doc, single stamp) always fires
      out.lastModified = Math.max(lm(prev), lm(next));
      return out;
    };

    const merged = new Map<string, Doc>();
    for (const d of stored) {
      if (isDoc(d)) merged.set(d.id, d);
    }
    const connected = new Set<string>();
    const pendingFolders = new Map<string, Doc>();
    if (preserveAbsent) {
      const children = new Map<string, (typeof incoming)[number][]>();
      const queue: typeof incoming = [];
      for (const doc of incoming) {
        if (typeof doc.parent !== "string" || doc.deleted === true) continue;
        const parent = merged.get(doc.parent);
        if (doc.parent === "" || (parent?.type === "folder" && parent.deleted !== true)) {
          queue.push(doc);
        } else {
          const siblings = children.get(doc.parent) ?? [];
          siblings.push(doc);
          children.set(doc.parent, siblings);
        }
      }
      // An unseen parent can arrive in a later stock download. Defer its
      // subtree before recording any report, so the same move can retry.
      for (const doc of queue) {
        if (connected.has(doc.id)) continue;
        connected.add(doc.id);
        if (doc.type === "folder" && merged.get(doc.id)?.deleted !== true) {
          pendingFolders.set(doc.id, doc);
          for (const child of children.get(doc.id) ?? []) queue.push(child);
        }
      }
    }
    let deferred = incoming.length < candidates.length || (preserveAbsent && connected.size !== incoming.length);
    const canPlace = (id: string, destination: unknown): boolean => {
      const seen = new Set([id]);
      let parent = destination;
      while (typeof parent === "string" && parent !== "" && !seen.has(parent)) {
        const folder = merged.get(parent) ?? pendingFolders.get(parent);
        if (folder?.type !== "folder" || folder.deleted === true) return false;
        seen.add(parent);
        parent = folder.parent;
      }
      return parent === "";
    };
    const importedPdfs = new Map(this.db.query<{ doc: string; pdf_sha256: string; pdf_pages: number }, [string]>(
      "SELECT doc,pdf_sha256,pdf_pages FROM document_imports WHERE user_id=? AND pdf_sha256 IS NOT NULL",
    ).all(userId).map(record => [record.doc, record]));
    const excludedIds = new Set(this.getSyncExclusions(userId));
    const previouslyExcluded = deviceKey
      ? this.catalogueExclusions(stored, new Set(excludedIds))
      : new Set<string>();
    const pairedExclusions = preserveAbsent && excludedIds.size
      ? this.catalogueExclusions([...stored, ...incoming], new Set(excludedIds))
      : undefined;
    const incomingIds = new Set<string>();
    for (const d of incoming) {
      if (preserveAbsent && !connected.has(d.id)) continue;
      if (pairedExclusions?.has(d.id)) continue;
      const prev = merged.get(d.id);
      if (preserveAbsent && !prev && !canPlace(d.id, d.parent)) {
        deferred = true;
        continue;
      }
      incomingIds.add(d.id);
      if (deviceKey) {
        const blanks = blankTemplates.get(d.id);
        if (Array.isArray(blanks)) {
          const pages = pagesOf(d);
          for (const id of blanks) {
            const page = typeof id === "string" ? pages.get(id) : undefined;
            if (page && page.template === undefined) page.template = "Blank";
          }
        }
        const prior = priorReports?.get(d.id)?.metadata;
        const lastModified = lm(d);
        const templates = firstDelivery ? prior?.templates ?? {} : Object.fromEntries([...pagesOf(d)].flatMap(([page, value]) =>
          typeof value.template === "string" && value.template
            ? [[`t:${page}`, value.template] as const] : []));
        reportedMetadata.set(d.id, prior && lastModified < prior.lastModified ? { ...prior } : {
          name: typeof d.name === "string" ? d.name : prior?.name,
          parent: typeof d.parent === "string" ? d.parent : prior?.parent,
          ...(Object.keys(templates).length ? { templates } : {}),
          ...(prior?.agreedParent && { agreedParent: { parent: prior.agreedParent.parent } }),
          ...(prior?.parentOffers && { parentOffers: prior.parentOffers }),
          ...(firstDelivery && prior?.notebookOrder && { notebookOrder: prior.notebookOrder }),
          lastModified,
        });
        if (!firstDelivery) {
          const order = pairedNotebookOrder(d);
          reportedNotebookOrders.set(d.id, reportedNotebookOrders.has(d.id) ? null : order);
        }
      }
      const catalogue = deviceKey && (!firstDelivery || !prev) ? notebookPageIds(d) : null;
      const deletedIds = deletedSidecar.get(d.id);
      const nativeDeletes = new Set(catalogue && Array.isArray(deletedIds)
        ? deletedIds.filter((id): id is string => typeof id === "string" && id !== "")
        : []);
      const prior = priorReports?.get(d.id)?.pages;
      if (prev) {
        // The editor and stock may install different revisions of the same
        // offer. Their first report confirms presence without claiming fields.
        const firstPlacement = firstDelivery && prev.create === true && !priorReports?.has(d.id);
        const result = firstPlacement ? prev : mergeDoc(d.id, prev, d, catalogue, nativeDeletes);
        const invalidMove = preserveAbsent && prev.parent !== result.parent && !canPlace(d.id, result.parent);
        if (invalidMove) {
          deferred = true;
          // The same move may be valid once the missing detach arrives.
          reportedMetadata.get(d.id)!.parent = priorReports?.get(d.id)?.metadata?.parent;
        }
        if (invalidMove || (previouslyExcluded.has(d.id) && !priorExcluded?.get(d.id) && prev.parent !== result.parent)) {
          // A sibling's stale location cannot lift an exclusion fence, even
          // when it also reports an unrelated edit with a newer clock.
          result.parent = prev.parent;
          (result.fieldStamps as Stamps).parent = held(prev, "parent");
        }
        merged.set(d.id, result);
      } else {
        // An excluded/unlisted notebook can reappear. Do not infer a
        // restoration of retired pages just because a stale device has them.
        const retiredPages = new Set(retired.get(d.id));
        if (retiredPages.size) {
          if (!notebookPageIds(d)) continue;
          d.pages = (d.pages as { id: string }[]).filter(p => !retiredPages.has(p.id));
          if (!(d.pages as unknown[]).length) continue;
        }
        merged.set(d.id, d);
      }
      // A tablet inventory does not echo web-creation provenance. Only the
      // relay's durable import receipt authorizes installation on a new device.
      const result = merged.get(d.id);
      if (result) {
        const imported = importedPdfs.get(d.id);
        if (imported) {
          result.create = true;
          result.importedPdfSha256 = imported.pdf_sha256;
          result.importedPdfPageCount = imported.pdf_pages;
        } else {
          delete result.importedPdfSha256;
          delete result.importedPdfPageCount;
        }
      }
      if (catalogue) {
        // Missing/unaccepted removals must not forget what this tablet saw.
        // In particular, a safe-last-page refusal is retryable once the
        // same tablet reports a valid replacement along with its tombstone.
        const committed = new Set(retired.get(d.id));
        const accepted = new Set([...nativeDeletes].filter(id => committed.has(id)));
        reportedCatalogues.set(d.id, mergeNotebookCatalogue(prior ?? [], catalogue, prior, new Set(), accepted));
      } else if (prior) {
        reportedCatalogues.set(d.id, prior);
      }
    }
    const excludedAncestors = new Map<string, string>();
    const excludedReports = new Map<string, { parent: string; type?: unknown }>();
    if (deviceKey && !firstDelivery) {
      const sidecar = report.excludedInfo;
      const seen = new Set<string>();
      for (const entry of Array.isArray(sidecar) ? sidecar : []) {
        if (!isDoc(entry) || incomingIds.has(entry.id) || typeof entry.name !== "string" ||
            typeof entry.parent !== "string" || entry.parent === entry.id || entry.parent === "trash") continue;
        if (seen.has(entry.id)) excludedReports.delete(entry.id);
        else excludedReports.set(entry.id, { parent: entry.parent, type: entry.type });
        seen.add(entry.id);
      }
    }
    if (excludedIds.size) {
      // Keep both the relay's known ancestry and the tablet's reported
      // excluded ancestry until this transaction has established visibility.
      const children = new Map<string, string[]>();
      const link = (id: string, parent: unknown) => {
        if (typeof parent !== "string" || !parent || parent === "trash") return;
        const siblings = children.get(parent);
        if (siblings) siblings.push(id);
        else children.set(parent, [id]);
      };
      for (const [id, doc] of merged) link(id, doc.parent);
      for (const [id, { parent }] of excludedReports) {
        if ((excludedReports.get(parent) ?? merged.get(parent))?.type === "folder" || excludedIds.has(parent)) {
          link(id, parent);
        }
      }
      const pending = [...excludedIds];
      for (const id of pending) excludedAncestors.set(id, id);
      for (let i = 0; i < pending.length; i++) {
        const id = pending[i]!;
        for (const child of children.get(id) ?? []) {
          if (excludedAncestors.has(child)) continue;
          excludedAncestors.set(child, excludedAncestors.get(id)!);
          pending.push(child);
        }
      }
      for (const [id, { parent }] of excludedReports) {
        const doc = merged.get(id);
        const boundary = excludedAncestors.get(parent);
        if (!doc || !boundary || !excludedAncestors.has(id)) continue;
        // An omitted intermediate may exist only on the tablet. Attach to
        // the known exclusion boundary without importing the private row.
        const destination = merged.get(parent)?.type === "folder" ? parent : boundary;
        if (preserveAbsent && !canPlace(id, destination)) {
          deferred = true;
          continue;
        }
        repairParent(doc, destination);
        this.db.run(
          `INSERT INTO device_excluded_present(user_id, device, doc, verified_ancestry) VALUES (?,?,?,1)
           ON CONFLICT(user_id, device, doc) DO UPDATE SET verified_ancestry=1`,
          [userId, deviceKey, id],
        );
      }
    }
    if (deviceKey && incoming.length > 0) {
      // MULTI-TABLET deletion authority: a device may only delete docs it
      // previously REPORTED having (its persisted manifest). The old reading
      // ("absent from my tree = deleted on the tablet") was only sound with
      // exactly one tablet - a second tablet's first push would have wiped
      // every doc the first one made. Deletions become TOMBSTONES
      // (deleted:true, LWW-stamped) instead of row removals, so they
      // propagate to sibling tablets (daemon moves the doc to trash) and a
      // stale sibling pushing an old copy cannot resurrect them (mergeDoc's
      // whole-doc LWW keeps the newer tombstone). The EMPTY-push guard
      // stays: never wipe the library from one malformed PUT.
      //
      // First push from a device with no manifest deletes NOTHING (it never
      // reported anything) - this also covers the upgrade from the
      // pre-manifest schema: one missed deletion window, then normal.
      //
      // create:true docs stay protected as before: web-created, not yet
      // materialized on this tablet, absent by definition.
      const manifest = preserveAbsent ? undefined : this.deviceManifest(userId, deviceKey);
      // NO upgrade seeding (re-audit panel): seeding a fresh manifest from
      // the full cloud tree let the FIRST post-upgrade push (the daemon's
      // startup push runs before any pull materializes sibling docs)
      // tombstone another tablet's documents. A device with no manifest
      // deletes nothing, period. The cost: a doc deleted on-tablet during
      // the upgrade window lingers in the cloud - visibly, where the user
      // can remove it - and it can never re-materialize on the tablet
      // because the create annotation requires the doc to be backed by
      // SOME device manifest or an explicit web create.
      // EXCLUDED docs are also absent from the daemon's push (it filters
      // them), but exclusion means "keep off the cloud", NEVER "deleted":
      // tombstoning one would propagate a TRASH to the tablet that still
      // has it. Excluded absences drop the cloud row (the old hide
      // behavior); only non-excluded absences are real deletions.
      if (manifest) for (const [id, doc] of merged) {
        // A valid identity sidecar describes a present, filtered item.
        if (incomingIds.has(id) || excludedReports.has(id)) continue;
        // Imported PDFs retain create for sibling tablets even after the
        // first tablet acknowledges installation. Its later deletion is real.
        if (doc.create === true && !importedPdfs.has(id)) continue;
        if ((doc as { deleted?: unknown }).deleted === true) continue;
        if (!manifest.has(id)) continue;
        if (excludedAncestors.has(id)) {
          // Keep folder edges for children held by another device. The
          // filtered catalogue still hides this entire subtree.
          if (doc.type !== "folder") merged.delete(id);
          continue;
        }
        (doc as { deleted?: boolean }).deleted = true;
        doc.lastModified = Math.max(Date.now(), lm(doc) + 1);
      }
    }

    // Correct only the document with the broken parent edge. Its surviving
    // children still belong to it, even when they precede it in the catalogue.
    for (const doc of merged.values()) {
      if (typeof doc.parent !== "string" || doc.parent === "" || doc.parent === "trash") continue;
      const parent = merged.get(doc.parent);
      if (!parent || parent.deleted === true || parent.type !== "folder") {
        repairParent(doc, excludedAncestors.get(doc.parent) ?? "");
      }
    }
    const visited = new Set<string>();
    for (const start of merged.keys()) {
      const path = new Map<string, number>();
      for (let id: string | undefined = start; id && id !== "trash" && !visited.has(id); ) {
        const doc = merged.get(id);
        if (!doc) break;
        const first = path.get(id);
        if (first !== undefined) {
          const cycle = [...path.keys()].slice(first).sort();
          // Break one edge deterministically. If a cycle included an
          // excluded folder, leave its descendants attached to that folder.
          const root = cycle.find(id => excludedIds.has(id)) ?? cycle[0]!;
          repairParent(merged.get(root)!, "");
          break;
        }
        path.set(id, path.size);
        id = typeof doc.parent === "string" ? doc.parent : undefined;
      }
      for (const id of path.keys()) visited.add(id);
    }

    if (deviceKey && incoming.length > 0) {
      for (const [id, order] of reportedNotebookOrders) {
        const metadata = reportedMetadata.get(id)!;
        const prior = priorReports?.get(id)?.metadata?.notebookOrder;
        const sha256 = contentProofs.get(id);
        const final = merged.get(id);
        if (final?.type !== "notebook") {
          delete metadata.notebookOrder;
          continue;
        }
        if (!prior && (!order || !pairedContentDigest(sha256))) continue;
        const basis: NonNullable<DeviceMetadataReport["notebookOrder"]> = {
          ...(prior?.agreed && { agreed: prior.agreed }),
          ...(prior?.offers && { offers: prior.offers }),
        };
        metadata.notebookOrder = basis;
        if (!order || !pairedContentDigest(sha256)) continue;
        basis.observed = order;
        const canonical = pairedNotebookOrder(final);
        const echo = orderEchoes.get(id);
        if ((canonical && samePageOrder(canonical, order)) ||
            (prior?.agreed && samePageOrder(prior.agreed, order)) ||
            prior?.offers?.some(offer => offer.etag === echo && samePageOrder(offer.order, order))) {
          basis.agreed = order;
          basis.sha256 = sha256;
          if (!prior?.agreed || !samePageOrder(prior.agreed, order)) delete basis.offers;
        }
      }
      for (const doc of incoming) {
        const metadata = reportedMetadata.get(doc.id);
        const sha256 = metadataProofs.get(doc.id);
        if (!metadata || metadata.lastModified !== lm(doc) || typeof doc.parent !== "string" ||
            metadata.parent !== doc.parent || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) continue;
        // Only agreement established against the final catalogue can allow a
        // later relay move. A merely observed losing native move cannot.
        const prior = priorReports?.get(doc.id)?.metadata;
        const echo = echoes.get(doc.id) as { parent?: unknown } | undefined;
        const applied = prior?.parentOffers?.some(offer => offer.stamp === echo?.parent &&
          offer.source === prior.agreedParent?.parent && offer.destination === doc.parent);
        if (merged.get(doc.id)?.parent === doc.parent || prior?.agreedParent?.parent === doc.parent || applied) {
          metadata.agreedParent = { parent: doc.parent, sha256 };
          if (doc.parent !== prior?.agreedParent?.parent) delete metadata.parentOffers;
        }
      }
      this.putDeviceManifest(userId, deviceKey, [...incomingIds], reportedCatalogues, reportedMetadata, preserveAbsent);
    }
    const json = JSON.stringify({ documents: [...merged.values()] });
    this.putDocuments(userId, json);
    if (retiredChanged) {
      this.db.run("UPDATE documents SET retired_notebook_pages=? WHERE user_id=?",
        [JSON.stringify(Object.fromEntries(retired)), userId]);
    }
    return { json, deferred, observed: incomingIds };
  }

  private deviceReports(userId: string, deviceKey: string) {
    const rows = this.db.query<{ doc: string; page_catalogue: string | null; reported_metadata: string | null }, [string, string]>(
      "SELECT doc, page_catalogue, reported_metadata FROM device_doc_manifests WHERE user_id=? AND device=?",
    ).all(userId, deviceKey);
    return new Map(rows.map(row => [row.doc, {
      pages: row.page_catalogue ? JSON.parse(row.page_catalogue) as string[] : undefined,
      metadata: row.reported_metadata ? JSON.parse(row.reported_metadata) as DeviceMetadataReport : undefined,
    }]));
  }

  pairedCatalogueMoves(user: string, token: string, deviceKey: string, base: string | null, scope: string | null) {
    return this.db.transaction(() => {
      const inventory = this.deviceInventoryState(user, token);
      if (!inventory?.paired || inventory.revision !== base || scope !== this.syncExclusionsRevision(user) ||
          this.isAccountFenced(user)) return null;
      const list = JSON.parse(this.getDocuments(user)).documents as (DocumentInfo & {
        deleted?: boolean; fieldStamps?: { parent?: number };
      })[];
      const excluded = this.catalogueExclusions(list, new Set(this.getSyncExclusions(user)));
      const reports = this.deviceReports(user, deviceKey);
      const liveFolders = new Set(list.filter(doc => doc.type === "folder" && !doc.deleted && !excluded.has(doc.id)).map(doc => doc.id));
      return list.flatMap(doc => {
        const observed = reports.get(doc.id)?.metadata;
        const source = observed?.agreedParent;
        const destination = doc.parent;
        const stamp = doc.fieldStamps?.parent;
        if (!observed || !source?.sha256 || source.parent !== observed.parent || source.parent === destination ||
            doc.deleted || excluded.has(doc.id) || excluded.has(source.parent) ||
            (destination !== "" && !liveFolders.has(destination)) || typeof stamp !== "number" || !Number.isSafeInteger(stamp)) return [];
        const offers = observed.parentOffers ??= [];
        if (!offers.some(offer => offer.stamp === stamp && offer.source === source.parent && offer.destination === destination)) {
          // Acknowledgements can arrive after a second browser move. Keep
          // recent offers so a delayed tablet cannot block new moves.
          if (offers.length === 32) offers.shift();
          offers.push({ source: source.parent, destination, stamp });
          this.db.run("UPDATE device_doc_manifests SET reported_metadata=? WHERE user_id=? AND device=? AND doc=?",
            [JSON.stringify(observed), user, deviceKey, doc.id]);
        }
        return [{ doc: doc.id, source: source.parent, destination, sourceSha256: source.sha256, stamp }];
      });
    }).immediate();
  }

  private pairedDocumentPage(user: string, doc: string, id: string) {
    const recovered = this.readRecoveryPage(user, doc, id, null, null,
      { omitNativeBytes: true, verifyNativeAssets: true, checkOverlayInk: true })?.body;
    // A missing native revision is not evidence of a blank page.
    if (!recovered?.nativeOverlayRefsVerified || recovered.missingAssets.length) return null;
    return { id, sha256: recovered.nativeSha256, assets: recovered.assets };
  }

  readPairedPageLists(user: string, token: string, deviceKey: string, base: string | null,
    scope: string | null, expected: string | null, docId?: string,
  ) {
    return this.db.transaction(() => {
      const inventory = this.deviceInventoryState(user, token);
      if (!inventory?.paired || inventory.revision !== base || scope !== this.syncExclusionsRevision(user) ||
          this.isAccountFenced(user)) return { status: "stale" } as const;
      const row = this.db.query<{ json: string; retired: string }, [string]>(
        "SELECT json, retired_notebook_pages AS retired FROM documents WHERE user_id=?",
      ).get(user);
      const catalogue = nativeOriginCatalogue(row?.json ?? "");
      const excluded = this.catalogueExclusions([...catalogue.values()].filter(entry => entry !== null),
        new Set(this.getSyncExclusions(user)));
      const unavailable = this.retentionStates(user);
      const reports = this.deviceReports(user, deviceKey);
      const retired = JSON.parse(row?.retired ?? "{}") as Record<string, string[]>;
      const candidate = (id: string) => {
        const document = catalogue.get(id);
        const metadata = reports.get(id)?.metadata;
        const basis = metadata?.notebookOrder;
        if (!document || !metadata || !basis?.agreed || !basis.observed || !basis.sha256 ||
            !samePageOrder(basis.agreed, basis.observed) ||
            pairedCatalogueDepth(catalogue, id, excluded, unavailable) === null) return null;
        const order = pairedNotebookOrder(document);
        if (!order || samePageOrder(basis.agreed, order)) return null;
        const target = new Set(order);
        if (basis.agreed.some(page => !target.has(page)) || retired[id]?.some(page => target.has(page))) return null;
        return { document, metadata, basis, order, previous: basis.agreed, previousSha256: basis.sha256 };
      };
      if (docId === undefined) {
        return { status: "listed", documents: [...reports.keys()].filter(id => candidate(id)) } as const;
      }
      const offer = candidate(docId);
      if (!offer) return { status: "absent" } as const;
      const existing = new Set(offer.previous);
      const pages = [];
      for (const { id, template } of offer.document.pages) {
        if (existing.has(id)) continue;
        const payload = this.pairedDocumentPage(user, docId, id);
        if (!payload) return { status: "unsupported" } as const;
        pages.push({ ...payload, ...(typeof template === "string" && template && { template }) });
      }
      const body = JSON.stringify({
        doc: docId, previous: offer.previous, previousSha256: offer.previousSha256, order: offer.order, pages,
      });
      const etag = `"${sha256hex(Buffer.from(body))}"`;
      if (expected !== null && expected !== etag) return { status: "changed" } as const;
      const issued = offer.basis.offers ??= [];
      if (!issued.some(offer => offer.etag === etag)) {
        if (issued.length === 32) issued.shift();
        issued.push({ etag, order: offer.order });
        this.db.run("UPDATE device_doc_manifests SET reported_metadata=? WHERE user_id=? AND device=? AND doc=?",
          [JSON.stringify(offer.metadata), user, deviceKey, docId]);
      }
      return { status: "ready", body, etag } as const;
    }).immediate();
  }

  readPairedCreations(user: string, token: string, deviceKey: string, base: string | null, scope: string | null, docId?: string, firstDelivery = false, bootstrap = false) {
    return this.db.transaction(() => {
      const inventory = this.deviceInventoryState(user, token);
      if (!inventory || (!inventory.paired && !firstDelivery) || inventory.revision !== base || scope !== this.syncExclusionsRevision(user) ||
          this.isAccountFenced(user)) return { status: "stale" } as const;
      const row = this.db.query<{ json: string; retired: string }, [string]>(
        "SELECT json, retired_notebook_pages AS retired FROM documents WHERE user_id=?",
      ).get(user);
      const catalogue = nativeOriginCatalogue(row?.json ?? "");
      const documents = [...catalogue.values()].filter(entry => entry !== null);
      const excluded = this.catalogueExclusions(documents, new Set(this.getSyncExclusions(user)));
      const known = this.deviceManifest(user, deviceKey);
      const unavailable = this.retentionStates(user);
      const candidate = (id: string) => {
        const document = catalogue.get(id) as (NativeOriginCatalogueEntry & {
          create?: boolean; pdfPageMapVerified?: boolean; importedPdfSha256?: string; importedPdfPageCount?: number;
          pages: { id: string; deleted?: boolean; fileIndex?: number }[];
        }) | null | undefined;
        if (!document || known.has(id) || (firstDelivery && document.create !== true)) return null;
        const chain = pairedCatalogueChain(catalogue, id, excluded, unavailable);
        if (!chain) return null;
        const level = chain.length;
        const ancestors = chain.slice(1);
        if (document.type === "folder" || document.type === "notebook") return { document, level, ancestors };
        if (document.type !== "pdf" || document.pdfPageMapVerified !== true) return null;
        const imported = this.importedPdf(user, id);
        const source = this.getFileRef(user, id);
        const recorded = this.sourceRow(user, id);
        if (!imported || !source || source.mime !== "application/pdf" || source.size <= 0 ||
            source.size !== recorded?.size ||
            !/^[a-f0-9]{64}$/.test(imported.pdf_sha256) || source.etag !== imported.pdf_sha256 ||
            document.importedPdfSha256 !== imported.pdf_sha256 || document.importedPdfPageCount !== imported.pdf_pages) return null;
        return { document, level, ancestors, source: { sha256: imported.pdf_sha256, size: source.size } };
      };
      if (docId === undefined) {
        const ready = documents.map(({ id }) => candidate(id)).filter(entry => entry !== null);
        ready.sort((a, b) => a.level - b.level);
        // Include excluded and unavailable identities in the activation
        // census without handing the tablet their UUIDs or catalogue names.
        const knownDigests = bootstrap
          ? [...catalogue.keys()].map(id => sha256hex(Buffer.from(`${deviceKey}:${id}`)))
          : undefined;
        return { status: "listed", documents: ready.map(({ document }) => document.id), knownDigests } as const;
      }
      const selected = candidate(docId);
      if (!selected) return { status: "absent" } as const;
      const pages: { id: string; sha256: string; assets: { name: string; sha256: string }[] }[] = [];
      if (selected.document.type !== "folder") {
        const ordered = selected.document.pages;
        const retired = new Set<string>((JSON.parse(row?.retired ?? "{}") as Record<string, string[]>)[docId]);
        if (!Array.isArray(ordered) || !ordered.length) return { status: "unsupported" } as const;
        const seen = new Set<string>();
        for (const page of ordered) {
          if (!pairedCatalogueId(page?.id) || page.deleted || retired.has(page.id) || seen.has(page.id)) return { status: "unsupported" } as const;
          if (selected.source && page.fileIndex !== undefined && (!Number.isSafeInteger(page.fileIndex) ||
              page.fileIndex < 0 || page.fileIndex >= selected.document.importedPdfPageCount!)) return { status: "unsupported" } as const;
          seen.add(page.id);
          const payload = this.pairedDocumentPage(user, docId, page.id);
          if (!payload) return { status: "unsupported" } as const;
          pages.push(payload);
        }
      }
      const { document, source, ancestors } = selected;
      return { status: "ready", manifest: { document, pages, ...(source && { source }),
        ...(firstDelivery && { ancestors }) } } as const;
    })();
  }

  /** True when ANY device's manifest contains this doc (device-backed). */
  docKnownToSomeDevice(userId: string, doc: string): boolean {
    const row = this.db
      .query<{ n: number }, [string, string]>(
        "SELECT COUNT(*) as n FROM device_doc_manifests WHERE user_id=? AND doc=?",
      )
      .get(userId, doc);
    return (row?.n ?? 0) > 0;
  }

  /** Doc ids this device last reported having (empty set = never pushed). */
  deviceManifest(userId: string, deviceKey: string): Set<string> {
    const rows = this.db
      .query<{ doc: string }, [string, string]>(
        "SELECT doc FROM device_doc_manifests WHERE user_id=? AND device=?",
      )
      .all(userId, deviceKey);
    return new Set(rows.map((r) => r.doc));
  }

  private putDeviceManifest(
    userId: string,
    deviceKey: string,
    docs: string[],
    catalogues: Map<string, string[]>,
    metadata: Map<string, DeviceMetadataReport>,
    preserveAbsent: boolean,
  ): void {
    this.db.transaction(() => {
      if (!preserveAbsent) this.db.run(
        "DELETE FROM device_doc_manifests WHERE user_id=? AND device=?",
        [userId, deviceKey],
      );
      const ins = this.db.query(
        `INSERT INTO device_doc_manifests (user_id, device, doc, page_catalogue, reported_metadata)
         VALUES (?,?,?,?,?) ON CONFLICT(user_id, device, doc) DO UPDATE SET
         page_catalogue=excluded.page_catalogue, reported_metadata=excluded.reported_metadata`,
      );
      for (const d of docs) {
        const catalogue = catalogues.get(d);
        ins.run(userId, deviceKey, d, catalogue ? JSON.stringify(catalogue) : null, JSON.stringify(metadata.get(d)));
      }
    })();
  }

  changesSince(userId: string, seq: number): ChangeRow[] {
    return this.db
      .query(
        `SELECT seq, doc, page, revision, origin_client as originClientId
                     FROM changes WHERE user_id=? AND seq>? ORDER BY seq ASC LIMIT 500`,
      )
      .all(userId, seq) as ChangeRow[];
  }

  // ----- op + snapshot channels (#45) -----
  // Ordinary raw op/snapshot bytes remain opaque on the wire. Compaction
  // and native reconstruction fold supported operations at pinned cursors.

  /**
   * An older browser understands a replacement checkpoint, but cannot read
   * the relay's unmatched erase metadata. Fold a matching late add before
   * publishing its original operation range.
   */
  appendBrowserOps(
    user: string,
    doc: string,
    page: string,
    ops: Uint8Array[],
    author: string | null,
    checkFoldStorage: () => void,
  ): { firstSeq: number; lastSeq: number } {
    if (!this.stagedPageFiles) {
      return this.publishPage(user, doc, page, () =>
        this.appendBrowserOps(user, doc, page, ops, author, checkFoldStorage));
    }
    const checkpoint = this.db.query<
      { op_seq: number; path: string; size: number; sha256: string | null; unmatched_ink_erases: string | null },
      [string, string, string]
    >(
      `SELECT op_seq, path, size, sha256, unmatched_ink_erases FROM page_snapshots
       WHERE user_id=? AND doc=? AND page=? ORDER BY seq DESC LIMIT 1`,
    ).get(user, doc, page);
    const erases = eraseKeys(storedUnmatchedErases(checkpoint?.unmatched_ink_erases));
    const matches = erases.size > 0 && ops.some(wire => {
      let op: Op;
      try { op = decodeOp(wire); } catch { return false; } // Keep the ordinary opaque log contract.
      return op?.op === "add" && isExplicitInkRef(op.id) &&
        erases.has(`${op.id.author.toLowerCase()}:${op.id.clock}`);
    });
    if (checkpoint && matches) {
      const base = checkpointInk(this.readRequiredCheckpoint(checkpoint));
      if (!base || !canFoldOverlay(base.overlay)) throw new UnsupportedEraseFold();
      for (const op of ops) decodeFoldableOperation(op);
      for (const row of this.opRowsInRange(user, doc, page, checkpoint.op_seq, this.latestOpSeq(user, doc, page))) {
        decodeFoldableOperation(readStoredOp(row));
      }
    }
    const range = this.appendOps(user, doc, page, ops, author, checkFoldStorage);
    if (matches) {
      if ((this.latestSnapshotRow(user, doc, page)?.op_seq ?? 0) < range.lastSeq) {
        this.compact(user, doc, page, { keepAll: true });
      }
      this.pruneSupersededSnapshots(user, doc, page);
      checkFoldStorage();
    }
    return range;
  }

  /** Append a batch of opaque op blobs for a page; returns the seq range. */
  appendOps(
    user: string,
    doc: string,
    page: string,
    ops: Uint8Array[],
    author: string | null,
    checkCompactionStorage?: () => void,
  ): { firstSeq: number; lastSeq: number } {
    const result = this.insertOps(user, doc, page, ops, author);
    // Compaction trigger: fold this page's outstanding operations.
    if (ops.length) this.maybeAutoCompact(user, doc, page, checkCompactionStorage);
    return result;
  }

  // Rewrite only tombstones whose source-to-target transition was proved by
  // this relay. Imported scene metadata cannot grant an erase alias.
  private resolveReanchoredErases(user: string, doc: string, page: string, ops: Uint8Array[]) {
    const aliases = this.db.query<{ source: string; author: string; clock: number }, [string, string, string]>(
      "SELECT source,author,clock FROM page_native_ink_reanchors WHERE user_id=? AND doc=? AND page=?",
    ).all(user, doc, page);
    if (!aliases.length) return ops;
    const bySource = Map.groupBy(aliases, row => row.source);
    let head: RmDocument | undefined, refs: RefResolver | undefined;
    return ops.map(wire => {
      let op: Op;
      try { op = decodeOp(wire); } catch { return wire; }
      if (op?.op !== "tombstone" || !isExplicitInkRef(op.id)) return wire;
      const candidates = bySource.get(`${op.id.author.toLowerCase()}:${op.id.clock}`);
      if (!candidates) return wire;
      head ??= RmDocument.parse(this.reconstructDevicePage(user, doc, page, true).bytes);
      refs ??= new RefResolver(head);
      const id = refs.toId({ authorUuid: op.id.author, clock: op.id.clock });
      const source = id && head.findLineItem(id);
      if (!source || source.deletedLength !== 1 || source.line) return wire;
      const targets = candidates.filter(row => {
        const targetId = refs!.toId({ authorUuid: row.author, clock: row.clock });
        const target = targetId && head!.findLineItem(targetId);
        return target && !target.deletedLength && target.line?.moveId && crdtIdEquals(target.line.moveId, source.itemId);
      });
      if (targets.length > 1) throw new UnsupportedEraseFold();
      const target = targets[0];
      return target ? encodeOp({ op: "tombstone", id: { author: target.author, clock: target.clock } }) : wire;
    });
  }

  private insertOps(
    user: string, doc: string, page: string, ops: Uint8Array[], author: string | null,
  ): { firstSeq: number; lastSeq: number } {
    if (ops.length === 0) {
      const last = this.latestOpSeq(user, doc, page);
      return { firstSeq: last, lastSeq: last };
    }
    const ts = Date.now();
    const packed = this.opColumn === "stored_op";
    const insert = this.db.query(packed
      ? "INSERT INTO page_ops (user_id, doc, page, stored_op, op_raw_len, author, ts) VALUES (?, ?, ?, ?, ?, ?, ?)"
      : "INSERT INTO page_ops (user_id, doc, page, op, author, ts) VALUES (?, ?, ?, ?, ?, ?)");

    let firstSeq = 0;
    let lastSeq = 0;
    this.db.transaction(() => {
      const resolved = this.resolveReanchoredErases(user, doc, page, ops);
      if (this.storageReserve) this.requireDatabaseHeadroom(resolved.reduce((total, bytes) => total + bytes.length, 0));
      for (const bytes of resolved) {
        const stored = packed ? packOp(this.opColumn, bytes) : null;
        const seq = (stored ? insert.run(user, doc, page, stored.op, stored.rawLength, author, ts)
          : insert.run(user, doc, page, bytes, author, ts)).lastInsertRowid as number;
        if (firstSeq === 0) firstSeq = seq;
        lastSeq = seq;
      }
    })();
    return { firstSeq, lastSeq };
  }

  /**
   * Ops for a page with seq strictly greater than `sinceSeq`, in order, up to
   * OPS_PAGE_LIMIT. Callers page until a returned batch is shorter than the
   * limit (or the last seq reaches latestOpSeq) — the HTTP route returns the
   * current head so the client knows whether more remain. A client too far
   * behind should bootstrap from a snapshot (§3) instead of replaying.
   */
  opsSince(
    user: string,
    doc: string,
    page: string,
    sinceSeq: number,
  ): { seq: number; op: Uint8Array; author: string | null; ts: number }[] {
    const rows = this.db
      .query<
        StoredOp & { seq: number; author: string | null; ts: number },
        [string, string, string, number]
      >(
        `SELECT seq, ${storedOpSelect(this.opColumn)}, author, ts FROM page_ops
                 WHERE user_id=? AND doc=? AND page=? AND seq>? ORDER BY seq ASC LIMIT ${OPS_PAGE_LIMIT}`,
      )
      .all(user, doc, page, sinceSeq);
    return rows.map((r) => ({
      seq: r.seq,
      op: readStoredOp(r),
      author: r.author,
      ts: r.ts,
    }));
  }

  /** Pin the rows, retention floor and checkpoint stamp to one SQLite read. */
  readOpPage(user: string, doc: string, page: string, since: number) {
    return this.db.transaction(() => {
      const floor = this.truncationFloor(user, doc, page);
      if (floor > 0 && since < floor) return { truncated: true as const, floor };
      return {
        truncated: false as const,
        floor,
        ops: this.opsSince(user, doc, page, since),
        head: this.latestOpSeq(user, doc, page),
        snapshotSeq: this.latestSnapshotSeq(user, doc, page),
      };
    })();
  }

  /** The page's truncation floor: the highest op seq retention has deleted
   *  (0 = nothing truncated — always the case for keep-all pages). An
   *  opsSince cursor BELOW the floor predates the retained log (the /ops
   *  route answers 410 so the client re-bootstraps instead of silently
   *  diverging on a gapped log); stateAt/revertTo targets below it refuse
   *  with BelowFloorError. */
  truncationFloor(user: string, doc: string, page: string): number {
    const row = this.db
      .query<
        { floor_seq: number },
        [string, string, string]
      >("SELECT floor_seq FROM page_floors WHERE user_id=? AND doc=? AND page=?")
      .get(user, doc, page);
    return row?.floor_seq ?? 0;
  }

  /** Highest op seq for a page (0 if none) — the client's resume cursor. */
  latestOpSeq(user: string, doc: string, page: string): number {
    const row = this.db
      .query<
        { s: number | null },
        [string, string, string]
      >("SELECT MAX(seq) AS s FROM page_ops WHERE user_id=? AND doc=? AND page=?")
      .get(user, doc, page);
    return row?.s ?? 0;
  }

  /** Store a compacted snapshot of a page (whole .rm bytes) on disk; returns
   *  its seq. Snapshots back op-log compaction, bootstrap, and history (§3).
   *  Crash-safe like putFile: write disk FIRST (a random-hashed name, so we
   *  don't need the seq), then a single INSERT with the final path. A crash
   *  before the INSERT leaves only an orphan file (harmless garbage), never an
   *  empty-path row.
   *
   *  `atSeq` (optional): the op-log seq the caller reconstructed `bytes` at.
   *  When supplied it is pinned as this snapshot's op_seq (instead of re-reading
   *  the live head), and we assert the live head still equals it — proving bytes
   *  and pinned op_seq come from the same value and failing loudly if an
   *  appendOps ever interleaves. Omit it to pin "the current head". */
  putSnapshot(
    user: string,
    doc: string,
    page: string,
    bytes: Uint8Array,
    revert = false,
    atSeq?: number,
    metadata: CheckpointMetadata = {},
  ): number {
    if (!this.stagedPageFiles) {
      return this.publishPage(user, doc, page, () => this.putSnapshot(user, doc, page, bytes, revert, atSeq, metadata));
    }
    // pin the op-log head this snapshot folds in: reconstruct replays only
    // ops with seq > op_seq. Captured BEFORE the INSERT so a concurrent
    // appendOps can't be double-counted (worse case it replays once, which
    // is idempotent).
    //
    // `atSeq`: callers that reconstructed the bytes AT a specific seq (compact
    // folds stateAt(head); revertTo pins stateAt(target) at the post-marker
    // head) MUST pass that seq so the pinned op_seq is provably taken from the
    // SAME value the bytes were built from. We then assert the live head still
    // equals it: this guarantees the (bytes @ atSeq, op_seq = atSeq) pair is
    // consistent and fails loudly if an interleaving appendOps ever lands
    // between the caller's reconstruct and this INSERT (today impossible —
    // synchronous SQLite/Bun, no await — but the assert makes the invariant
    // enforced, not merely documented). Callers that omit atSeq accept
    // "whatever the current head is" (e.g. applyDevicePut's glyph/image
    // snapshot fallback, taken right after its own appendOps).
    const currentHead = this.latestOpSeq(user, doc, page);
    if (atSeq !== undefined && atSeq !== currentHead) {
      throw new Error(
        `putSnapshot: op-log head moved between reconstruct and INSERT ` +
          `(expected op_seq=${atSeq}, live head=${currentHead}) for ` +
          `${user}/${doc}/${page}; snapshot bytes would not match pinned op_seq`,
      );
    }
    const opSeq = atSeq ?? currentHead;
    const unmatchedErases = metadata.unmatchedErases ?? this.unmatchedErasesAtHead(user, doc, page, opSeq);
    return this.insertSnapshotRow(user, doc, page, bytes, opSeq, revert, { ...metadata, unmatchedErases });
  }

  private unmatchedErasesAtHead(user: string, doc: string, page: string, head: number): OpRef[] {
    const checkpoint = this.latestSnapshotRow(user, doc, page);
    const checkpointErases = storedUnmatchedErases(checkpoint?.unmatched_ink_erases);
    if (head === (checkpoint?.op_seq ?? 0)) return checkpointErases;
    const ops: Op[] = [];
    for (const row of this.opRowsInRange(user, doc, page, checkpoint?.op_seq ?? 0, head)) {
      const bytes = readStoredOp(row);
      try {
        const op = decodeOp(bytes);
        if (op?.op === "add" || op?.op === "tombstone") ops.push(op);
      } catch (error) {
        // Legacy publishers may fold arbitrary op bytes into their own
        // opaque snapshot. Such bytes cannot express verified native ink.
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    if (!checkpointErases.length && !ops.some(op => op.op === "tombstone")) return [];
    const base = checkpoint ? checkpointInk(this.readRequiredCheckpoint(checkpoint)) : undefined;
    if (checkpoint && !base) return checkpointErases;
    return reconstructInkState(base?.rm ?? null, ops, DEVICE_BRIDGE_AUTHOR, checkpointErases).unmatchedErases;
  }

  private pruneSupersededSnapshots(user: string, doc: string, page: string): void {
    // prune superseded FAITHFUL checkpoints beyond the latest SNAPSHOT_KEEP:
    // delete the rows before removing their now-unreferenced files.
    // Revert markers (revert=1) are EXEMPT — they are authoritative for the
    // op range they pin (snapshotForSeq/live both select them), so churning
    // out a revert would silently UN-REVERT the live head and corrupt
    // time-travel of any seq at/after that revert. Only revert=0 rows count
    // toward the KEEP window and are eligible for deletion; every revert
    // marker is retained (F3 owns any eventual compaction).
    // The truncation-BOUNDARY checkpoint (op_seq == the page's floor, #52) is
    // exempt too: it is the ONLY base for time-travel targets in
    // [floor, next checkpoint) after retention deleted their replay range, so
    // pruning it would silently break mid-window stateAt. It becomes prunable
    // again once a later truncation raises the floor past it.
    const stale = this.db.transaction(() => {
      const rows = this.db
        .query<
          { seq: number; path: string; publication: string | null },
          [string, string, string, string, string, string, number]
        >(
          `SELECT seq, path, publication FROM page_snapshots
                   WHERE user_id=? AND doc=? AND page=? AND revert=0
                     AND op_seq <> COALESCE(
                       (SELECT NULLIF(floor_seq, 0) FROM page_floors WHERE user_id=? AND doc=? AND page=?), -1)
                   ORDER BY seq DESC LIMIT -1 OFFSET ?`,
        )
        .all(user, doc, page, user, doc, page, SNAPSHOT_KEEP);
      if (rows.length > 0) {
        this.db.run(
          `DELETE FROM page_snapshots WHERE seq IN (${rows.map(() => "?").join(",")})`,
          rows.map((o) => o.seq),
        );
      }
      this.notePrunedPublications(user, doc, page, rows);
      return rows;
    }).immediate();
    for (const old of stale) {
      if (this.retiredPageFiles) this.retiredPageFiles.push(old.path);
      else this.removeSnapshotFile(old.path);
    }
  }

  private notePrunedPublications(user: string, doc: string, page: string,
    rows: { seq: number; publication: string | null }[],
  ): void {
    const highest = rows.reduce((seq, row) => row.publication ? Math.max(seq, row.seq) : seq, 0);
    if (!highest) return;
    this.db.run(`INSERT INTO page_floors(user_id, doc, page, floor_seq, publication_floor) VALUES (?,?,?,0,?)
      ON CONFLICT(user_id,doc,page) DO UPDATE SET publication_floor=MAX(publication_floor,excluded.publication_floor)`,
    [user, doc, page, highest]);
  }

  /** Write snapshot bytes to disk and INSERT the row pinned at `opSeq`;
   *  returns its seq. Crash-safe like putSnapshot (disk first, then one
   *  INSERT). Shared by putSnapshot (head-pinned, asserted, pruning) and
   *  compact's truncation-boundary checkpoint (pinned at a PAST op seq, so
   *  putSnapshot's live-head assertion must not apply). */
  private insertSnapshotRow(
    user: string,
    doc: string,
    page: string,
    bytes: Uint8Array,
    opSeq: number,
    revert: boolean,
    { unmatchedErases = [], textLineage }: CheckpointMetadata,
  ): number {
    if (unmatchedErases.length) {
      const candidate = checkpointInk(bytes);
      if (candidate && hasLiveUnmatchedInk(candidate.document, unmatchedErases)) {
        throw new InkIdentityConflict("checkpoint conflicts with an unmatched ink erase");
      }
    }
    return withAccountBlobWrite(this.db, user, () => {
      const dir = join(this.filesDir, "snapshots");
      mkdirSync(dir, { recursive: true });
      this.requireDatabaseHeadroom();
      requireStorageHeadroom(dir, this.storageReserve, bytes.length);
      const path = join(
        dir,
        sha256hex(
          new TextEncoder().encode(
            `${user} ${doc} ${page} ${crypto.randomUUID()}`,
          ),
        ),
      );
      try {
        writeFileSync(path, bytes);
        const seq = this.db
          .query(
            `INSERT INTO page_snapshots
             (user_id, doc, page, path, size, ts, op_seq, revert, sha256, unmatched_ink_erases, text_lineage)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            user,
            doc,
            page,
            path,
            bytes.length,
            Date.now(),
            opSeq,
            revert ? 1 : 0,
            sha256hex(bytes),
            unmatchedErases.length ? JSON.stringify(unmatchedErases) : null,
            textLineage ? JSON.stringify(textLineage) : null,
          ).lastInsertRowid as number;
        this.stagedPageFiles?.push(path);
        return seq;
      } catch (error) {
        this.removeSnapshotFile(path);
        throw error;
      }
    });
  }

  /** The latest snapshot for a page (seq + op_seq cursor + bytes), or null.
   *  reconstruct = these bytes + opsSince(opSeq). */
  latestSnapshot(
    user: string,
    doc: string,
    page: string,
    requireAvailable = false,
  ): { seq: number; opSeq: number; revert: boolean; bytes: Uint8Array } | null {
    const snap = this.latestSnapshotReference(user, doc, page, requireAvailable);
    if (!snap) return null;
    const { readBytes, complete: _complete, ...metadata } = snap;
    return { ...metadata, bytes: readBytes() };
  }

  private existingSnapshotPath(storedPath: string): string | null {
    const path = this.storedBlobPath(storedPath, "snapshots");
    return path && existsSync(path) ? path : null;
  }

  /** Checkpoint metadata and a reader bound to that checkpoint's file. */
  latestSnapshotReference(
    user: string,
    doc: string,
    page: string,
    requireAvailable = false,
  ): { seq: number; opSeq: number; revert: boolean; complete: boolean; readBytes: () => Uint8Array } | null {
    const row = this.latestSnapshotRow(user, doc, page);
    if (!row) return null;
    const path = this.existingSnapshotPath(row.path);
    if (!path) {
      if (requireAvailable) throw new SnapshotUnavailable();
      return null;
    }
    if (requireAvailable) {
      try {
        accessSync(path, fsConstants.R_OK);
        const stat = statSync(path);
        if (!stat.isFile() || stat.size !== row.size) throw new SnapshotUnavailable();
      } catch {
        throw new SnapshotUnavailable();
      }
    }
    return {
      seq: row.seq,
      opSeq: row.op_seq,
      // a REVERT head-rewrite (#51) deliberately rewinds past ops ≤ op_seq:
      // adopters must take its overlay VERBATIM (an LWW merge would keep the
      // newer pre-revert shapes and the audit would then destroy them)
      revert: row.revert === 1,
      complete: row.complete === 1,
      readBytes: () => requireAvailable ? this.readRequiredCheckpoint(row) : new Uint8Array(readFileSync(path)),
    };
  }

  private latestSnapshotRow(user: string, doc: string, page: string) {
    return this.db
      .query<
        { seq: number; op_seq: number; revert: number; path: string; size: number; complete: number; sha256: string | null; unmatched_ink_erases: string | null },
        [string, string, string]
      >(
        `SELECT s.seq, s.op_seq, s.revert, s.path, s.size, s.sha256, s.unmatched_ink_erases,
           (s.op_seq >= COALESCE((SELECT floor_seq FROM page_floors
             WHERE user_id=?1 AND doc=?2 AND page=?3), 0)
            AND NOT EXISTS (SELECT 1 FROM page_ops
             WHERE user_id=?1 AND doc=?2 AND page=?3 AND seq>s.op_seq)) AS complete
         FROM page_snapshots s
         WHERE s.user_id=?1 AND s.doc=?2 AND s.page=?3 ORDER BY s.seq DESC LIMIT 1`,
      )
      .get(user, doc, page);
  }

  // ----- history + time-travel + revert (#51, D3: "snapshot + N diffs") -----
  // The op log (page_ops) + checkpoints (page_snapshots) already ARE the full
  // history: no separate event store. Reconstruct at op seq T = the latest
  // snapshot with op_seq <= T + replay the ops in (snapshot.op_seq, T]. This
  // reuses the exact bridge logic (reconstructRm / applyRemoteOps). We store
  // everything and never delete on revert — truncation/compaction is F3.

  /**
   * The page's edit timeline: every op and every checkpoint, in chronological
   * order (by wall-clock ts, then op-seq to break ties).
   *  - kind 'op': an edit op (seq = its page_ops seq); a valid stateAt/revertTo
   *    target. `author` is the op's author.
   *  - kind 'revert': the no-op marker a revertTo appended (author REVERT_AUTHOR)
   *    — the distinguishable "a revert happened here" point on the timeline.
   *  - kind 'snapshot': where a checkpoint sits on the op timeline (its op_seq);
   *    it shares a seq with the op it folds in but is ordered after it. `author`
   *    is null for snapshots.
   *
   * `limit` bounds the response (free public service; keep-all logs grow
   * without bound): the NEWEST `limit` ops are returned, still in ascending
   * order. Snapshots are few (SNAPSHOT_KEEP + revert pins) and always included.
   */
  historyPoints(
    user: string,
    doc: string,
    page: string,
    limit = 1000,
  ): {
    seq: number;
    ts: number;
    kind: "op" | "revert" | "snapshot";
    author: string | null;
    /** snapshot points only: the snapshot's OWN seq — the handle a
     *  revertToSnapshot restore uses (op seqs cannot address blob-era
     *  checkpoints, which all share op_seq 0). */
    snapSeq?: number;
    /** snapshot points only: true when this snapshot was pinned BY a
     *  restore (revert=1). The UI merges it with its marker op into one
     *  timeline row instead of showing a phantom extra checkpoint. */
    revertSnap?: boolean;
  }[] {
    const ops = this.db
      .query<
        { seq: number; ts: number; author: string | null },
        [string, string, string, number]
      >(
        // newest N by seq, re-ascended so the timeline reads oldest->newest
        `SELECT seq, ts, author FROM (
           SELECT seq, ts, author FROM page_ops
           WHERE user_id=? AND doc=? AND page=? ORDER BY seq DESC LIMIT ?
         ) ORDER BY seq ASC`,
      )
      .all(user, doc, page, limit)
      .map((r) => ({
        seq: r.seq,
        ts: r.ts,
        kind: (r.author === REVERT_AUTHOR ? "revert" : "op") as "op" | "revert",
        author: r.author,
      }));
    const snaps = this.db
      .query<
        { seq: number; op_seq: number; ts: number; revert: number },
        [string, string, string]
      >(
        "SELECT seq, op_seq, ts, revert FROM page_snapshots WHERE user_id=? AND doc=? AND page=? ORDER BY seq ASC",
      )
      .all(user, doc, page)
      .map((r) => ({
        seq: r.op_seq,
        ts: r.ts,
        kind: "snapshot" as const,
        author: null,
        snapSeq: r.seq,
        revertSnap: r.revert === 1,
      }));
    // Merge into one timeline. Primary key: ts (real chronology). Tie-break:
    // op seq, then kind (an op/revert marker sorts before a snapshot folding
    // in the same head, since the snapshot is written after the op it captures).
    const rank = (k: "op" | "revert" | "snapshot") =>
      k === "snapshot" ? 1 : 0;
    return [...ops, ...snaps].sort(
      (a, b) => a.ts - b.ts || a.seq - b.seq || rank(a.kind) - rank(b.kind),
    );
  }

  /** Choose the latest covered op cursor within the target, breaking ties
   *  by snapshot sequence (several tablet checkpoints can share a cursor).
   *  Compaction writes a new row at an older floor. That row cannot replace
   *  a retained revert checkpoint at a later cursor, since replaying the
   *  revert marker alone cannot reproduce the restored state. */
  private snapshotForSeq(
    user: string,
    doc: string,
    page: string,
    target: number,
  ): ({ opSeq: number; bytes: Uint8Array } & CheckpointMetadata) | null {
    const row = this.db
      .query<
        { op_seq: number; path: string; size: number; sha256: string | null;
          unmatched_ink_erases: string | null; text_lineage: string | null },
        [string, string, string, number]
      >(
        `SELECT op_seq, path, size, sha256, unmatched_ink_erases, text_lineage FROM page_snapshots
                 WHERE user_id=? AND doc=? AND page=? AND op_seq<=?
                 ORDER BY op_seq DESC, seq DESC LIMIT 1`,
      )
      .get(user, doc, page, target);
    if (!row) return null;
    return {
      opSeq: row.op_seq, bytes: this.readRequiredCheckpoint(row),
      unmatchedErases: storedUnmatchedErases(row.unmatched_ink_erases),
      textLineage: parseTextLineage(row.text_lineage),
    };
  }

  private readRequiredCheckpoint(row: { path: string; size: number; sha256: string | null }): Uint8Array {
    try {
      const path = this.storedBlobPath(row.path, "snapshots");
      if (!path) throw new Error("invalid checkpoint path");
      const bytes = new Uint8Array(readFileSync(path));
      if (bytes.length !== row.size || (row.sha256 && sha256hex(bytes) !== row.sha256)) {
        throw new Error("checkpoint integrity mismatch");
      }
      return bytes;
    } catch (cause) {
      throw new CheckpointUnavailableError(cause);
    }
  }

  private decodeHistoryCheckpoint(bytes: Uint8Array): ReturnType<typeof decodeSnapshot> {
    try {
      const checkpoint = decodeSnapshot(bytes);
      if (!Array.isArray(checkpoint.overlay?.shapes)) throw new Error("invalid checkpoint overlay");
      return checkpoint;
    } catch (cause) {
      throw new CheckpointUnavailableError(cause);
    }
  }

  /** Ops for a page in the seq window (after, target] in order (bounded replay
   *  window for time-travel; unlike opsSince this is closed at the top). */
  private opsInRange(
    user: string,
    doc: string,
    page: string,
    after: number,
    target: number,
    requireSupportedFold = false,
  ): Op[] {
    const decode = requireSupportedFold ? decodeFoldableOperation : decodeOp;
    return Array.from(this.opRowsInRange(user, doc, page, after, target), row => decode(readStoredOp(row)));
  }

  private opRowsInRange(
    user: string,
    doc: string,
    page: string,
    after: number,
    target: number,
  ): IterableIterator<StoredOp> {
    return this.db
      .query<StoredOp, [string, string, string, number, number]>(
        `SELECT ${storedOpSelect(this.opColumn)} FROM page_ops
                 WHERE user_id=? AND doc=? AND page=? AND seq>? AND seq<=? ORDER BY seq ASC`,
      )
      .iterate(user, doc, page, after, target);
  }

  /**
   * Reconstruct the page's full state (.rm bytes + overlay) at op seq `target`:
   * the latest snapshot with op_seq <= target (revert snapshots included — see
   * snapshotForSeq), then replay the ops in (snapshot.op_seq, target]. Identical
   * materialization AND snapshot-selection to the device bridge (reconstructRm
   * for ink; foldOverlayOps for the object ops), so stateAt(head) equals
   * reconstructDevicePage(head) on the ink layer — INCLUDING after a revert, and
   * including a fresh edit made after a revert (both use the newest snapshot,
   * revert or not, so they cannot diverge). target=0 yields the empty/base
   * state. Ops with seq > target are IGNORED (the "at a past point" contract),
   * which is what makes revert possible.
   *
   * Throws BelowFloorError for a target BELOW the page's truncation floor
   * (#52): retention deleted the ops that would reconstruct it, so any answer
   * would be silently wrong. Targets AT/ABOVE the floor are byte-correct — the
   * truncation-boundary checkpoint compact() pins at the floor guarantees a
   * base whose replay range is fully retained. Keep-all pages (floor 0, the
   * default) are unaffected.
   */
  /** The live overlay WITHOUT the ink reconstruction: GET /overlay only
   *  needs the snapshot's overlay + the object ops after it, and stateAt's
   *  reconstructRm over the same range was pure throwaway work on every
   *  overlay read of a heavy page. */
  overlayAtHead(user: string, doc: string, page: string, requireSupportedFold = false): OverlayDocument {
    const snap = this.latestSnapshot(user, doc, page, true);
    const base = snap ? decodeSnapshot(snap.bytes) : null;
    const overlay: OverlayDocument = base?.overlay
      ? (JSON.parse(JSON.stringify(base.overlay)) as OverlayDocument)
      : { shapes: [] };
    if (requireSupportedFold && base && (!Array.isArray(base.overlay?.shapes) || !canFoldOverlay(base.overlay))) {
      throw new UnsupportedEraseFold("cannot fold checkpoint overlay");
    }
    const ops = this.opsInRange(user, doc, page, snap?.opSeq ?? 0, this.latestOpSeq(user, doc, page), requireSupportedFold);
    foldOverlayOps(overlay, ops);
    return overlay;
  }

  stateAt(
    user: string,
    doc: string,
    page: string,
    target: number,
  ): { rm: Uint8Array; overlay: OverlayDocument } {
    const { rm, overlay } = this.stateWithErasesAt(user, doc, page, target);
    return { rm, overlay };
  }

  private stateWithErasesAt(
    user: string,
    doc: string,
    page: string,
    target: number,
    requireSupportedFold = false,
  ): { rm: Uint8Array; overlay: OverlayDocument; metadata: CheckpointMetadata } {
    const floor = this.truncationFloor(user, doc, page);
    if (floor > 0 && target < floor) throw new BelowFloorError(floor, target);
    const snap = this.snapshotForSeq(user, doc, page, target);
    if (floor > 0 && (!snap || snap.opSeq < floor)) throw new CheckpointUnavailableError();
    const base = snap ? this.decodeHistoryCheckpoint(snap.bytes) : null;
    if (requireSupportedFold && base && !canFoldOverlay(base.overlay)) {
      throw new UnsupportedEraseFold("cannot fold checkpoint overlay");
    }
    const ops = this.opsInRange(user, doc, page, snap?.opSeq ?? 0, target, requireSupportedFold);
    const overlay: OverlayDocument = base?.overlay
      ? JSON.parse(JSON.stringify(base.overlay))
      : { shapes: [] };
    try {
      const ink = reconstructInkState(base?.rm ?? null, ops, DEVICE_BRIDGE_AUTHOR, snap?.unmatchedErases);
      foldOverlayOps(overlay, ops);
      return { rm: ink.rm, overlay, metadata: {
        unmatchedErases: ink.unmatchedErases, textLineage: snap?.textLineage,
      } };
    } catch (cause) {
      // A valid wire can still exceed native limits, such as author slots.
      // Only pure reconstruction is in this boundary. Storage errors retain
      // their failure category and roll back the caller's whole publication.
      if (requireSupportedFold) throw new UnsupportedEraseFold("cannot materialize the required checkpoint", { cause });
      throw cause;
    }
  }

  /**
   * Revert the live head to a past op seq `target` WITHOUT losing history.
   *
   * Two coupled writes make the reverted state authoritative for BOTH the live
   * device path and time-travel, since both select the new snapshot at the
   * post-revert head:
   *
   *  1) Append a no-op revert MARKER op, advancing the op head from H to H'.
   *     The marker carries no ink/overlay payload, so reconstruct ignores it —
   *     it only reserves a seq. This is what lets the future be recovered: the
   *     ops in (target, H] are RETAINED and now sit strictly below H', so
   *     reverting the revert (revertTo(H)) raw-replays them back.
   *  2) Publish a revert snapshot of stateAt(target) pinned at the NEW head H'
   *     (revert=1: authoritative at/after H', exempt from SNAPSHOT_KEEP pruning).
   *
   * Result: reconstruct at head H' = this snapshot + no ops = stateAt(target),
   * so live == stateAt(H') == the reverted state, and a fresh edit after the
   * revert (an op at H'+1) is reflected identically by both paths. We pass H'
   * (the post-marker head) to `putSnapshot` as its pinned op_seq, so the marker
   * (written first) is folded into the snapshot's op_seq. `opHead` returns the head the
   * revert was taken AT (H, before the marker) — the point on the timeline the
   * user reverted from. No-op-safe: reverting to the current head re-pins the
   * present (and raw-replay of the retained log still yields it). Refuses a
   * target below the truncation floor (BelowFloorError, via stateAt) — the
   * ops to rebuild it were deleted by retention (#52).
   */
  revertTo(
    user: string,
    doc: string,
    page: string,
    target: number,
  ): { snapshotSeq: number; opHead: number; newHead: number } {
    return this.publishPage(user, doc, page, () => {
      const opHead = this.latestOpSeq(user, doc, page);
      const past = this.stateWithErasesAt(user, doc, page, target);
      // (1) advance the head with the marker op, so the pre-revert ops are
      // strictly below the revert snapshot's op_seq (recoverable future) and
      // the revert is a distinct, non-deletable point in the op timeline.
      this.appendOps(user, doc, page, [revertMarkerOp(target)], REVERT_AUTHOR);
      // (2) pin the past state at the NEW head (folds in the marker). revert=1:
      // authoritative for time-travel/live at any seq >= this head AND exempt
      // from SNAPSHOT_KEEP pruning, so the revert's outcome can't be churned
      // away by later faithful checkpoints (which would silently un-revert).
      // Pass newHead as atSeq: the bytes are stateAt(target) but this checkpoint
      // stands in for the timeline AT the post-marker head, so op_seq must pin to
      // that head. putSnapshot asserts the live head still == newHead at INSERT,
      // catching any appendOps that interleaved between the marker append and here
      // (which would otherwise leave a gap op unfolded above this checkpoint).
      const newHead = this.latestOpSeq(user, doc, page);
      const snapshotSeq = this.putSnapshot(
        user,
        doc,
        page,
        encodeSnapshot(past.rm, past.overlay),
        true,
        newHead,
        past.metadata,
      );
      return { snapshotSeq, opHead, newHead };
    });
  }

  /** Read the container by its checkpoint sequence. The tablet bridge can
   *  merge without an unavailable base. History restoration requires it. */
  getSnapshotBytes(
    user: string,
    doc: string,
    page: string,
    snapSeq: number,
    verifyHistory = false,
  ): Uint8Array | null {
    const row = this.db
      .query<{ path: string; size: number; sha256: string | null }, [string, string, string, number]>(
        "SELECT path, size, sha256 FROM page_snapshots WHERE user_id=? AND doc=? AND page=? AND seq=?",
      )
      .get(user, doc, page, snapSeq);
    if (!row) return null;
    let bytes: Uint8Array;
    try {
      bytes = this.readRequiredCheckpoint(row);
    } catch (error) {
      // The bridge can merge without absence-based deletions if its base is unavailable.
      if (!verifyHistory && error instanceof CheckpointUnavailableError) return null;
      throw error;
    }
    if (verifyHistory) {
      try {
        const { rm } = this.decodeHistoryCheckpoint(bytes);
        RmDocument.parse(rm);
      } catch (cause) {
        throw new CheckpointUnavailableError(cause);
      }
    }
    return bytes;
  }

  /**
   * Revert the live head to a stored SNAPSHOT (addressed by its own seq), not
   * to an op seq. This exists because op seqs cannot address most of a
   * tablet-authored page's history: every daemon blob push folds a snapshot at
   * the then-current op head, so a page only ever written from the tablet has
   * MANY distinct states all sharing op_seq (typically 0) — under revertTo
   * they are indistinguishable, and stateAt always picks the NEWEST of them.
   * Addressing the snapshot row directly restores the exact bytes that
   * checkpoint captured.
   *
   * Mechanics mirror revertTo: append a no-op marker (head H -> H'), then pin
   * the snapshot's bytes as a revert=1 checkpoint at H'. No op replay happens,
   * so the truncation floor is irrelevant here — a retained snapshot is
   * restorable even when the ops around it were truncated. Returns null when
   * the snapshot row no longer exists (pruned). A known damaged checkpoint is an error.
   */
  revertToSnapshot(
    user: string,
    doc: string,
    page: string,
    snapSeq: number,
  ): { snapshotSeq: number; opHead: number; newHead: number } | null {
    return this.publishPage(user, doc, page, () => {
      const bytes = this.getSnapshotBytes(user, doc, page, snapSeq, true);
      if (!bytes) return null;
      const evidence = this.db.query<
        { unmatched_ink_erases: string | null; text_lineage: string | null }, [string, string, string, number]
      >(
        "SELECT unmatched_ink_erases, text_lineage FROM page_snapshots WHERE user_id=? AND doc=? AND page=? AND seq=?",
      ).get(user, doc, page, snapSeq);
      const opHead = this.latestOpSeq(user, doc, page);
      this.appendOps(user, doc, page, [revertMarkerOp(opHead)], REVERT_AUTHOR);
      const newHead = this.latestOpSeq(user, doc, page);
      const snapshotSeq = this.putSnapshot(user, doc, page, bytes, true, newHead, {
        unmatchedErases: storedUnmatchedErases(evidence?.unmatched_ink_erases),
        textLineage: parseTextLineage(evidence?.text_lineage),
      });
      return { snapshotSeq, opHead, newHead };
    });
  }

  // ----- log compaction / retention (F3, D3 §6) -----
  // Fold ops <= H into a fresh checkpoint pinned at H, so reconstruct reads
  // (checkpoint + a short op tail) instead of the whole log. Truncation is a
  // config flip (RETENTION_KEEP_ALL=false), not a rewrite, and is SAFE (#52):
  // it pins a boundary checkpoint + persists the truncation floor, so clients
  // and history are signalled (410 / BelowFloorError) instead of silently
  // diverging. The DEFAULT keeps everything (create the checkpoint, delete NO
  // page_ops), so F2 history/time-travel/revert reaches the oldest state.

  /**
   * Compact a page's op log by folding every op with seq <= H (the current op
   * head) into ONE fresh faithful checkpoint pinned at H, where
   * H = latestOpSeq at call time. The checkpoint is exactly stateAt(H) run
   * through encodeSnapshot, so it materializes byte-identically to a full
   * replay.
   *
   * Invariant (the point of compaction): reconstruct(LATEST snapshot +
   * opsSince(op_seq)) is byte-identical before and after this call — the live
   * device path (reconstructDevicePage) and any time-travel target >= H.
   * Proof: the new checkpoint pins op_seq=H and its bytes == stateAt(H), and
   * both live and historical replay select that head checkpoint; for any
   * target >= H the base becomes this checkpoint and only ops in (H, target]
   * replay — the same result as before, since replaying (0, H] then (H, target]
   * folds into the checkpoint.
   *
   * Time-travel to a target < H: the checkpoint (op_seq H) is excluded by the
   * op_seq<=target bound, so snapshotForSeq falls back to an OLDER base + a raw
   * replay of (olderBase.opSeq, target]. In KEEP-ALL mode every such op is
   * retained, so those targets are byte-identical too. In WINDOW mode targets
   * at/above the truncation FLOOR stay byte-identical (the boundary checkpoint
   * below guarantees their base); targets below the floor are REFUSED
   * (BelowFloorError / HTTP 410), never answered with a wrong reconstruct.
   *
   * Retention (D3 §6, #52):
   *  - keep-all (RETENTION_KEEP_ALL / opts.keepAll, the DEFAULT): create the
   *    checkpoint and delete NO page_ops. Full history retained; F2
   *    (history/time-travel/revert) still reaches the oldest state, at every seq.
   *  - window (keepAll=false, OPT-IN): delete ops strictly older than
   *    cutoff = max(0, H - keepRecentOps), guarded by TWO coupled writes:
   *     1. a BOUNDARY checkpoint of stateAt(floor) pinned at the floor (the
   *        highest seq being deleted), written BEFORE anything is deleted and
   *        exempt from SNAPSHOT_KEEP pruning while it IS the floor — so every
   *        surviving target >= floor keeps a base whose replay range is fully
   *        retained (mid-window targets included), and
   *     2. the persisted floor (page_floors), set ATOMICALLY with the DELETE —
   *        the /ops gap signal (410 to a cursor below it) and the stateAt/
   *        revertTo clamp both read it.
   *    The kept tail [cutoff, H] still lets a lagging client replay instead of
   *    re-bootstrapping; only cursors/targets below the floor are affected.
   *
   * No-op when there are no ops (nothing to fold). Returns the checkpoint seq
   * (or the existing head snapshot when nothing was folded) plus how many ops
   * were truncated (0 in keep-all mode) and the op head it compacted to. An
   * unrecognized operation prevents the relay from advancing either checkpoint.
   */
  compact(
    user: string,
    doc: string,
    page: string,
    opts: { keepAll?: boolean; keepRecentOps?: number } = {},
  ): { snapshotSeq: number | null; head: number; opsTruncated: number } {
    if (!this.stagedPageFiles) {
      return this.publishPage(user, doc, page, () => this.compact(user, doc, page, opts));
    }
    const head = this.latestOpSeq(user, doc, page);
    if (head === 0) {
      // no ops to fold — nothing to compact.
      return { snapshotSeq: null, head, opsTruncated: 0 };
    }
    // Plan truncation (window mode) BEFORE any checkpoint is written, while
    // the log is intact:
    //  - cutoff: keep the most-recent `keepRecentOps` (a lagging client can
    //    still replay the tail instead of re-bootstrapping). The head
    //    checkpoint written below pins op_seq=head >= cutoff, so the invariant
    //    "never delete at/after the newest snapshot's op_seq" holds by
    //    construction.
    //  - floor: the HIGHEST page op seq that will be deleted (page seqs
    //    interleave in the store-wide log, so this is NOT simply cutoff-1).
    //  - boundary state: stateAt(floor), reconstructable now (full log) but not
    //    after the DELETE — pinned as a checkpoint at the floor so every
    //    time-travel target >= floor keeps a fully-retained replay base.
    const keepAll = opts.keepAll ?? RETENTION_KEEP_ALL;
    const keepRecentOps = opts.keepRecentOps ?? RETENTION_KEEP_RECENT_OPS;
    const cutoff = keepAll ? 0 : Math.max(0, head - keepRecentOps);
    let floor: number | null = null;
    if (cutoff > 0) {
      floor = (
        this.db
          .query<
            { m: number | null },
            [string, string, string, number]
          >("SELECT MAX(seq) AS m FROM page_ops WHERE user_id=? AND doc=? AND page=? AND seq<?")
          .get(user, doc, page, cutoff) as { m: number | null }
      ).m;
    }
    // Validate both required bases before writing anything. Inserting the
    // boundary first would also shadow the head's distinct, newer checkpoint.
    const state = this.stateWithErasesAt(user, doc, page, head, true);
    if (floor !== null) {
      const boundary = this.stateWithErasesAt(user, doc, page, floor, true);
      // insertSnapshotRow, not putSnapshot: this checkpoint is deliberately
      // pinned at a PAST seq (the head assertion must not apply), and it is
      // written FIRST so the head checkpoint below stays the newest-by-seq
      // snapshot (latestSnapshot / the live path are unchanged).
      this.insertSnapshotRow(
        user,
        doc,
        page,
        encodeSnapshot(boundary.rm, boundary.overlay),
        floor,
        false,
        boundary.metadata,
      );
    }
    // Fold ops (0, head] into a fresh faithful checkpoint == stateAt(head).
    // We reconstruct the bytes at `head`, then pin the snapshot's op_seq to that
    // same `head` (passed as atSeq). putSnapshot asserts the live head still ==
    // head at INSERT: if any appendOps ever interleaved between stateAt(head)
    // here and the INSERT, the checkpoint bytes (stateAt(head)) and its pinned
    // op_seq would disagree and silently drop the interleaved op from
    // reconstruct — so we fail loudly instead. (No interleave is possible today:
    // SQLite/Bun runs synchronously with no await on this path.)
    const snapshotSeq = this.putSnapshot(
      user,
      doc,
      page,
      encodeSnapshot(state.rm, state.overlay),
      false,
      head,
      state.metadata,
    );

    if (floor === null) {
      // keep-everything (or nothing below the cutoff): no page_ops removed.
      return { snapshotSeq, head, opsTruncated: 0 };
    }

    // Truncate: delete ops STRICTLY older than the cutoff (the op at
    // seq=cutoff is the base a tail replay could start just after, so keep
    // it) and persist the floor IN THE SAME TRANSACTION — a floor lagging the
    // DELETE would be exactly the silent-gap landmine the floor exists to
    // prevent. max() keeps the floor monotonic.
    let opsTruncated = 0;
    this.db.transaction(() => {
      this.db.run(
        "DELETE FROM page_ops WHERE user_id=? AND doc=? AND page=? AND seq<?",
        [user, doc, page, cutoff],
      );
      // Bun's run().changes includes updates made by the usage trigger.
      opsTruncated = this.db
        .query<{ n: number }, []>("SELECT changes() AS n")
        .get()!.n;
      this.db.run(
        `INSERT INTO page_floors (user_id, doc, page, floor_seq) VALUES (?, ?, ?, ?)
                 ON CONFLICT(user_id, doc, page) DO UPDATE SET
                   floor_seq = max(floor_seq, excluded.floor_seq)`,
        [user, doc, page, floor],
      );
    })();
    return { snapshotSeq, head, opsTruncated };
  }

  /**
   * Compact when THIS page has accumulated COMPACT_EVERY_N_OPS ops that are not
   * yet folded into its latest snapshot. Counts the page's OWN un-compacted ops
   * (seq > latest snapshot's op_seq) — NOT the global page_ops autoincrement
   * value, which is store-wide and would fire on a page after a single op just
   * because other pages advanced the global seq. Called from appendOps after the
   * batch is inserted. A refused fold leaves opaque operations in the live tail.
   * Failures are best effort unless SQLite also rolls back the enclosing publication.
   */
  private maybeAutoCompact(user: string, doc: string, page: string, checkStorage?: () => void): void {
    if (COMPACT_EVERY_N_OPS <= 0) return;
    const snap = this.latestSnapshot(user, doc, page);
    const sinceSeq = snap ? snap.opSeq : 0;
    const uncompacted = (
      this.db
        .query<{ c: number }, [string, string, string, number]>(
          `SELECT COUNT(*) AS c FROM page_ops
                 WHERE user_id=? AND doc=? AND page=? AND seq>?`,
        )
        .get(user, doc, page, sinceSeq) as { c: number }
    ).c;
    if (uncompacted < COMPACT_EVERY_N_OPS) return;
    const key = JSON.stringify([user, doc, page, snap?.seq ?? 0]);
    if (Date.now() < (this.deferredCompactions.get(key) ?? 0)) return;
    this.deferredCompactions.delete(key);
    const inTransaction = this.db.inTransaction;
    try {
      const compact = () => this.compact(user, doc, page);
      if (checkStorage) this.publishWithCheckpointMetadataQuota(user, doc, page, compact, checkStorage);
      else this.publishPage(user, doc, page, compact);
    } catch (error) {
      // SQLite can roll back the whole transaction instead of the savepoint.
      // Abort publication before any later write can run in autocommit mode.
      if (inTransaction && !this.db.inTransaction) throw error;
      if (error instanceof UnsupportedEraseFold) {
        // Avoid rescanning the same tail on each new save. Retry eventually
        // since the unsupported operation may belong to an uncommitted append.
        this.deferredCompactions.set(key, Date.now() + UNSUPPORTED_COMPACTION_RETRY_MS);
        if (this.deferredCompactions.size > MAX_DEFERRED_COMPACTIONS) {
          this.deferredCompactions.delete(this.deferredCompactions.keys().next().value!);
        }
      }
    }
  }

  /**
   * Stable high-entropy secret for signing self-host session JWTs. Generated
   * once and persisted, so it survives restarts and is NEVER derived from the
   * login password (a low-entropy human password must not double as a signing
   * key). An operator can still pin it explicitly via WEFT_JWT_SECRET.
   */
  getOrCreateJwtSecret(): string {
    const row = this.db
      .query("SELECT value FROM config WHERE key=?")
      .get("jwt_secret") as { value: string } | null;
    if (row) return row.value;
    const secret = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll(
      "-",
      "",
    );
    this.db.run("INSERT INTO config (key, value) VALUES (?, ?)", [
      "jwt_secret",
      secret,
    ]);
    return secret;
  }

  mintDeviceToken(userId: string, label: string): string {
    const token = `chd_${crypto.randomUUID().replaceAll("-", "")}`;
    this.db.run(
      "INSERT INTO device_tokens (token, id, user_id, label, created_at) VALUES (?,?,?,?,?)",
      [token, crypto.randomUUID(), userId, label, Date.now()],
    );
    return token;
  }

  userForDeviceToken(token: string): string | null {
    const row = this.db
      .query("SELECT user_id FROM device_tokens WHERE token=?")
      .get(token) as { user_id: string } | null;
    if (!row) return null;
    this.touchDeviceToken(token);
    return row.user_id;
  }

  /** Record last use, throttled to ~once/min so a chatty device doesn't write on
   *  every request. Called on device-token auth AND (crucially) periodically while
   *  the daemon holds its WebSocket open — the daemon authenticates ONCE at
   *  connect, so an idle-but-connected tablet was showing "days ago" even though
   *  it's alive. Also powers the UI "last used" and the stale-token prune. */
  touchDeviceToken(token: string): void {
    const now = Date.now();
    this.db.run(
      "UPDATE device_tokens SET last_used_at=? WHERE token=? AND (last_used_at IS NULL OR last_used_at < ?)",
      [now, token, now - 60_000],
    );
  }

  /** Existing relay enrollment, without reading raw device credentials. */
  hasPairedDevice(userId: string): boolean {
    return !!this.db.query("SELECT 1 FROM device_tokens WHERE user_id=? LIMIT 1").get(userId);
  }

  /** Setup visibility without reading any device credentials. */
  tabletSetupState(userId: string): "not-started" | "waiting" | "contacted" {
    const row = this.db.query<{ count: number; usedAt: number | null }, [string]>(
      "SELECT COUNT(*) AS count, MAX(last_used_at) AS usedAt FROM device_tokens WHERE user_id=?",
    ).get(userId)!;
    return row.count === 0 ? "not-started" : row.usedAt === null ? "waiting" : "contacted";
  }

  requiresSharedTabletMerge(user: string, doc: string, page: string): boolean {
    return !!this.db.query(`SELECT 1 FROM page_floors WHERE user_id=? AND doc=? AND page=?
      AND shared_tablet_merge=1`).get(user, doc, page);
  }

  /** Unused install codes do not count as a second tablet. Device auth
   * records last_used_at before reaching the write route. */
  hasMultipleDeviceClients(user: string): boolean {
    return !!this.db.query(
      "SELECT 1 FROM device_tokens WHERE user_id=? AND last_used_at IS NOT NULL LIMIT 1 OFFSET 1",
    ).get(user);
  }

  /** A user's paired devices. Returns the full token (owner-only session) so
   *  the UI can mask it but still offer copy; never rendered on screen raw. */
  listDeviceTokens(userId: string): {
    id: string;
    label: string;
    token: string;
    preview: string;
    createdAt: number;
    lastUsedAt: number | null;
  }[] {
    return (
      this.db
        .query(
          "SELECT token, id, label, created_at, last_used_at FROM device_tokens WHERE user_id=? ORDER BY created_at DESC",
        )
        .all(userId) as {
        token: string;
        id: string;
        label: string;
        created_at: number;
        last_used_at: number | null;
      }[]
    ).map((r) => ({
      id: r.id,
      label: r.label,
      token: r.token,
      preview: `${r.token.slice(0, 12)}…${r.token.slice(-4)}`,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    }));
  }

  /** Revoke a device token by id. Returns the deleted RAW token (so the caller
   *  can close any live WebSocket still authenticated with it, #65), or null if
   *  no such token belonged to this user. */
  revokeDeviceToken(userId: string, id: string): string | null {
    const row = this.db
      .query("SELECT token FROM device_tokens WHERE id=? AND user_id=?")
      .get(id, userId) as { token: string } | null;
    if (!row) return null;
    this.db.run("DELETE FROM device_tokens WHERE id=? AND user_id=?", [
      id,
      userId,
    ]);
    return row.token;
  }

  /** Delete device tokens unused for `maxAgeMs` (counting from creation if
   *  never used). Returns how many were removed. Runs on a leaked/forgotten
   *  token so it cannot live forever. */
  pruneStaleDeviceTokens(maxAgeMs = 30 * 24 * 60 * 60 * 1000): number {
    const cutoff = Date.now() - maxAgeMs;
    return this.db.run(
      "DELETE FROM device_tokens WHERE COALESCE(last_used_at, created_at) < ?",
      [cutoff],
    ).changes;
  }

  // --- API keys: third-party clients acting on a user's notes ---

  mintApiKey(userId: string, label: string): { id: string; key: string } {
    const id = crypto.randomUUID();
    const key = `chk_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
    this.db.run(
      "INSERT INTO api_keys (id, key, user_id, label, created_at) VALUES (?,?,?,?,?)",
      [id, key, userId, label, Date.now()],
    );
    return { id, key };
  }

  userForApiKey(key: string): string | null {
    if (!key.startsWith("chk_")) return null;
    const row = this.db
      .query("SELECT user_id FROM api_keys WHERE key=?")
      .get(key) as { user_id: string } | null;
    if (!row) return null;
    // record last use, throttled to ~once/min (powers "last used" in the UI)
    const now = Date.now();
    this.db.run(
      "UPDATE api_keys SET last_used_at=? WHERE key=? AND (last_used_at IS NULL OR last_used_at < ?)",
      [now, key, now - 60_000],
    );
    return row.user_id;
  }

  /** Keys for a user. Returns the full key (owner-only session) so the UI can
   *  mask it but still offer copy; the raw value is never rendered on screen. */
  listApiKeys(userId: string): {
    id: string;
    label: string;
    token: string;
    preview: string;
    createdAt: number;
    lastUsedAt: number | null;
  }[] {
    return (
      this.db
        .query(
          "SELECT id, key, label, created_at, last_used_at FROM api_keys WHERE user_id=? ORDER BY created_at DESC",
        )
        .all(userId) as {
        id: string;
        key: string;
        label: string;
        created_at: number;
        last_used_at: number | null;
      }[]
    ).map((r) => ({
      id: r.id,
      label: r.label,
      token: r.key,
      preview: `${r.key.slice(0, 12)}…${r.key.slice(-4)}`,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    }));
  }

  /** Revoke an API key by id. Returns the deleted RAW key (so the caller can
   *  close any live WebSocket still authenticated with it, #65), or null if no
   *  such key belonged to this user. */
  revokeApiKey(userId: string, id: string): string | null {
    const row = this.db
      .query("SELECT key FROM api_keys WHERE id=? AND user_id=?")
      .get(id, userId) as { key: string } | null;
    if (!row) return null;
    this.db.run("DELETE FROM api_keys WHERE id=? AND user_id=?", [id, userId]);
    return row.key;
  }

  // --- opt-in failure reports (telemetry; per-user isolated) ---

  /** Store a redacted failure report under the user's namespace. Idempotent
   *  on the client-supplied id (a retry of the same report is a no-op). */
  putFailureReport(userId: string, r: StoredFailureReport): void {
    this.db.run(
      `INSERT OR IGNORE INTO failure_reports
             (id, user_id, kind, tag, message, app_version, source, doc_hash, page_hash, context, occurred_at, created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        r.id,
        userId,
        r.kind,
        r.tag,
        r.message,
        r.appVersion,
        r.source,
        r.docHash ?? null,
        r.pageHash ?? null,
        r.context ?? null,
        r.occurredAt,
        Date.now(),
      ],
    );
    // Bound storage: keep only the newest N per user. Without this the table is
    // unbilled + uncapped (proved: ~25 GB/user/day), and the read side only ever
    // shows 200 anyway. Ring-buffer the reports instead of growing forever.
    this.db.run(
      `DELETE FROM failure_reports WHERE user_id=? AND id NOT IN (
         SELECT id FROM failure_reports WHERE user_id=? ORDER BY created_at DESC LIMIT 200)`,
      [userId, userId],
    );
  }

  /** A user's own failure reports, newest first (the "view my reports" UX). */
  listFailureReports(userId: string, limit = 200): FailureReportRow[] {
    return this.db
      .query(
        `SELECT id, kind, tag, message, app_version AS appVersion, source,
                        doc_hash AS docHash, page_hash AS pageHash, context,
                        occurred_at AS occurredAt, created_at AS createdAt
                 FROM failure_reports WHERE user_id=? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(userId, limit) as FailureReportRow[];
  }

  /** Clear a user's own reports; returns how many were removed. */
  clearFailureReports(userId: string): number {
    return this.db.run("DELETE FROM failure_reports WHERE user_id=?", [userId])
      .changes;
  }

  // ----- durability: backups (#38) -----

  /**
   * Take a consistent point-in-time backup into `destDir/<timestamp-seq>/`:
   * a VACUUM INTO snapshot of the DB (transaction-safe even under WAL) plus a
   * copy of the on-disk blob tree. Returns the created backup directory.
   */
  backup(destDir: string): string {
    const capsules = this.capsuleDirectory();
    if (capsules) this.reclaimOrphanRetentionCapsules(capsules);
    return publishBackup(this.db, this.filesDir, destDir, capsules, this.storageReserve);
  }

  /** Rotate through an archive whose publication this caller confirmed. */
  pruneBackups(destDir: string, keep: number, published: string): void {
    if (!existsSync(destDir) || keep < 0) return;
    // A newer archive can be visible before another publisher fsyncs the rename.
    // Do not count it toward retention until that publisher confirms publication.
    const through = basename(published);
    const dirs = readdirSync(destDir)
      .filter((n) => n <= through && /^\d{4}-\d{2}-\d{2}T.*-\d{6}$/.test(n))
      .sort();
    for (const old of dirs.slice(0, Math.max(0, dirs.length - keep))) {
      rmSync(join(destDir, old), { recursive: true, force: true });
    }
  }
}

export interface StoredFailureReport {
  id: string;
  kind: string;
  tag: string;
  message: string;
  appVersion: string;
  source: string;
  docHash?: string | null;
  pageHash?: string | null;
  /** small JSON string of non-sensitive context */
  context?: string | null;
  occurredAt: number;
}

export interface FailureReportRow extends StoredFailureReport {
  createdAt: number;
}
