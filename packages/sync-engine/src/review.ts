import {
    RmDocument, crdtIdEquals, crdtIdKey, tombstoneItem, type CrdtId, type Line, type SceneLineItemBlock,
} from '@weft/rm-format'
import { directionByte, RM_SCALE } from '@weft/rm-ink/pure'
import { layerIdToRef, layerRefToId } from './apply-ops'
import { PaintEdit } from './paint-order'
import { RefResolver } from './refs'
import { sameBytes } from './storage'
import { isPageOverlay, itemRefKey, type ItemRef, type OverlayDocument, type OverlayShape } from './types'

export interface ShapeChoice {
    shapeId: string
    /** Desired semantic content, browser style and page-relative pose. */
    shape: OverlayShape | null
    /** Native page of the selected content. Required for any rendered marks. */
    sourceInk?: Uint8Array
    /** Original pose and references of the props donor when mixing choices. */
    sourceShape?: OverlayShape
    /** A deliberate release keeps the current strokes as loose native ink. */
    keepInk?: boolean
}

function lines(doc: RmDocument) {
    const refs = new RefResolver(doc)
    const live = new Set<string>()
    for (const [id, item] of doc.tree().walk()) if (item.kind === 'line') live.add(crdtIdKey(id))
    const blocks = new Map<string, SceneLineItemBlock>()
    for (const b of doc.blocks) {
        if (b.type !== 'sceneLineItem' || !b.line || b.deletedLength || !live.has(crdtIdKey(b.itemId))) continue
        const ref = refs.toRef(b.itemId)
        if (!ref || blocks.has(itemRefKey(ref))) throw Error('Ambiguous native ink')
        blocks.set(itemRefKey(ref), b)
    }
    return { doc, blocks }
}

function checked(blocks: Map<string, SceneLineItemBlock>, item: ItemRef) {
    const block = blocks.get(itemRefKey(item))
    if (!block?.line) throw Error('The selected drawing is missing native ink')
    return block
}

function sameLine(a: SceneLineItemBlock, b: SceneLineItemBlock) {
    const x = a.line!, y = b.line!
    return a.version.min === b.version.min && a.version.current === b.version.current &&
        sameBytes(a.extraData, b.extraData) &&
        x.tool === y.tool && x.color === y.color && x.thicknessScale === y.thicknessScale &&
        x.startingLength === y.startingLength && sameBytes(a.extraValueData, b.extraValueData) &&
        x.points.length === y.points.length && x.points.every((p, i) => {
            const q = y.points[i]!
            return p.x === q.x && p.y === q.y && p.speed === q.speed && p.width === q.width &&
                p.direction === q.direction && p.pressure === q.pressure
        })
}

/** The source is already shaped, wrapped and painted. Transform the exact
 * samples from that browser instead of reshaping on the reviewing device. */
function reposition(source: OverlayShape, target: OverlayShape) {
    if (source.x === target.x && source.y === target.y && source.rotation === target.rotation) return
    if (source.coordinateSpace !== 'page' || target.coordinateSpace !== 'page') {
        throw Error('The original drawing has no page-relative placement')
    }
    const full = Math.PI * 2
    const angle = (target.rotation - source.rotation) % full
    const c = Math.cos(angle), s = Math.sin(angle)
    return (line: Line): Line => ({
        ...line,
        points: line.points.map(point => {
            const x = point.x - source.x / RM_SCALE, y = point.y - source.y / RM_SCALE
            const left = Math.fround(target.x / RM_SCALE + c * x - s * y)
            const top = Math.fround(target.y / RM_SCALE + s * x + c * y)
            if (!Number.isFinite(left) || !Number.isFinite(top)) throw Error('Invalid drawing position')
            return {
                ...point, x: left, y: top,
                direction: angle ? directionByte((point.direction / 255 * full + angle) % full) : point.direction,
            }
        }),
    })
}

/** Resolve explicit review choices against one materialized page. No time,
 * network, installed fonts or editor state enter this operation. Reuse only
 * an identical live placement. An erased mark always receives a fresh ID. */
