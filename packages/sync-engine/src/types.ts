/**
 * Engine model types. Author numbers are file-local: everything persisted
 * refers to items as {authorUuid, clock} and resolves numeric ids per document.
 */

export interface ItemRef {
    authorUuid: string
    clock: number
}

export function itemRefKey(ref: ItemRef): string {
    return `${ref.authorUuid.toLowerCase()}:${ref.clock}`
}

export interface RenderedPart {
    /** Stable sub-part key, e.g. 'glyph:3', 'contour:2', 'whole'. */
    partKey: string
    items: ItemRef[]
    /** Hash of the projected stroke geometry (idempotence check). */
    contentHash: string
}

const kinds = ['text', 'geo', 'arrow', 'line', 'draw-native', 'highlight', 'note'] as const
export type OverlayShapeKind = typeof kinds[number]
const shapeKinds = new Set<unknown>(kinds)

/**
 * Wall-clock LWW version. `ts` = client wall-clock ms at edit time, `actor` =
 * the minting clientId. Concurrent edits to the same object id converge on
 * the higher `ts`, ties broken on the higher `actor` string. Total order
 * lives in ops.ts (`compareVersion`).
 */
export interface OpVersion {
    ts: number
    actor: string
}

export interface OverlayShape {
    /** tldraw shape id — minted once, stable across reloads. */
    shapeId: string
    kind: OverlayShapeKind
    /** Full tldraw props snapshot (semantic source of truth). */
    props: unknown
    /** An edit to the other field keeps this field's writer. Missing means version. */
    propsVersion?: OpVersion
    poseVersion?: OpVersion
    x: number
    y: number
    rotation: number
    /** New browser transforms are page-relative, including shapes in local containers. */
    coordinateSpace?: 'page'
    /** Browser shape opacity. Legacy records may omit it. */
    opacity?: number
    /** Opacity changes independently of geometry. Older records use the shape version. */
    opacityVersion?: OpVersion
    /** Fractional paint order for a page-root browser shape. */
    browserIndex?: string
    /** Independent order clock. Older records use the shape version. */
    browserIndexVersion?: OpVersion
    rendered: RenderedPart[]
    /** Hash of (props,x,y,rotation) that produced `rendered`. */
    renderRevision: string
    state: 'live' | 'detached'
    /** Wall-clock LWW version of the edit that produced this shape. */
    version: OpVersion
}

export interface OverlayDocument {
    /** Live (renderable) shapes, keyed by shapeId. */
    shapes: OverlayShape[]
    /**
     * Last delete per shape id. Only a newer upsert can recreate the shape.
     * Retain the boundary after recreation so late metadata writes from the
     * previous lifetime cannot modify the new shape.
     */
    tombstones?: Record<string, OpVersion>
}


const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
const version = (value: unknown) => record(value) && Number.isFinite(value.ts) && typeof value.actor === 'string'

export function isPageOverlay(overlay: unknown): overlay is OverlayDocument {
    if (!record(overlay) || Object.keys(overlay).some(key => key !== 'shapes' && key !== 'tombstones') || !Array.isArray(overlay.shapes)) return false
    if (overlay.tombstones !== undefined && (!record(overlay.tombstones) || !Object.values(overlay.tombstones).every(version))) return false
    if (new Set(overlay.shapes.map(shape => shape?.shapeId)).size !== overlay.shapes.length) return false
    return overlay.shapes.every(shape => record(shape) && typeof shape.shapeId === 'string' && shapeKinds.has(shape.kind) &&
        ['propsVersion', 'poseVersion', 'opacityVersion', 'browserIndexVersion'].every(key =>
            shape[key] === undefined || version(shape[key])) &&
        'props' in shape && Number.isFinite(shape.x) && Number.isFinite(shape.y) && Number.isFinite(shape.rotation) &&
        (shape.state === 'live' || shape.state === 'detached') && version(shape.version) && typeof shape.renderRevision === 'string' &&
        Array.isArray(shape.rendered) && shape.rendered.every(part => record(part) && typeof part.partKey === 'string' &&
            typeof part.contentHash === 'string' && Array.isArray(part.items) && part.items.every(item =>
                record(item) && typeof item.authorUuid === 'string' && Number.isSafeInteger(item.clock))))
}
