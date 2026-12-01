import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { CloudStore } from "./store";

const WINDOW_MS = 50 * 24 * 60 * 60 * 1000;

type Plan = "free" | "plus" | "unknown";
type Document = {
  id: string;
  type?: string;
  parent?: string;
  deleted?: boolean;
  pages?: { id: string }[];
};

type Evidence = {
  doc: string;
  sync?: { result: "complete" | "failed"; openedOnline: boolean; openedAt: number; completedAt: number; revision: string };
  tablet?: { revision: string; pendingEdits: boolean };
};

export interface ShadowInput {
  user: string;
  plan: Plan;
  now: number;
  capBytes: number;
  evidence?: Evidence[];
  /** The latest offline observations for this frozen cohort. */
  offlineOpens?: Array<{ doc: string; at: number }>;
  incoming?: { doc: string; bytes: number; class: "created" | "sources" };
  /** Separate, already restored and independently verified relay DB copies. */
  restoredBackups?: string[];
}

function digest(value: unknown): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validate(input: ShadowInput) {
  if (typeof input?.user !== "string" || !input.user || !["free", "plus", "unknown"].includes(input.plan)
    || !nonnegativeInteger(input.now) || !nonnegativeInteger(input.capBytes)
    || input.incoming && (!input.incoming.doc || !nonnegativeInteger(input.incoming.bytes)
      || !["created", "sources"].includes(input.incoming.class))) {
    throw new Error("Expected an account, effective plan, epoch milliseconds, and nonnegative byte cap");
  }
  if (new Set(input.evidence?.map(item => item.doc)).size !== (input.evidence?.length ?? 0)) {
    throw new Error("Provide at most one latest evidence record per document");
  }
}

function catalog(store: CloudStore, user: string) {
  const { documents } = JSON.parse(store.visibleDocuments(user)) as { documents: Document[] };
  const byId = new Map(documents.map(doc => [doc.id, doc]));
  return documents.filter(doc => {
    if (doc.type !== "notebook" && doc.type !== "pdf") return false;
    const visited = new Set<string>();
    for (let row: Document | undefined = doc; row; row = row.parent ? byId.get(row.parent) : undefined) {
      if (row.deleted || row.parent === "trash" || visited.has(row.id)) return false;
      visited.add(row.id);
    }
    return true;
  });
}

async function sourceDigest(ref: NonNullable<ReturnType<CloudStore["getFileRef"]>>) {
  const hasher = new Bun.CryptoHasher("sha256");
  let size = 0;
  const reader = Bun.file(ref.path).stream().getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      hasher.update(value);
    }
  } finally {
    reader.releaseLock();
  }
  const sha = hasher.digest("hex");
  if (size !== ref.size || sha !== ref.etag.replace(/^"|"$/g, "")) throw new Error("Source integrity mismatch");
  return sha;
}

async function documentState(store: CloudStore, user: string, doc: Document, sources: number) {
  if (!doc.pages?.length || new Set(doc.pages.map(page => page.id)).size !== doc.pages.length) return null;
  const ref = store.getFileRef(user, doc.id);
  const expectsSource = doc.type !== "notebook" || sources > 0;
  if (expectsSource && (!ref || ref.size <= 0 || ref.size !== sources)) return null;
  const source = ref ? await sourceDigest(ref) : null;
  const pages = [];
  for (const page of doc.pages) {
    const body = store.readRecoveryPage(user, doc.id, page.id, null, null)?.body;
    if (!body || body.missingAssets.length) return null;
    const required = new Map(body.assets.map(asset => [asset.name, asset.sha256]));
    const assets = store.listAssets(user, doc.id, page.id).map(name => {
      const bytes = store.getAsset(user, doc.id, page.id, name);
      if (!bytes) throw new Error("Missing page asset");
      const sha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      if (required.has(name) && sha !== required.get(name)) throw new Error("Page asset integrity mismatch");
      return [name, sha];
    });
    pages.push({
      page: page.id, native: body.nativeSha256, assets,
      editable: [body.revision, body.overlay],
    });
  }
  // Tablet receipt binds exactly the native bytes and all captured assets.
  // The independently restored relay copy must also match the editable overlay and history.
  const native = digest([doc.type, doc.pages, source, pages.map(page => [page.native, page.assets])]);
  const editable = digest([native, ref?.mime, pages.map(page => page.editable)]);
  return { native, editable };
}

