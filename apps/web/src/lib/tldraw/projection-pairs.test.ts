import assert from 'node:assert/strict'
import { test } from 'bun:test'
import {
    ArrowShapeArrowheadEndStyle, ArrowShapeArrowheadStartStyle, ArrowShapeUtil, b64Vecs, createTLStore,
    DEFAULT_THEME, DefaultColorStyle, DefaultDashStyle, DefaultFillStyle, DefaultSizeStyle, DrawShapeUtil,
    GeoShapeGeoStyle, GeoShapeUtil, getArrowInfo, getIndices, HighlightShapeUtil, LineShapeSplineStyle,
    LineShapeUtil, Mat, Vec, type Editor, type TLShape, type TLShapeId,
} from 'tldraw'
import { Pen, PenColor, RmDocument } from '@weft/rm-format'
import { RefResolver, itemRefKey, type LocalOp, type OverlayDocument } from '@weft/sync-engine'
import { applyOps } from '../../../../../packages/sync-engine/src/apply-ops'
import { isPageOverlay } from '../../../../../packages/sync-engine/src/types'
import { StudioController } from './controller'

const authorUuid = 'c8050a7c-9999-4999-a999-000000000144'
const version = (ts: number) => ({ actor: authorUuid, ts })
const classes = { geo: GeoShapeUtil, line: LineShapeUtil, arrow: ArrowShapeUtil, draw: DrawShapeUtil, highlight: HighlightShapeUtil }
type Family = keyof typeof classes
type Shape = Extract<TLShape, { type: Family }>
type Write = Extract<LocalOp, { type: 'upsert-shape' }>
const colors = DefaultColorStyle.values

// For prime p, each pair of distinct columns i and j of the forms a and
// b + i*a visits every residue pair once. Fold onto each factor's domain,
// then check the coverage independently. Each array element is one level.
function cases(factors: Record<string, readonly unknown[]>, p: 13 | 23) {
    const entries = Object.entries(factors)
    const rows = Array.from({ length: p * p }, (_, n) => {
        const a = Math.floor(n / p), b = n % p
        return entries.map(([, values], i) => (i ? (b + (i - 1) * a) % p : a) % values.length)
    })
    let pairs = 0
    for (const [i, [, x]] of entries.entries()) for (let j = 0; j < i; j++) {
        const y = entries[j]![1]
        assert.equal(new Set(rows.map(row => row[i]! * y.length + row[j]!)).size, x.length * y.length)
        pairs += x.length * y.length
    }
    return { pairs, rows: rows.map(row => Object.fromEntries(entries.map(([k, values], i) => [k, values[row[i]!]]))) }
}

const base = {
    color: colors, size: DefaultSizeStyle.values, scale: [0.65, 1, 1.4],
    rotation: [0, 0.29, Math.PI / 2, -1.7], opacity: [0, 0.1, 0.25, 0.5, 0.75, 1],
}
const outline = { dash: DefaultDashStyle.values }
const filled = { ...outline, fill: DefaultFillStyle.values }
const bool = [false, true]
const pressure = {
    isPen: bool, profile: [0, 1], dim: [2, 3], segments: ['free', 'straight', 'mixed'],
    scaleX: [-1.15, 1, 1.25], scaleY: [-0.9, 1, 1.5],
}
const families = {
    geo: { geo: GeoShapeGeoStyle.values, ...base, ...filled, flipX: bool, flipY: bool, w: [54, 115], h: [52, 96], growY: [0, 9] },
    line: { ...base, ...outline, spline: LineShapeSplineStyle.values, path: [0, 1, 2] },
    arrow: { ...base, ...filled, arrowheadStart: ArrowShapeArrowheadStartStyle.values,
        arrowheadEnd: ArrowShapeArrowheadEndStyle.values, route: [0, 43, -67, 'elbow'], elbowMidPoint: [0.18, 0.5, 0.76] },
    draw: { ...base, ...pressure, ...filled, isClosed: bool },
    highlight: { ...base, ...pressure },
}

