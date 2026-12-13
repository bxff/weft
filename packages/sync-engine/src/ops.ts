import type { OpVersion, OverlayDocument, OverlayShape } from './types'

const EPOCH_VERSION: OpVersion = { ts: 0, actor: '' }

export function compareVersion(
    a: OpVersion | undefined,
    b: OpVersion | undefined,
): number {
    const av = a ?? EPOCH_VERSION
    const bv = b ?? EPOCH_VERSION
    if (av.ts !== bv.ts) return av.ts - bv.ts
    if (av.actor === bv.actor) return 0
    return av.actor > bv.actor ? 1 : -1
}

export function currentObjectVersion(overlay: OverlayDocument, id: string): OpVersion | null {
    const live = overlay.shapes.find((s) => s.shapeId === id)
    if (live) return live.version
    return overlay.tombstones?.[id] ?? null
}

/** A metadata-only reorder cannot replace the shape's accepted content. */
export function mergeBrowserOrder(
    shape: OverlayShape,
    other: Pick<OverlayShape, 'browserIndex' | 'browserIndexVersion' | 'version'> | undefined,
): OverlayShape {
    if (other?.browserIndex === undefined) return shape
    const incoming = other.browserIndexVersion ?? other.version
    if (shape.browserIndex !== undefined && compareVersion(incoming, shape.browserIndexVersion ?? shape.version) <= 0) {
        return shape
    }
    return { ...shape, browserIndex: other.browserIndex, browserIndexVersion: incoming }
}

export function shapeOpacity(value: unknown): number | undefined {
    return typeof value === 'number' && value >= 0 && value <= 1 ? value : undefined
}

/** Merge the most recent explicit browser opacity independently of geometry. */
export function mergeShapeOpacity(
    shape: OverlayShape,
    other: Pick<OverlayShape, 'kind' | 'version' | 'opacity' | 'opacityVersion'> | undefined,
    deletedAt: OpVersion | undefined,
): OverlayShape {
    const write = (source: NonNullable<typeof other>) => {
        const opacity = shapeOpacity(source.opacity)
        const version = source.opacityVersion ?? source.version
        if (opacity === undefined || compareVersion(version, source.version) > 0 ||
            (deletedAt && compareVersion(version, deletedAt) <= 0)) return undefined
        return { opacity, version }
    }
    const current = write(shape)
    const incoming = other?.kind === shape.kind ? write(other) : undefined
    if (incoming && (!current || compareVersion(incoming.version, current.version) > 0)) {
        return { ...shape, opacity: incoming.opacity, opacityVersion: incoming.version }
    }
    if (current || (shape.opacity === undefined && shape.opacityVersion === undefined)) return shape
    const next = { ...shape }
    delete next.opacity
    delete next.opacityVersion
    return next
}

/** Merge content, order, opacity and tombstones using their own edit clocks. */
export function mergeOverlayDocuments(
    local: OverlayDocument,
    incoming: OverlayDocument,
): OverlayDocument {
    const out: OverlayDocument = { shapes: [], tombstones: {} }
    const ids = new Set([
        ...Object.keys(local.tombstones ?? {}),
        ...Object.keys(incoming.tombstones ?? {}),
    ])
    for (const id of ids) {
        const a = local.tombstones?.[id] ?? null
        const b = incoming.tombstones?.[id] ?? null
        out.tombstones![id] = a && b ? (compareVersion(a, b) >= 0 ? a : b) : (a ?? b)!
    }
    const incomingById = new Map(incoming.shapes.map((s) => [s.shapeId, s]))
    const place = (shape: OverlayShape, previous?: OverlayShape) => {
        const t = out.tombstones![shape.shapeId]
        if (t && compareVersion(t, shape.version) >= 0) return // a newer-or-equal delete wins
        out.shapes.push(mergeBrowserOrder(mergeShapeOpacity(shape, previous, t), previous))
    }
    const seen = new Set<string>()
    for (const l of local.shapes) {
        seen.add(l.shapeId)
        const r = incomingById.get(l.shapeId)
        const incomingWins = r && compareVersion(r.version, l.version) > 0
        place(incomingWins ? r : l, incomingWins ? l : r)
    }
    for (const r of incoming.shapes) {
        if (!seen.has(r.shapeId)) place(r)
    }
    return out
}
