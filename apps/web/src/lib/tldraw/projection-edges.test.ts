import { expect, test } from 'bun:test'
import {
    b64Vecs, createShapeId, createTLStore, DEFAULT_THEME, DefaultDashStyle, DrawShapeUtil, GeoShapeUtil, HighlightShapeUtil, LineShapeUtil,
    LineShapeSplineStyle, Mat, PageRecordType, ZERO_INDEX_KEY, type Editor, type TLShape, type TLShapeId,
} from 'tldraw'
import { RmDocument } from '@weft/rm-format'
import { RM_SCALE } from '@weft/rm-ink'
import { type LocalOp, type OverlayDocument } from '@weft/sync-engine'
import { applyOps, hashStrokes } from '../../../../../packages/sync-engine/src/apply-ops'
import { StudioController } from './controller'
import { createHeadlessProjector } from './headless-projection'

const authorUuid = 'c8050a7c-9999-4999-a999-000000000145'
const base = {
    id: createShapeId('edge'), index: ZERO_INDEX_KEY, typeName: 'shape', parentId: PageRecordType.createId('sheet'),
    x: -12.5, y: 16.3, rotation: 0.32, opacity: 1, isLocked: false, meta: {},
} as const

// One record, with the SDK's actual validation and line creation hook.
function page(doc = RmDocument.empty(authorUuid), overlay: OverlayDocument = { shapes: [] }) {
    const store = createTLStore()
    const shapes = () => store.allRecords().filter((s): s is TLShape => s.typeName === 'shape')
    const editor = {
        store, getShape: (id: TLShapeId) => store.get(id), inputs: { getIsPointing: () => false },
        getCurrentPageId: () => base.parentId, getEditingShapeId: () => null,
        getCurrentPageShapes: shapes, getCurrentPageShapesSorted: shapes,
        getSortedChildIdsForParent: () => shapes().map(s => s.id),
        getShapePageTransform: (s: TLShape) => Mat.Translate(s.x, s.y).rotate(s.rotation),
        hasShapeUtil: (t: string) => t in utils, getShapeUtil: (t: keyof typeof utils) => utils[t],
        getShapeGeometry: (s: TLShape<'line'>) => utils.line.getGeometry(s),
        createShapes: (ss: TLShape[]) => store.put(ss.map(s => {
            const created = { ...s, typeName: 'shape' as const, isLocked: false }
            return created.type === 'line' ? utils.line.onBeforeCreate(created) ?? created : created
        })),
    } as unknown as Editor
    const utils = { line: new LineShapeUtil(editor), draw: new DrawShapeUtil(editor), highlight: new HighlightShapeUtil(editor) }
    const controller = Object.assign(Object.create(StudioController.prototype), {
        editor, session: { document: doc, currentOverlay: overlay }, opts: { clientId: authorUuid, notebook: { status() {} } },
        pending: new Map(), orderedInk: new Set(), overlayLayers: new Map(), issuedShapeVersions: new Map(),
        overlayPropsChecks: new Map(), inkShapes: new Map(), pendingCommands: new Set(), textCommands: [],
        canvasHistory: { stamps: () => [] }, capturePaintOrder: () => false,
        applyDeferredOpacity() {}, rebuildSceneWhenIdle() {}, renderInkItems() {}, applyLayerVisibility() {},
        applyLocal: async (ops: LocalOp[]) => { applyOps(doc, overlay, ops, { authorUuid }) },
    })
    async function save(s: TLShape) {
        const before = store.get(s.id)
        store.put([s])
        controller.noteChange(s, before)
        await controller.flush()
    }
    function reopen(s: TLShape) {
        const parsed = RmDocument.parse(doc.serialize(), { strictFraming: true })
        const fresh = page(parsed, JSON.parse(JSON.stringify(overlay)))
        fresh.controller.renderSceneShapes()
        const live = fresh.store.get(s.id)!
        expect(live.props).toEqual(s.props)
        expect(fresh.controller.projectShape(live, undefined, undefined, { actor: authorUuid, ts: 42 })).toBeNull()
        fresh.store.dispose()
        return [...parsed.tree().walk()].flatMap(([, item]) => item.kind === 'line' ? [item] : [])
    }
    return { controller, store, overlay, doc, save, reopen, editor, utils }
}