function build(type: Family, row: Record<string, unknown>, id: number, index: string) {
    const { rotation, opacity, dim, path, route, segments, profile, ...p } = row
    const props = { ...classes[type].prototype.getDefaultProps(), ...p }
    if (type === 'line') {
        const pts = [[0, 0], [44, 63], [path === 1 ? 3 : 77, path === 2 ? 65 : -12], [119, 29]]
        Object.assign(props, { points: Object.fromEntries(getIndices(3).map((key, i) =>
            [key, { id: key, index: key, x: pts[i]![0], y: pts[i]![1] }])) })
    } else if (type === 'arrow') Object.assign(props, {
        kind: route === 'elbow' ? route : 'arc', bend: typeof route === 'number' ? route : 0,
        start: { x: 0, y: 0 }, end: { x: 151, y: 92 },
    })
    else if (type === 'draw' || type === 'highlight') {
        const pts = [[3, 5], [70, 6], [90, 42], [42, 72], [0, 45], [3, 7]]
            .map(([x, y], i) => ({ x: x!, y: y!, z: [0.2, 0.7, 0.95, 0.3, 0.45, 0.8][(i + Number(profile) * 3) % 6]! }))
        const segment = (mode: string, points: typeof pts) => ({
            type: mode, dim, path: b64Vecs.encodePoints(points, dim as 2 | 3),
        })
        Object.assign(props, { isComplete: true, segments: segments === 'free' ? [segment('free', pts)]
            : segments === 'mixed' ? [segment('free', pts.slice(0, 4)), segment('straight', pts.slice(3, 5))]
            : pts.slice(1).map((_, i) => segment('straight', pts.slice(i, i + 2))) })
    }
    return {
        id: 'shape:cross-' + type + '-' + id, index, type, typeName: 'shape', parentId: 'page:sheet',
        x: -131.345, y: 189.319, rotation, opacity, isLocked: false, meta: {}, props,
    } as Shape
}

// No DOM, clipboard or remote session. The facade uses the installed
// SDK's record store, shape utilities, display values and unbound routes.
function scene(doc: RmDocument, overlay: OverlayDocument) {
    const store = createTLStore()
    const get = (s: Shape | TLShapeId) => typeof s === 'string' ? store.get(s) as Shape : s
    const util = (s: Shape | Family) => utils[typeof s === 'string' ? s : s.type]
    const editor = {
        store, getShape: get, getShapeUtil: util, hasShapeUtil: (s: string) => s in classes,
        getCurrentPageId: () => 'page:sheet', getEditingShapeId: () => null,
        getCurrentTheme: () => DEFAULT_THEME, getColorMode: () => 'light', getBindingsFromShape: () => [],
        getShapePageTransform(s: TLShapeId | Shape) {
            const { x, y, rotation } = get(s)
            return Mat.Translate(x, y).rotate(rotation)
        },
        getShapeGeometry: (s: Shape) => util(s).getGeometry(s as never),
        createShapes: (ss: Shape[]) => store.put(ss.map(s => {
            const fresh: Shape = { ...s, isLocked: false, typeName: 'shape' }
            return util(fresh).onBeforeCreate?.(fresh as never) ?? fresh
        })),
        getCurrentPageShapes: () => store.allRecords().filter((s): s is Shape => s.typeName === 'shape'),
        getCurrentPageShapeIds: () => new Set(editor.getCurrentPageShapes().map(s => s.id)),
        getSortedChildIdsForParent: () => editor.getCurrentPageShapesSorted().map(s => s.id),
        getCurrentPageShapesSorted: () => editor.getCurrentPageShapes()
            .sort((a, b) => a.index < b.index ? -1 : 1),
    } as unknown as Editor
    const utils = Object.fromEntries(Object.entries(classes).map(([t, C]) =>
        [t, new C(editor)])) as Record<Family, InstanceType<typeof classes[Family]>>
    const controller = Object.assign(Object.create(StudioController.prototype), {
        editor, session: { document: doc, currentOverlay: overlay },
        pending: new Map(), overlayLayers: new Map(), inkShapes: new Map(), overlayPropsChecks: new Map(),
        orderedInk: new Set(), issuedShapeVersions: new Map(), opts: { notebook: {}, clientId: authorUuid }, canvasHistory: { stamps: () => [] },
        renderInkItems() {}, applyLayerVisibility() {},
    })
    const write = (s: Shape, ts: number, index = false): Write => controller.projectShape(s,
        index ? version(ts) : undefined,
        index ? { opacity: s.opacity, opacityVersion: version(ts) } : undefined, version(ts))
    return { store, get, util, editor, controller, write }
}

