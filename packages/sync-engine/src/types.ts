/**
 * Engine model types. Author numbers are file-local: everything persisted
 * refers to items as {authorUuid, clock} and resolves numeric ids per document.
 */

export interface ItemRef {
    authorUuid: string
    clock: number
}

/** The system layer has no entry in the author table. */
export interface LayerRef {
    authorUuid: string | null
    clock: number
}

/** The next stationary item in this native parent and the requested
 * order among the other insertions in the same gap. */
export interface PaintPosition {
    before: ItemRef | null
    /** Bound native target below this arrow, if the requested gap
     * could fall inside a single native group. Local placement only. */
    above?: ItemRef
    rank: number
}

export function itemRefKey(ref: ItemRef): string {
    return `${ref.authorUuid.toLowerCase()}:${ref.clock}`
}

export interface RenderedPart {
    /** Stable sub-part key, e.g. 'glyph:3', 'contour:2', 'whole'. */
    partKey: string
    /** Optional code-point length of one complete grapheme. Legacy default 1. */
    sourceLength?: number
    items: ItemRef[]
    /** Hash of the projected stroke geometry (idempotence check). */
    contentHash: string
}

const kinds = ['text', 'geo', 'arrow', 'line', 'draw-native', 'highlight', 'note', 'group'] as const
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
    /** A missing parent denotes the page, as on older canvases. */
    parentId?: string
    /** Native marks grouped in the browser keep their own layer and ID. */
    inkChildren?: { shapeId: string; item: ItemRef; index: string }[]
    /** A linked native pen stroke or photo may acquire a new placement ID.
     * Arrow endpoints refer to it without owning or repainting its ink. */
    inkTargets?: { shapeId: string; item: ItemRef }[]
    /** Also records the layer of a temporarily borderless, empty shape. */
    layer?: LayerRef
    /** Fractional paint order among siblings. */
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
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const clock = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < 2 ** 48
const itemRef = (value: unknown): value is ItemRef =>
    record(value) && typeof value.authorUuid === 'string' && uuid.test(value.authorUuid) && clock(value.clock) &&
    (value.clock > 0 || value.authorUuid !== '00000000-0000-0000-0000-000000000000')

function validParts(parts: unknown[], claimed: Set<string>): boolean {
    const keys = new Set<string>()
    const glyphs: [number, number][] = []
    for (const part of parts) {
        if (!record(part) || typeof part.partKey !== 'string' || keys.has(part.partKey) ||
            typeof part.contentHash !== 'string' || !Array.isArray(part.items)) return false
        keys.add(part.partKey)
        const length = part.sourceLength === undefined ? 1 : part.sourceLength
        if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1 || length >= 2 ** 32) return false
        const glyph = /^(?:label:)?glyph:(\d+)$/.exec(part.partKey)
        if (glyph) {
            const start = Number(glyph[1])
            if (start + length > 2 ** 32) return false
            glyphs.push([start, start + length])
        }
        for (const ref of part.items) {
            if (!itemRef(ref)) return false
            const key = itemRefKey(ref)
            if (claimed.has(key)) return false
            claimed.add(key)
        }
    }
    glyphs.sort(([a], [b]) => a - b)
    return glyphs.every(([start], i) => i === 0 || start >= glyphs[i - 1]![1])
}

export function isPageOverlay(overlay: unknown): overlay is OverlayDocument {
    if (!record(overlay) || Object.keys(overlay).some(key => key !== 'shapes' && key !== 'tombstones') || !Array.isArray(overlay.shapes)) return false
    if (overlay.tombstones !== undefined && (!record(overlay.tombstones) || !Object.values(overlay.tombstones).every(version))) return false
    if (new Set(overlay.shapes.map(shape => shape?.shapeId)).size !== overlay.shapes.length) return false
    const claimed = new Set<string>()
    return overlay.shapes.every(shape => record(shape) && typeof shape.shapeId === 'string' && shape.shapeId.length > 0 &&
        shapeKinds.has(shape.kind) &&
        (shape.browserIndex === undefined || typeof shape.browserIndex === 'string') &&
        (shape.opacity === undefined || typeof shape.opacity === 'number' && shape.opacity >= 0 && shape.opacity <= 1) &&
        (shape.coordinateSpace === undefined || shape.coordinateSpace === 'page') &&
        ['propsVersion', 'poseVersion', 'opacityVersion', 'browserIndexVersion'].every(key =>
            shape[key] === undefined || version(shape[key])) &&
        (shape.parentId === undefined || (typeof shape.parentId === 'string' && shape.parentId !== shape.shapeId)) &&
        (shape.layer === undefined || itemRef(shape.layer) || record(shape.layer) &&
            shape.layer.authorUuid === null && clock(shape.layer.clock) && shape.layer.clock > 0) &&
        (shape.inkChildren === undefined || (shape.kind === 'group' && Array.isArray(shape.inkChildren) &&
            shape.inkChildren.every(child => record(child) && typeof child.shapeId === 'string' &&
                typeof child.index === 'string' && itemRef(child.item)))) &&
        (shape.inkTargets === undefined || (shape.kind === 'arrow' && Array.isArray(shape.inkTargets) &&
            shape.inkTargets.length <= 2 && shape.inkTargets.every(target => record(target) &&
                typeof target.shapeId === 'string' && itemRef(target.item)))) &&
        'props' in shape && Number.isFinite(shape.x) && Number.isFinite(shape.y) && Number.isFinite(shape.rotation) &&
        (shape.state === 'live' || shape.state === 'detached') && version(shape.version) && typeof shape.renderRevision === 'string' &&
        Array.isArray(shape.rendered) && (shape.kind !== 'group' || !shape.rendered.length) &&
        validParts(shape.rendered, claimed))
}
