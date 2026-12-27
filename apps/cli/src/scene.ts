import { Schema } from 'effect'
import { encode } from 'fast-png'
import type { Notebook } from '../../../device/revisions/client'
import { RESERVED_CLOCK_FLOOR } from '../../../packages/rm-format/src/crdt-id'
import {
    crdtIdEquals, crdtIdKey, imageMoveOrigin, isEndMarker, PenColor, ROOT_ID,
    type CrdtId, type SceneItem, type SceneLineItemBlock,
} from '../../../packages/rm-format/src/index'
import { rasterizePaperProInk, readViewerInkArgb, supportsPaperProInk } from '../../../packages/rm-ink/src/paper-pro'
import { notebookPaper, notebookWidth } from '../../../packages/rm-ink/src/sheet'
import { RM_SCALE } from '../../../packages/rm-ink/src/pen'
import { layerKey, RefResolver } from '../../../packages/sync-engine/src/refs'
import { itemRefKey } from '../../../packages/sync-engine/src/types'
import { matchesProjection, shapeDetails } from './shapes'
import { colors, pens } from './planner'

const coordinate = Schema.Finite.check(Schema.isBetween({ minimum: -100000, maximum: 100000 }))
const pixels = Schema.Int.check(Schema.isBetween({ minimum: 32, maximum: 1600 }))
export const viewport = Schema.Struct({
    x: coordinate, y: coordinate, width: pixels, height: pixels,
    scale: Schema.Finite.check(Schema.isBetween({ minimum: 0.05, maximum: 3 })),
}).annotate({ description: 'Native top-left x,y, PNG width and height in pixels, pixels per native unit' })

type Page = Awaited<ReturnType<Notebook['page']>>
type Bounds = { left: number; top: number; right: number; bottom: number }

function include(bounds: Bounds | null, x: number, y: number): Bounds {
    if (!bounds) return { left: x, top: y, right: x, bottom: y }
    bounds.left = Math.min(bounds.left, x)
    bounds.top = Math.min(bounds.top, y)
    bounds.right = Math.max(bounds.right, x)
    bounds.bottom = Math.max(bounds.bottom, y)
    return bounds
}

function union(bounds: Bounds | null, other: Bounds | null): Bounds | null {
    return other ? include(include(bounds, other.left, other.top), other.right, other.bottom) : bounds
}

// Match the editor's initial page fit without a stored browser camera.
// All decoded notebook pages use a centered horizontal origin.
function geometry({ doc, source }: Page, inkBounds: Bounds | null, images: Bounds | null, paintBounds: Bounds | null) {
    const { pro, paperSize } = notebookPaper(doc.blocks)
    const background = source && source.fileIndex !== null ? source : null
    const maxY = Math.max(inkBounds?.bottom ?? 0, images?.bottom ?? 0)
    const width = background ? background.zoom?.pageWidth ?? 1404 : notebookWidth(pro)
    const height = background ? Math.max(background.zoom?.pageHeight ?? 1872, maxY + 60) : Math.max(2954, maxY + 400)
    const left = -width / 2
    const bounds = { left, top: 0, right: left + width, bottom: height }
    // Include off-sheet ink where possible. Very long pages need extra crops.
    const fit = union({ ...bounds }, paintBounds)!
    const scale = Math.max(0.05, Math.min(0.5, 1600 / (fit.right - fit.left), 1600 / (fit.bottom - fit.top)))
    const size = (n: number) => Math.max(32, Math.min(1600, Math.ceil(n * scale)))
    const defaultViewport = { x: Math.max(-100000, fit.left), y: Math.max(-100000, fit.top),
        width: size(fit.right - fit.left), height: size(fit.bottom - fit.top), scale }
    return { centered: true, bounds, paperSize, inkBounds, paintBounds, defaultViewport,
        source: background && { type: background.docType, fileIndex: background.fileIndex, zoom: background.zoom } }
}

// Native sequence ordering treats every zero-clock origin as unbound,
// even if its author slot is nonzero. Only real, resolved IDs can prove
// a link. System-authored marks still have ordinary positive clocks.
function knownId(refs: RefResolver, id: CrdtId) {
    return Number.isSafeInteger(id.part2) && id.part2 > 0 && id.part2 < RESERVED_CLOCK_FLOOR &&
        Number.isInteger(id.part1) && id.part1 >= 0 && id.part1 <= 0xffff && !!refs.toRef(id)
}