// Anchor positions come from SDK handles and known input points. Compute
// the page pose without the production projection or its coordinate mapper.
function nativeAnchors(shape: Shape, editor: Editor) {
    const local: {x: number; y: number}[] = []
    if (shape.type === 'arrow') {
        const info = getArrowInfo(editor, shape)!
        for (const key of ['start', 'end'] as const)
            if (!['pipe', 'none'].includes(info[key].arrowhead)) local.push(info[key].point)
    } else if (shape.type === 'line' && shape.props.dash === 'solid') {
        local.push(...Object.values(shape.props.points))
    } else if (shape.type === 'geo' && shape.props.geo === 'rectangle' && shape.props.dash === 'solid') {
        const { w, h, growY } = shape.props
        for (const x of [0, w]) for (const y of [0, h + growY]) local.push({ x, y })
    } else if (shape.type === 'highlight' || (shape.type === 'draw' && (shape.props.dash === 'draw' ||
        (shape.props.dash === 'solid' && !(shape.props.isClosed && shape.props.fill !== 'none'))))) {
        local.push({ x: 3 * shape.props.scaleX, y: 5 * shape.props.scaleY })
    }
    const c = Math.cos(shape.rotation), s = Math.sin(shape.rotation)
    return local.map(({ x, y }) => ({
        x: (shape.x + c * x - s * y) * 226 / 144,
        y: (shape.y + s * x + c * y) * 226 / 144,
    }))
}

