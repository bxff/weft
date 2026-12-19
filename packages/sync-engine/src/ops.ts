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
    other: Pick<OverlayShape, 'browserIndex' | 'browserIndexVersion' | 'version' | 'parentId'> | undefined,
    deletedAt?: OpVersion,
): OverlayShape {
    const order = (s: NonNullable<typeof other>) => {
        const version = s.browserIndexVersion ?? s.version
        if (s.browserIndex === undefined || (deletedAt &&
            (compareVersion(version, deletedAt) <= 0 || compareVersion(s.version, deletedAt) <= 0))) return
        return { index: s.browserIndex, version }
    }
    const current = order(shape)
    const incoming = other && other.parentId === shape.parentId && order(other)
    if (incoming && (!current || compareVersion(incoming.version, current.version) > 0))
        return { ...shape, browserIndex: incoming.index, browserIndexVersion: incoming.version }
    if (current || (shape.browserIndex === undefined && shape.browserIndexVersion === undefined)) return shape
    const { browserIndex, browserIndexVersion, ...rest } = shape
    return rest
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
        if (opacity === undefined || (deletedAt &&
            (compareVersion(version, deletedAt) <= 0 || compareVersion(source.version, deletedAt) <= 0))) return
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