// The native writer keeps a placement in its own gap on a directly
// linked chain. Permit simple appends and replacements directly before
// their tombstones. Concurrent gaps and compact erasures need separate saves.
function follows(refs: RefResolver, previous: SceneLineItemBlock | null | undefined, block: SceneLineItemBlock) {
    if (previous === null || block.deletedLength > 1 || !knownId(refs, block.itemId)) return false
    const line = block.line
    if (line && (block.emptyMoveId || !knownId(refs, line.timestamp) || line.moveId && !knownId(refs, line.moveId)))
        return false
    if (!previous) return isEndMarker(block.leftId)
    if (isEndMarker(previous.rightId)) return crdtIdEquals(previous.itemId, block.leftId)
    return crdtIdEquals(previous.rightId, block.itemId) && crdtIdEquals(previous.leftId, block.leftId)
}

// Author slots can change on every replay. Expose portable references, even on
// detached browser objects. A projected line is rendered only as native ink.
export function scene(page: Page) {
    const { doc, overlay, source, template } = page
    const refs = new RefResolver(doc)
    let ambiguous = refs.ambiguousAuthors
    // Tombstoning is global, even across layers and non-line placements.
    const placements = new Set<string>()
    const lines = new Map<string, SceneLineItemBlock>()
    const otherItems = new Set<string>()
    const moveOrigins = new Set<string>()
    const nested = new Set<string>()
    const tails = new Map<string, SceneLineItemBlock | null>()
    for (const block of doc.blocks) {
        if (!('itemId' in block)) continue
        const id = crdtIdKey(block.itemId)
        const parent = crdtIdKey(block.parentId)
        tails.set(parent, block.type === 'sceneLineItem' && follows(refs, tails.get(parent), block) ? block : null)
        if (block.type === 'sceneGroupItem' || block.type === 'sceneTombstoneItem') {
            otherItems.add(id)
            if (block.type === 'sceneGroupItem' && block.nodeId && !crdtIdEquals(block.parentId, ROOT_ID))
                nested.add(crdtIdKey(block.nodeId))
            continue
        }
        if (placements.has(id)) ambiguous = true
        placements.add(id)
        if (block.type === 'sceneLineItem') lines.set(id, block)
        const origin = block.type === 'sceneLineItem' ? block.line?.moveId :
            block.type === 'sceneImageItem' && block.image && imageMoveOrigin(block.extraValueData)
        if (origin) moveOrigins.add(crdtIdKey(origin))
    }
    // Placement lookup is global. A duplicate on a neighbor can make the
    // writer append the moved stroke at the front even if its own ID is unique.
    for (const id of otherItems) {
        const line = lines.get(id)
        if (line) tails.set(crdtIdKey(line.parentId), null)
    }
    const owned = new Map<string, string>()
    const protectedIds = new Set<string>()
    const linked = new Set<string>()
    for (const shape of overlay.shapes) {
        if (shape.parentId || shape.kind === 'group') protectedIds.add(shape.shapeId)
        for (const child of [...shape.inkChildren ?? [], ...shape.inkTargets ?? []]) {
            protectedIds.add(shape.shapeId)
            linked.add(itemRefKey(child.item))
        }
        const links = (shape.props as { weftArrowLinks?: unknown } | null)?.weftArrowLinks
        if (Array.isArray(links)) {
            protectedIds.add(shape.shapeId)
            for (const link of links) if (typeof link?.toId === 'string') protectedIds.add(link.toId)
        }
        for (const part of shape.rendered) for (const item of part.items) {
            const key = itemRefKey(item)
            if (owned.has(key)) {
                protectedIds.add(owned.get(key)!)
                protectedIds.add(shape.shapeId)
            }
            owned.set(key, shape.shapeId)
        }
    }
    const layers = [], strokes = []
    const repeatable = new Set<string>()
    const projections = new Map<string, { strokeIds: string[]; bounds: Bounds | null }>()
    const warnings = new Set<string>()
    let omitted = 0, inkBounds: Bounds | null = null, paintBounds: Bounds | null = null, images: Bounds | null = null
    function omit(reason: string) {
        omitted++
        warnings.add(reason)
    }
    function skip(item: SceneItem) {
        if (item.kind === 'image') {
            const v = item.vertices
            for (let i = 0; i + 1 < v.length; i += 4) images = include(images, v[i]!, v[i + 1]!)
            omit('Embedded images omitted.')
        } else if (item.kind === 'group') {
            omit(item.anchorId ? 'Text-anchored groups omitted.' : 'Nested groups omitted.')
        } else if (item.kind === 'glyphRange') omit('Text highlights omitted.')
        else omit('Items outside native layers omitted.')
    }
    if (ambiguous) warnings.add('Duplicate author or item IDs. Ink is read-only on this page.')
    const tree = doc.tree()
    for (const [membership, group] of tree.root.children.entries()) {
        if (group.kind !== 'group') { skip(group); continue }
        const ref = refs.toLayerRef(group.nodeId)
        if (!ref) warnings.add('A layer has a missing or ambiguous author and is read-only. Reopen the page after syncing.')
        const layer = {
            id: ref?.authorUuid ? itemRefKey({ ...ref, authorUuid: ref.authorUuid }) : crdtIdKey(group.nodeId),
            name: group.label?.value ?? '', visible: group.visible?.value ?? true,
            editable: !!ref && !ambiguous && !group.anchorId, ref,
        }
        layers.push(layer)
        const groupKey = crdtIdKey(group.nodeId)
        const tail = tails.get(groupKey)
        const parent = ref && group.visible && !nested.has(groupKey) &&
            knownId(refs, membership) && knownId(refs, group.nodeId) &&
            tail && isEndMarker(tail.rightId) && refs.toLayerId(ref)
        if (group.anchorId) { if (layer.visible) skip(group); continue }
        for (const [itemId, line] of group.children.entries()) {
            if (line.kind !== 'line') { if (layer.visible) skip(line); continue }
            const ref = refs.toRef(itemId)
            const id = ref ? itemRefKey(ref) : crdtIdKey(itemId)
            const key = crdtIdKey(itemId)
            const block = lines.get(key)
            const argb = block?.extraValueData.length ? readViewerInkArgb(block.extraValueData) : undefined
            const shapeId = ref ? owned.get(itemRefKey(ref)) : undefined
            // Moving appends a v2 line. Floating samples and opaque extensions
            // cannot safely be converted. Keep them inspectable and protected.
            const supported = supportsPaperProInk(line.tool, line.color, argb)
            // Only tag 8 (two-byte tag plus uint32) is understood. Never
            // treat trailing data or a projected object as custom native ink.
            const custom = line.color === PenColor.HIGHLIGHT && argb !== undefined &&
                block?.extraValueData.length === 6 && shapeId === undefined
            const writable = layer.editable && layer.visible && !!ref && !linked.has(id) && supported &&
                block?.version.current === 2 && !block.extraData.length && (!block.extraValueData.length || custom)
            const editable = writable && shapeId === undefined
            // Only an untagged, independent placement can accept a private
            // series of moves. Check the portable IDs in both directions.
            const local = editable && parent && refs.toId(ref)
            if (editable && local && parent && crdtIdEquals(local, block.itemId) &&
                crdtIdEquals(parent, block.parentId) && block.line === line && !block.headerExtension?.length &&
                !block.extraValueData.length && !line.moveId && !moveOrigins.has(key))
                repeatable.add(id)
            if (!writable && shapeId !== undefined) protectedIds.add(shapeId)
            let bounds: Bounds | null = null
            for (const { x, y, width } of line.points) {
                bounds = include(bounds, x, y)
                // Keep centerline bounds for selection. Fit the overview to
                // the brush footprint with room for the antialiased edge.
                if (layer.visible) {
                    const pad = width / 4 + 4
                    paintBounds = include(include(paintBounds, x - pad, y - pad), x + pad, y + pad)
                }
            }
            if (layer.visible) {
                inkBounds = union(inkBounds, bounds)
                if (!supported) omit('Unsupported pens or colors omitted.')
            }
            if (shapeId !== undefined) {
                const projection = projections.get(shapeId) ?? { strokeIds: [], bounds: null }
                projection.strokeIds.push(id)
                projection.bounds = union(projection.bounds, bounds)
                projections.set(shapeId, projection)
            }
            strokes.push({ id, layer: layer.id, ref, editable, visible: layer.visible, line, bounds, supported,
                shapeId, ...(argb !== undefined && { argb }) })
        }
    }
    const byId = new Map(strokes.map(stroke => [stroke.id, stroke.layer]))
    const layerRefs = new Map(layers.map(layer => [layer.id, layer.ref]))
    const order = new Map(strokes.map((stroke, i) => [stroke.id, i]))
    const byRef = new Map(strokes.flatMap(s => s.ref && s.shapeId ? [[itemRefKey(s.ref), s.line] as const] : []))
    const shapes = overlay.shapes.map(record => {
        const { shapeId, kind, state, x, y, rotation, coordinateSpace, rendered } = record
        const { strokeIds, bounds } = projections.get(shapeId) ?? { strokeIds: [], bounds: null }
        const expected = rendered.flatMap(part => part.items.map(itemRefKey))
        const intact = strokeIds.length > 0 && expected.length === strokeIds.length &&
            strokeIds.every((id, i) => expected[i] === id)
        if (!intact && kind !== 'group')
            omit('Browser shapes with missing or reordered native projections may be incomplete.')
        // Legacy local transforms cannot be resolved without the browser parent.
        const known = coordinateSpace === 'page'
        const layer = byId.get(strokeIds[0]!)
        let fields
        const savedLayer = record.layer
        const actualLayer = layer && layerRefs.get(layer)
        if (known && intact && state === 'live' && !protectedIds.has(shapeId) &&
            actualLayer && (!savedLayer || layerKey(savedLayer) === layerKey(actualLayer)) &&
            strokeIds.every(id => byId.get(id) === layer)) {
            try {
                const details = shapeDetails(record)
                if (details && matchesProjection(record, key => byRef.get(key))) fields = details
            } catch { /* Unsupported browser shapes remain inspectable. */ }
        }
        return { shapeId, kind, state, editable: !!fields, layer, fields, strokeIds, bounds,
            x: known ? x / RM_SCALE : null, y: known ? y / RM_SCALE : null, rotation: known ? rotation : null }
    })
    // Replayed overlays are keyed by shape ID. Match the actual paint order.
    shapes.sort((a, b) => (order.get(a.strokeIds[0]!) ?? strokes.length) - (order.get(b.strokeIds[0]!) ?? strokes.length))
    if (tree.rootText?.items.entries().some(([, value]) => typeof value === 'string' && value.trim()))
        omit('Native typed text omitted.')
    if (source && source.fileIndex !== null) omit(source.docType === 'pdf' ? 'PDF background omitted.' : 'EPUB background omitted.')
    if (template && template !== 'Blank') omit('Paper template omitted.')
    if (doc.blocks.some(b => b.type === 'raw')) omit('Unrecognized native blocks omitted.')
    return { layers, strokes, shapes, overlay, ambiguous, repeatable, geometry: geometry(page, inkBounds, images, paintBounds),
        omitted, warnings: [...warnings], complete: omitted === 0 }
}