test('reopening coincident and subpixel handles preserves the accepted points and the native cap', async () => {
    for (const spline of LineShapeSplineStyle.values) for (const dash of DefaultDashStyle.values)
    for (const x of [0, 0.001]) {
        const p = page()
        const line = (x: number): TLShape<'line'> => {
            const props = LineShapeUtil.prototype.getDefaultProps()
            const last = Object.values(props.points).at(-1)!
            props.points[last.id] = { ...last, x, y: 0 }
            return { ...base, type: 'line', props: { ...props, spline, dash } }
        }
        await p.save(line(20))
        await p.save(line(x))
        const strokes = p.reopen(line(x))
        expect(strokes.length > 0).toBe(dash !== 'none')
        for (const { points } of strokes)
            expect(points.some(pt => pt.x !== points[0]!.x || pt.y !== points[0]!.y)).toBe(true)
        p.store.dispose()
    }
})

const path = b64Vecs.encodePoints([{ x: 5, y: 9, z: 0.5 }, { x: 70, y: 100, z: 0.6 }])
function brush(style: string, segments: object[], isComplete = true) {
    const highlight = style === 'highlight'
    const props = highlight ? HighlightShapeUtil.prototype.getDefaultProps() : { ...DrawShapeUtil.prototype.getDefaultProps(), dash: style }
    return { ...base, type: highlight ? 'highlight' : 'draw', props: { ...props, isComplete, segments } } as TLShape
}

test('only autosaves wait for a live transform, including one begun while a font was loading', async () => {
    const p = page()
    const c = p.controller
    try {
        let tool = 'select.idle', pointing = true, retries = 0
        const busy: boolean[] = []
        c.editor.inputs.getIsPointing = () => pointing
        c.editor.isInAny = (...paths: string[]) => paths.includes(tool)
        c.opts.notebook.pendingShapes = (pending: boolean) => busy.push(pending)
        c.schedule = () => { retries++ }
        const place = (x: number) => {
            const line = { ...brush('solid', [{ type: 'free', path }]), x }
            const before = p.store.get(line.id)
            p.store.put([line])
            c.noteChange(line, before)
        }
        place(1)
        c.missingProjectionFonts = () => new Set(['sans'])
        c.ensureFont = async () => { tool = 'select.translating' }
        await c.flush('autosave')
        expect(c.hasUnsavedEdits).toBe(true)
        expect(busy).toEqual([])
        expect(retries).toBe(1)
        expect(p.overlay.shapes).toHaveLength(0)
        delete c.missingProjectionFonts
        delete c.ensureFont

        // Retain the latest pose and the scheduled retry even if the SDK
        // never sends another shape event after the pointer lifts.
        place(2)
        pointing = false
        await c.flush('autosave')
        expect(p.overlay.shapes[0]?.x).toBe(2)
        expect(c.hasUnsavedEdits).toBe(false)
        expect(busy).toEqual([false])
        pointing = true
        tool = 'select.brushing'
        place(3)
        await c.flush('autosave')
        expect(p.overlay.shapes[0]?.x).toBe(3)
        tool = 'select.resizing'
        place(4)
        await c.flush()
        expect(p.overlay.shapes[0]?.x).toBe(4)
        expect(retries).toBe(1)
    } finally { p.store.dispose() }
})

test('an earlier failed save cannot swallow the autosave for the next completed gesture', async () => {
    const p = page()
    const c = p.controller
    try {
        const shape = brush('solid', [{ type: 'free', path }])
        p.store.put([shape])
        c.noteChange(shape)
        let retries = 0
        c.schedule = () => { retries++ }
        c.flushing = Promise.reject(Error('earlier write failed'))
        await expect(c.flush('autosave')).rejects.toThrow('earlier write failed')
        expect(retries).toBe(1)
        expect(c.pending.has(shape.id)).toBe(true)
        c.flushing = null
        await c.flush('autosave')
        expect(c.hasUnsavedEdits).toBe(false)
        expect(p.overlay.shapes[0]?.shapeId).toBe(shape.id)
        expect(retries).toBe(1)
    } finally { p.store.dispose() }
})