function verify(doc: RmDocument, overlay: OverlayDocument, shapes: Shape[], writes: Write[]) {
    const sdk = scene(doc, overlay)
    sdk.controller.renderSceneShapes()
    const refs = new RefResolver(doc)
    const ids: string[] = []
    const lines = new Map(doc.blocks.flatMap(b => b.type === 'sceneLineItem' && !b.deletedLength && b.line
        ? [[itemRefKey(refs.toRef(b.itemId)!), b] as const] : []))
    let points = 0, collapsed = 0, clippedPatterns = 0
    for (const shape of shapes) {
        const saved = sdk.get(shape.id)
        const context = shape.id + '/' + JSON.stringify(shape.props)
        // Signed resize can turn zero into -0. The overlay is a JSON record.
        assert.deepEqual(saved, { ...JSON.parse(JSON.stringify(shape)), meta: { weft: true, detached: false, weftHistory: [] } }, context)
        assert.equal(sdk.write(saved, 99), null, 'hydration rewrote ' + context)
        const w = writes.find(op => op.shape.shapeId === shape.id)!
        const projected = sdk.write(saved, 99, true)
        assert.deepEqual(projected.parts, w.parts, context)
        assert.equal(projected.shape.renderRevision, w.shape.renderRevision, context)
        const dv: {
            strokeWidth: number; strokeColor: string; fillColor?: string
            underlayOpacity?: number; overlayOpacity?: number
        } = sdk.util(shape).options.getDefaultDisplayValues(sdk.editor, shape as never, DEFAULT_THEME, 'light')
        const highlight = shape.type === 'highlight'
        const expected = (color: string, alpha = 255) => {
            assert(/^#[0-9a-f]{6}$/i.test(color), 'Expected a default sRGB color')
            return alpha * 0x1000000 + parseInt(color.slice(1), 16)
        }
        const strokeColor = expected(dv.strokeColor, highlight
            ? Math.round(255 * (1 - (1 - dv.underlayOpacity!) * (1 - dv.overlayOpacity!))) : 255)
        const rendered = overlay.shapes.find(s => s.shapeId === shape.id)!.rendered
        assert.equal(rendered.length, w.parts.length)
        const p = shape.props
        const width = (dv.strokeWidth + Number(shape.type === 'draw')) * p.scale * 4 * 226 / 144
        const fillColors = new Set<number>()
        const anchors = nativeAnchors(saved, sdk.editor)
        const hasHead = shape.type === 'arrow' &&
            [shape.props.arrowheadStart, shape.props.arrowheadEnd].some(head => head !== 'pipe' && head !== 'none')
        const body = w.parts.filter(part => !part.partKey.startsWith('fill:'))
        const hasFill = 'fill' in p && p.fill !== 'none' && (shape.type === 'geo' ||
            (shape.type === 'draw' && shape.props.isClosed) || (shape.type === 'arrow' &&
                [shape.props.arrowheadStart, shape.props.arrowheadEnd].some(head => ['dot', 'triangle', 'square', 'diamond', 'inverted'].includes(head))))
        assert.equal(body.length > 0, highlight || ('dash' in p && p.dash !== 'none') || hasHead, context)
        assert.equal(body.length < w.parts.length, hasFill, context)
        for (const [j, part] of w.parts.entries()) {
            const key = rendered[j]!
            assert.equal(key.partKey, part.partKey)
            assert.equal(key.items.length, part.strokes.length)
            for (const [k, stroke] of part.strokes.entries()) {
                const id = itemRefKey(key.items[k]!)
                ids.push(id)
                const block = lines.get(id)!
                const line = block.line!
                assert.equal(line.tool, highlight ? Pen.HIGHLIGHTER_2 : Pen.FINELINER_2)
                assert.equal(line.color, PenColor.HIGHLIGHT)
                assert.equal(block.extraValueData.length, 6)
                const extra = Buffer.from(block.extraValueData)
                assert.equal(extra.readUInt16LE(), 0x184)
                const fill = part.partKey.startsWith('fill:')
                if (fill) fillColors.add(extra.readUInt32LE(2))
                else {
                    assert.equal(extra.readUInt32LE(2), strokeColor, context + ' ' + part.partKey)
                    const dashed = 'dash' in p && (p.dash === 'dotted' || p.dash === 'dashed')
                    const nib = line.points[0]!.width
                    if (!(shape.type === 'draw' && shape.props.dash === 'draw'))
                        assert(nib === Math.round(width) || (dashed && nib === Math.round(width / 2)), 'width ' + context)
                    if (highlight) assert(line.points.every(q => q.width <= nib), context)
                    for (let a = anchors.length - 1; a >= 0; a--) {
                        // SDK SVG coordinates and native samples each round to hundredths.
                        if (line.points.some((q, n) => n > 0 &&
                            Vec.DistanceToLineSegment(line.points[n - 1]!, q, anchors[a]!) < 0.02)) anchors.splice(a, 1)
                    }
                }
                assert.equal(line.points.length, stroke.points.length)
                assert(line.points.length >= 2)
                if (!line.points.some(q => q.x !== line.points[0]!.x || q.y !== line.points[0]!.y)) collapsed++
                for (const [n, q] of line.points.entries()) {
                    const a = stroke.points[n]!
                    assert(q.x === Math.fround(Math.round(a.x * 100) / 100) && q.y === Math.fround(Math.round(a.y * 100) / 100)
                        && q.width === a.width && q.width > 0 && q.direction === a.direction &&
                        q.pressure === a.pressure && q.speed === a.speed)
                    points++
                }
            }
        }
        assert.deepEqual(anchors, [], 'unreached anchor ' + context)
        if (hasFill) {
            if ('fill' in p && p.fill === 'pattern') {
                assert(fillColors.delete(expected(DEFAULT_THEME.colors.light.solid)), context + ' missing paper')
                // A small head can clip away every full tile dash.
                if (!fillColors.size && shape.type === 'arrow' && p.size === 's') {
                    clippedPatterns++
                    continue
                }
            }
            assert.deepEqual([...fillColors], [expected(dv.fillColor!)], 'fill color ' + context)
        }
    }
    assert.equal(ids.length, lines.size)
    assert.deepEqual(sdk.editor.getCurrentPageShapesSorted().map(s => s.id), shapes.map(s => s.id))
    assert.deepEqual([...doc.tree().walk()].flatMap(([id, node]) => node.kind === 'line' ? [itemRefKey(refs.toRef(id)!)] : []), ids)
    return { sdk, lines: lines.size, points, collapsed, clippedPatterns }
}

for (const type of Object.keys(families) as Family[]) test('persisted pairs / ' + type, () => {
    const prime = type === 'geo' ? 23 : 13
    const { rows, pairs } = cases(families[type], prime)
    let lines = 0, points = 0, collapsed = 0, clippedPatterns = 0
    for (let i = 0; i < rows.length; i += prime) {
        let doc = RmDocument.empty(authorUuid)
        let overlay: OverlayDocument = { shapes: [] }
        const indices = getIndices(prime)
        let shapes = rows.slice(i, i + prime).map((row, k) => build(type, row, i + k, indices[k]!))
        let sdk = scene(doc, overlay)
        for (const ts of [1, 2]) {
            if (ts === 2) shapes = shapes.map(({ id }, k) => {
                const s = sdk.get(id)
                const resize = sdk.util(s).onResize(s as never, {
                    initialShape: s, newPoint: s, handle: 'bottom_right',
                    scaleX: k & 1 ? -1.2 : 0.85, scaleY: k & 2 ? -0.7 : 1.15,
                } as never)!
                return { ...s, x: ('x' in resize ? resize.x : s.x) + 31.749, y: ('y' in resize ? resize.y : s.y) - 11.88,
                    rotation: s.rotation - 0.468,
                    props: { ...s.props, ...resize.props, color: colors[(colors.indexOf(s.props.color) + 1) % colors.length]! } } as Shape
            })
            const { controller, store } = sdk
            // Clipboard transactions can supply the operation buffer to the planner.
            const project = () => {
                const ops: LocalOp[] = []
                return { ops, ...controller.planShapeEdits(controller.pending, ops) }
            }
            if (ts === 1 && (type === 'draw' || type === 'highlight')) {
                const drafts = shapes.map(s => ({ ...s, props: { ...s.props, isComplete: false } } as Shape))
                store.put(drafts)
                for (const s of [...drafts].reverse()) controller.noteChange(s)
                const waiting = project()
                assert.equal(waiting.ops.length, 0)
                assert.equal(waiting.deferred.size, drafts.length)
            }
            const before = new Map(shapes.map(s => [s.id, sdk.get(s.id)]))
            store.put(shapes)
            // Deliberately deliver the events in the opposite order to paint.
            for (const s of [...shapes].reverse()) controller.noteChange(s, before.get(s.id))
            const plan = project()
            assert.equal(plan.deferred.size, 0)
            assert.equal(plan.ops.length, shapes.length)
            assert(plan.ops.every((op: LocalOp) => op.type === 'upsert-shape'))
            const writes: Write[] = plan.ops
            applyOps(doc, overlay, writes, { authorUuid })
            const bytes = doc.serialize()
            doc = RmDocument.parse(bytes, { strictFraming: true })
            assert.deepEqual(doc.serialize(), bytes)
            overlay = JSON.parse(JSON.stringify(overlay))
            assert(isPageOverlay(overlay))
            applyOps(doc, overlay, writes, { authorUuid })
            assert.deepEqual(doc.serialize(), bytes)
            const result = verify(doc, overlay, shapes, writes)
            lines += result.lines
            points += result.points
            collapsed += result.collapsed
            clippedPatterns += result.clippedPatterns
            sdk = result.sdk
        }
    }
    console.log(type, { rows: rows.length, pairs, lines, points, collapsed, clippedPatterns })
    assert(clippedPatterns <= (type === 'arrow' ? 1 : 0), 'lost all tile dashes')
    assert.equal(collapsed, 0, 'a native line collapsed at wire precision')
}, 90000)

test('flat native widths stay independent of pen input, and only pressure ink follows the sampled force', () => {
    for (const size of DefaultSizeStyle.values) for (const dash of ['draw', 'solid'] as const)
    for (const dim of [2, 3] as const) for (const isPen of [false, true]) {
        const doc = RmDocument.empty(authorUuid), overlay: OverlayDocument = { shapes: [] }
        const sdk = scene(doc, overlay)
        const widths: number[] = []
        for (const [i, z] of [0.2, 0.5, 0.9].entries()) {
            const path = b64Vecs.encodePoints(Array.from({ length: 21 }, (_, k) => ({ x: k * 15, y: 0, z })), dim)
            const shape = {
                id: 'shape:press-' + i, type: 'draw', typeName: 'shape', parentId: 'page:sheet', index: 'a' + (i + 1),
                x: 0, y: 0, rotation: 0, opacity: 1, isLocked: false, meta: {},
                props: { ...DrawShapeUtil.prototype.getDefaultProps(), dash, size, isPen, isComplete: true,
                    segments: [{ type: 'free', dim, path }] },
            } as Shape
            sdk.store.put([shape])
            const op = sdk.write(shape, 1, true)
            applyOps(doc, overlay, [op], { authorUuid })
            const fresh = RmDocument.parse(doc.serialize(), { strictFraming: true })
            const line = [...fresh.tree().walk()].at(-1)![1]
            assert(line.kind === 'line')
            widths.push(line.points[Math.floor(line.points.length / 2)]!.width)
        }
        if (dash === 'draw' && isPen && dim === 3) assert(widths[0]! < widths[1]! && widths[1]! < widths[2]!)
        else assert.equal(new Set(widths).size, 1)
    }
})

test('bad overlay values, unsupported shapes and stale messages cannot masquerade as editable ink', () => {
    const doc = RmDocument.empty(authorUuid), overlay: OverlayDocument = { shapes: [] }
    const sdk = scene(doc, overlay)
    const s = build('geo', { ...GeoShapeUtil.prototype.getDefaultProps(), rotation: 0, opacity: 1, fill: 'fill' }, 1, 'a1')
    sdk.store.put([s])
    const create = sdk.write(s, 1, true)
    applyOps(doc, overlay, [create], { authorUuid })
    const prior = overlay.shapes[0]!
    assert(prior.rendered.length >= 2)
    for (const patch of [{ kind: 'frame' }, { opacity: 1.3 }, { rotation: NaN },
        { rendered: [...prior.rendered, { ...prior.rendered[0], partKey: 'duplicate-owner' }] }])
        assert(!isPageOverlay({ shapes: [{ ...prior, ...patch }] }))
    for (const patch of [{ color: 'ultraviolet' }, { fill: 'hatched' }, { scale: 0 }])
        assert(!sdk.controller.canRenderOverlayShape({ ...prior, props: { ...s.props, ...patch } }))
    const bytes = doc.serialize()
    applyOps(doc, overlay, [{ type: 'set-opacity', shapeId: s.id, opacity: 0.25, version: version(3) }, create], { authorUuid })
    assert.equal(overlay.shapes[0]!.opacity, 0.25)
    assert.deepEqual(doc.serialize(), bytes)
    applyOps(doc, overlay, [{ type: 'remove-shape', shapeId: s.id, version: version(4) }, create], { authorUuid })
    assert.equal(overlay.shapes.length, 0)
    assert(![...RmDocument.parse(doc.serialize()).tree().walk()].some(([, node]) => node.kind === 'line'))
})