type Scene = ReturnType<typeof scene>
export function describeStroke({ id, layer, editable, visible, line, argb, shapeId, bounds }: Scene['strokes'][number]) {
    return { id, layer, editable, visible, shapeId,
        brush: Object.keys(pens).find(k => pens[k as keyof typeof pens] === line.tool) ?? line.tool,
        color: Object.keys(colors).find(k => colors[k as keyof typeof colors] === line.color) ?? line.color,
        argb, thicknessScale: line.thicknessScale, startingLength: line.startingLength, samples: line.points.length, bounds }
}

export function render(page: Page, crop?: typeof viewport.Type) {
    const view = scene(page)
    const ink = view.strokes.filter(s => s.visible && s.supported)
    const selected = crop ?? view.geometry.defaultViewport
    const { width, height, scale, x, y } = selected
    // Shader spans address pixels on the tile grid, even for fractional pans.
    const data = rasterizePaperProInk(ink, { width, height, scale, x: -x * scale, y: -y * scale,
        shaderGrid: { x: Math.round(-x * scale), y: Math.round(-y * scale), width: 810, height: 1080 },
    })
    const png = encode({ width, height, data, channels: 4, depth: 8 })
    const bounds = { left: x, top: y, right: x + width / scale, bottom: y + height / scale }
    const { paintBounds: inkBounds } = view.geometry
    const clipped = !crop && inkBounds && (inkBounds.left < bounds.left || inkBounds.top < bounds.top ||
        inkBounds.right > bounds.right || inkBounds.bottom > bounds.bottom)
    if (clipped) view.warnings.push('The default viewport cannot fit all ink. Request additional crops using inkBounds.')
    return { png: Buffer.from(png).toString('base64'), viewport: selected, bounds,
        omitted: view.omitted, warnings: view.warnings, complete: view.complete && !clipped }
}