export function reviewShapes(
    ink: Uint8Array, input: OverlayDocument, choices: readonly ShapeChoice[],
    { authorUuid, clockFloor = 0 }: { authorUuid: string; clockFloor?: number },
): { ink: Uint8Array; overlay: OverlayDocument; clock: number } {
    if (!isPageOverlay(input)) throw Error('Invalid drawing metadata')
    const overlay = structuredClone(input)
    const sources = new Map<Uint8Array, ReturnType<typeof lines>>()
    const source = (bytes: Uint8Array) => {
        if (!sources.has(bytes)) sources.set(bytes, lines(RmDocument.parse(bytes)))
        return sources.get(bytes)!
    }
    const { doc, blocks } = lines(RmDocument.parse(ink))
    doc.reserveThrough(clockFloor)
    const current = new Map(overlay.shapes.map(s => [s.shapeId, s]))
    const owners = new Map<string, string>()
    for (const shape of overlay.shapes) for (const part of shape.rendered) for (const item of part.items) {
        const key = itemRefKey(item)
        checked(blocks, item)
        if (owners.has(key)) throw Error('More than one drawing claims the same stroke')
        owners.set(key, shape.shapeId)
    }

    const selected = new Set<string>()
    const ordered = choices.slice().sort((a, b) => a.shapeId < b.shapeId ? -1 : a.shapeId > b.shapeId ? 1 : 0)
    let observed = 0
    const observe = (shape: OverlayShape) => {
        for (const v of [shape.version, shape.propsVersion, shape.poseVersion, shape.opacityVersion, shape.browserIndexVersion]) {
            if (v) observed = Math.max(observed, v.ts)
        }
    }
    for (const shape of overlay.shapes) observe(shape)
    for (const v of Object.values(overlay.tombstones ?? {})) observed = Math.max(observed, v.ts)
    for (const { shapeId, shape, sourceShape = shape, keepInk } of ordered) {
        if (!shapeId || selected.has(shapeId)) throw Error('Ambiguous drawing choice')
        selected.add(shapeId)
        if (shape === null) continue
        if (keepInk || !sourceShape || shape.shapeId !== shapeId || sourceShape.shapeId !== shapeId ||
            !isPageOverlay({ shapes: [shape] }) || !isPageOverlay({ shapes: [sourceShape] }) ||
            shape.kind !== sourceShape.kind || shape.state !== sourceShape.state ||
            JSON.stringify(shape.props) !== JSON.stringify(sourceShape.props)) {
            throw Error('The selected ink does not describe this drawing')
        }
        observe(shape)
        observe(sourceShape)
    }
    const version = { ts: Math.floor(observed) + 1, actor: authorUuid.toLowerCase() }
    if (!Number.isSafeInteger(version.ts)) throw Error('Drawing version exhausted')

    const paint = new PaintEdit()
    const used = new Set<string>()
    doc.withLineAppender(authorUuid, append => {
        for (const { shapeId, shape, sourceInk, sourceShape = shape, keepInk } of ordered) {
            const prior = current.get(shapeId)
            const replaced = new Set(prior?.rendered.flatMap(p => p.items.map(itemRefKey)))
            if (!shape || !sourceShape) {
                overlay.tombstones = { ...overlay.tombstones, [shapeId]: version }
                current.delete(shapeId)
            } else {
                const next = structuredClone(shape)
                next.version = next.propsVersion = next.poseVersion = version
                if (next.opacity !== undefined) next.opacityVersion = version
                if (next.browserIndex !== undefined) next.browserIndexVersion = version
                const transform = reposition(sourceShape, next)
                if (transform) next.renderRevision = ''
                const fresh: SceneLineItemBlock[] = []
                let originalParent: CrdtId | undefined
                let parent = next.layer && layerRefToId(doc, next.layer)
                if (next.layer && !parent) throw Error('The selected layer is unavailable')
                next.rendered = sourceShape.rendered.map(part => ({
                    ...part,
                    contentHash: transform ? '' : part.contentHash,
                    items: part.items.map(ref => {
                        const key = itemRefKey(ref)
                        if (used.has(key) || owners.has(key) && owners.get(key) !== shapeId) {
                            throw Error('The selected stroke belongs to another drawing')
                        }
                        used.add(key)
                        if (!sourceInk) throw Error('Missing the selected drawing’s source page')
                        const from = source(sourceInk)
                        const original = checked(from.blocks, ref)
                        if (!originalParent && sourceShape.layer) {
                            const declared = layerRefToId(from.doc, sourceShape.layer)
                            if (!declared || !crdtIdEquals(declared, original.parentId)) {
                                throw Error('The drawing does not belong to the stated source layer')
                            }
                        }
                        originalParent ??= original.parentId
                        if (!crdtIdEquals(original.parentId, originalParent)) throw Error('A drawing spans multiple layers')
                        parent ??= layerRefToId(doc, layerIdToRef(from.doc, original.parentId))
                        if (!parent) throw Error('The original drawing layer is unavailable')
                        const existing = blocks.get(key)
                        if (existing && !sameLine(original, existing)) throw Error('Conflicting native stroke identity')
                        if (existing && !transform && crdtIdEquals(parent, existing.parentId)) {
                            replaced.delete(key)
                            return { ...ref }
                        }
                        const line = transform ? transform(original.line!) : original.line!
                        const copy = append({ ...line, moveId: null }, parent)
                        copy.extraData = original.extraData
                        copy.extraValueData = original.extraValueData
                        copy.version = original.version
                        fresh.push(copy)
                        return { authorUuid: version.actor, clock: copy.itemId.part2 }
                    }),
                }))
                if (parent) next.layer = layerIdToRef(doc, parent)
                current.set(shapeId, next)
                paint.projected(next, prior, fresh, undefined, true)
            }
            if (!keepInk) for (const key of replaced) tombstoneItem(blocks.get(key)!)
        }
    })
    overlay.shapes = [...current.values()]
    paint.apply(doc, overlay, authorUuid)
    const bytes = doc.serialize()
    return { ink: sameBytes(bytes, ink) ? ink : bytes, overlay, clock: doc.maxClock() }
}