test('a completed empty brush replaces previous ink with the SDK blank or origin dot and keeps its segments', async () => {
    for (const style of [...DefaultDashStyle.values, 'highlight'])
    for (const segments of [[], [{ type: 'free', path: '' }, { type: 'straight', path: '' }]]) {
        const p = page()
        await p.save(brush(style === 'none' ? 'solid' : style, [{ type: 'free', path }]))
        expect(p.overlay.shapes[0]!.rendered.length).toBeGreaterThan(0)
        const empty = brush(style, segments)
        await p.save(empty)
        const lines = p.reopen(empty)
        expect(lines).toHaveLength(style === 'draw' || style === 'none' ? 0 : 1)
        if (lines.length) {
            const first = lines[0]!.points[0]!
            const util = style === 'highlight' ? p.utils.highlight : p.utils.draw
            const display = util.options.getDefaultDisplayValues(p.editor, empty as never, DEFAULT_THEME, 'light')
            const diameter = display.strokeWidth + (style === 'highlight' ? 0.2 : 2)
            expect(first.width).toBe(Math.round(4 * diameter / RM_SCALE))
            expect(Math.abs(first.x * RM_SCALE - base.x)).toBeLessThan(0.02)
            expect(Math.abs(first.y * RM_SCALE - base.y)).toBeLessThan(0.02)
        }
        p.store.dispose()
    }
})

test('a draft or unreadable completion cannot silently discard accepted ink or clear the pending edit', async () => {
    for (const style of ['draw', 'highlight']) {
        const p = page()
        await p.save(brush(style, [{ type: 'free', path }]))
        const original = p.doc.serialize(), prior = structuredClone(p.overlay)
        await p.save(brush(style, [], false))
        expect(p.controller.pending.size).toBe(1)
        const invalid = b64Vecs.encodePoints([{ x: NaN, y: 0, z: 0.5 }])
        await expect(p.save(brush(style, [{ type: 'free', path: invalid }]))).rejects.toThrow(/unreadable points/)
        expect(p.controller.pending.size).toBe(1)
        expect(p.doc.serialize()).toEqual(original)
        expect(p.overlay).toEqual(prior)
        const corrected = brush(style, [])
        await p.save(corrected)
        expect(p.controller.pending.size).toBe(0)
        expect(p.reopen(corrected)).toHaveLength(style === 'draw' ? 0 : 1)
        p.store.dispose()
    }
})

test('only fine passes that coincide on the wire disappear, with exact historical fill still available', () => {
    const project = createHeadlessProjector(() => { throw Error('Unexpected font request') })
    const ellipse = {
        id: 'shape:sliver', type: 'geo' as const, x: 0, y: 0, rotation: 0,
        props: { ...GeoShapeUtil.prototype.getDefaultProps(), geo: 'ellipse', w: 40, h: 96, dash: 'solid', fill: 'fill' },
    }
    // Revision and part hash from a page projected before collapsed runs were omitted.
    const old = project(ellipse, '8f93b430'), current = project(ellipse)
    expect(old.renderRevision).toBe('8f93b430')
    expect(hashStrokes(old.parts[1]!.strokes)).toBe('2:33662f5b')
    expect(current.renderRevision).not.toBe(old.renderRevision)
    const wire = (n: number) => Math.fround(Math.round(n * 100) / 100)
    const visible = old.parts[1]!.strokes.filter(({ points }) =>
        points.some(p => wire(p.x) !== wire(points[0]!.x) || wire(p.y) !== wire(points[0]!.y)))
    expect(visible).toHaveLength(18)
    const separate = project(ellipse, 'd9b76e92')
    expect(separate.renderRevision).toBe('d9b76e92')
    expect(separate.parts[1]!.strokes).toEqual(visible)
    expect(separate.parts[0]).toEqual(old.parts[0])
    expect(current.parts[1]!.strokes).toEqual(old.parts[0]!.strokes)
    expect(current.parts[2]).toEqual(old.parts[2])
    const samples = (strokes: typeof visible) => strokes.flatMap(s =>
        s.points.map(p => [wire(p.x), wire(p.y), p.width].join('/'))).sort()
    expect(current.parts[0]!.strokes).toHaveLength(1)
    expect(samples(current.parts[0]!.strokes)).toEqual(samples(visible))
    // A 0.0062 native-unit shift straddles a rounding boundary for all four slivers.
    const shifted = { ...ellipse, x: 0.0062 * RM_SCALE }
    const prior = project(shifted, 'd38bb507')
    expect(prior.renderRevision).toBe('d38bb507')
    expect(prior.parts[1]!.strokes).toHaveLength(22)
    const moved = project(shifted)
    expect(samples(moved.parts[0]!.strokes)).toEqual(samples(prior.parts[1]!.strokes))
})