function completeSync(record: Evidence | undefined, revision: string | undefined, now: number) {
  const sync = record?.sync;
  return sync?.result === "complete" && sync.openedOnline === true && revision && sync.revision === revision
    && nonnegativeInteger(sync.openedAt) && nonnegativeInteger(sync.completedAt)
    && sync.openedAt <= sync.completedAt && sync.completedAt <= now
    ? sync.completedAt : null;
}

function bytesOf(row: { created: number; sources: number }) {
  return row.created + row.sources;
}

export async function runRetentionShadow(dbPath: string, input: ShadowInput) {
  validate(input);
  const primary = realpathSync(dbPath);
  const backups = (input.restoredBackups ?? []).map(path => realpathSync(path));
  if (backups.includes(primary) || new Set(backups).size !== backups.length) {
    throw new Error("Restored backups must be different offline database copies");
  }
  const stores: CloudStore[] = [];
  const open = (path: string) => {
    const store = new CloudStore(path, { readOnly: true });
    stores.push(store);
    return store;
  };
  try {
    const live = open(primary);
    if (live.isAccountFenced(input.user)) throw new Error("Account is fenced");
    const usedBytes = live.usageTotal(input.user);
    const usage = live.documentUsage(input.user);
    const incoming = input.incoming;
    const replaced = incoming?.class === "sources" ? usage.get(incoming.doc)?.sources ?? 0 : 0;
    const growth = (incoming?.bytes ?? 0) - replaced;
    const needed = input.capBytes > 0 ? Math.max(0, usedBytes + growth - input.capBytes) : 0;
    const restored = backups.map(path => {
      const store = open(path);
      return { store, catalog: new Map(catalog(store, input.user).map(doc => [doc.id, doc])), usage: store.documentUsage(input.user) };
    });
    const byDoc = new Map((input.evidence ?? []).map(item => [item.doc, item]));
    const residentPages = live.documentStoredPages(input.user);
    const docs = [];
    const eligibleSources = new Set<string>();
    for (const doc of catalog(live, input.user)) {
      const sizes = usage.get(doc.id) ?? { created: 0, sources: 0, payload: 0 };
      const archivedBytes = restored.reduce((sum, backup) => sum + bytesOf(backup.usage.get(doc.id) ?? {
        created: 0, sources: 0,
      }), 0);
      const archivedPayloadBytes = restored.reduce((sum, backup) => sum + (backup.usage.get(doc.id)?.payload ?? 0), 0);
      const record = byDoc.get(doc.id);
      let status = "activity-unproven";
      let revision: string | undefined;
      let lastCompletedAt: number | null = null;
      let browserReady = false;
      try {
        const state = await documentState(live, input.user, doc, sizes.sources);
        if (state) {
          browserReady = true;
          revision = state.native;
        }
        lastCompletedAt = completeSync(record, revision, input.now);
        const knownPages = new Set(doc.pages?.map(page => page.id));
        const orphanedPages = [...(residentPages.get(doc.id) ?? [])].some(page => !knownPages.has(page));
        const expired = lastCompletedAt !== null && input.now - lastCompletedAt >= WINDOW_MS;
        if (input.plan === "plus") status = "plus-no-cutoff";
        else if (input.plan === "unknown") status = "plan-unproven";
        else if (!state || orphanedPages || !bytesOf(sizes)) status = "hosted-state-unproven";
        else if (lastCompletedAt === null) status = "activity-unproven";
        else if (!expired && !(needed && sizes.sources)) status = "recent";
        else if (record?.tablet?.revision !== revision || record?.tablet?.pendingEdits !== false) status = "tablet-unproven";
        else if (input.incoming?.doc === doc.id) status = "incoming-document";
        else {
          status = expired ? "independent-history-unproven" : "recent";
          const history = live.documentHistoryDigest(input.user, doc.id);
          for (const backup of restored) {
            const archived = backup.catalog.get(doc.id);
            if (!archived || !isDeepStrictEqual(doc, archived)) continue;
            try {
              const restoredState = await documentState(backup.store, input.user, archived, backup.usage.get(doc.id)?.sources ?? 0);
              if (restoredState?.editable === state.editable
                && backup.store.documentHistoryDigest(input.user, doc.id) === history) {
                if (expired) status = "window-candidate";
                else eligibleSources.add(doc.id);
                break;
              }
            } catch {
              // An unreadable archive cannot certify an otherwise healthy hosted copy.
            }
          }
        }
      } catch {
        // Missing and corrupt state may be recoverable somewhere else. Treat
        // it as unknown, without revealing file paths in the report.
        status = "hosted-state-unproven";
        browserReady = false;
      }
      const expiredAt = lastCompletedAt === null ? null : lastCompletedAt + WINDOW_MS;
      const offlineOpens = status !== "window-candidate" || expiredAt === null ? 0
        : (input.offlineOpens ?? []).filter(open =>
          open.doc === doc.id && nonnegativeInteger(open.at) && open.at >= expiredAt && open.at <= input.now).length;
      docs.push({
        doc: doc.id, type: doc.type, meteredBytes: bytesOf(sizes), sourceBytes: sizes.sources,
        archivedBytes, archivedPayloadBytes, storedPayloadBytes: sizes.payload,
        revision, lastCompletedAt, browserReady, status, offlineOpens,
      });
    }

    const wouldRotate = incoming?.class === "sources" && needed
      ? live.previewSourceRotation(input.user, incoming.doc, needed) ?? [] : [];
    const rotationBytes = wouldRotate.reduce((bytes, item) => bytes + item.size, 0);
    const candidates = docs.filter(doc => doc.status === "window-candidate");
    const candidateBytes = candidates.reduce((bytes, doc) => bytes + doc.meteredBytes, 0);
    const remaining = needed - candidateBytes;
    const pressureRotation = incoming && remaining > 0 && eligibleSources.size
      ? live.previewSourceRotation(input.user, incoming.doc, remaining, eligibleSources) ?? [] : [];
    const pressureBytes = pressureRotation.reduce((bytes, source) => bytes + source.size, 0);
    const archivedPressureBytes = pressureRotation.reduce((sum, source) =>
      sum + restored.reduce((bytes, backup) => bytes + (backup.usage.get(source.doc)?.sources ?? 0), 0), 0);
    const admission = (reclaimed: number) => !incoming ? "not-requested"
      : reclaimed >= needed ? "fits" : "pause";
    return {
      plan: input.plan, usedBytes, capBytes: input.capBytes, needed, docs,
      capOnly: { wouldRotate, reclaimedMeteredBytes: rotationBytes, admission: admission(rotationBytes) },
      window: {
        candidates: candidates.map(doc => doc.doc), wouldRotate: pressureRotation,
        reclaimedMeteredBytes: candidateBytes + pressureBytes,
        reclaimablePayloadBytes: candidates.reduce((bytes, doc) => bytes + doc.storedPayloadBytes, pressureBytes),
        retainedBackupMeteredBytes: candidates.reduce((bytes, doc) => bytes + doc.archivedBytes, archivedPressureBytes),
        retainedBackupPayloadBytes: candidates.reduce((bytes, doc) => bytes + doc.archivedPayloadBytes, archivedPressureBytes),
        offlineOpensNeedingTablet: candidates.reduce((count, doc) => count + doc.offlineOpens, 0),
        admission: admission(candidateBytes + pressureBytes),
      },
    };
  } finally {
    for (const store of stores.reverse()) store.close();
  }
}

if (import.meta.main) {
  const [db, scenario, ...extra] = Bun.argv.slice(2);
  if (!db || !scenario || extra.length) {
    console.error("Usage: bun run --cwd apps/cloud retention-shadow /offline-copy/weft.db /path/to/scenario.json");
    process.exit(2);
  }
  const result = await runRetentionShadow(db, await Bun.file(scenario).json());
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}
