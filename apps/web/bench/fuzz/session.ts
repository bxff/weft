// Standalone Bun process. Real SDK store, shape utilities, history, Weft
// controller and offline session. No DOM layout, relay, tablet or network.
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import {
    createShapeId, createTLStore, defaultAssetUtils, defaultBindingUtils, defaultShapeUtils, defaultTools,
    Editor, type TLShapePartial,
} from 'tldraw'
import { crdtIdKey, RmDocument } from '@weft/rm-format'
import { readViewerInkArgb } from '@weft/rm-ink/paper-pro'
import { type OverlayDocument, type PageJournal } from '@weft/sync-engine'
import { applyOps } from '../../../../packages/sync-engine/src/apply-ops'
import { isPageOverlay } from '../../../../packages/sync-engine/src/types'
import { StudioController } from '../../src/lib/tldraw/controller'
import { weftRendererOptions } from '../../src/lib/tldraw/renderer-options'
import { ProjectionFontLoader } from '../../src/lib/tldraw/projection-fonts'
import type { Scenario, Step } from './cases'

const writer = 'db245fc2-104a-4a80-9d16-819000000033'
const id = createShapeId('subject')
const settings = {
    ...weftRendererOptions, assetUtils: defaultAssetUtils, bindingUtils: defaultBindingUtils,
    shapeUtils: [
        ...defaultShapeUtils.filter(a => !weftRendererOptions.shapeUtils.some(b => b.type === a.type)),
        ...weftRendererOptions.shapeUtils,
    ],
}

function createEditor() {
    const view = Object.assign(new EventTarget(), { navigator: { userAgent: 'synthetic' }, devicePixelRatio: 1 })
    const doc = Object.assign(new EventTarget(), { defaultView: view, fonts: new Set() })
    function element() {
        return Object.assign(new EventTarget(), {
            ownerDocument: doc, style: { setProperty() {}, removeProperty() {} },
            classList: { add() {}, remove() {} }, setAttribute() {}, appendChild() {}, remove() {},
            contains() { return false }, focus() {}, blur() {},
        })
    }
    const root = element()
    Object.assign(doc, { createElement: element, body: element() })
    return new Editor({
        ...settings, store: createTLStore(settings), getContainer: () => root as unknown as HTMLElement,
        tools: defaultTools, initialState: 'select', autoFocus: false,
    })
}

type Saved = { bytes: Uint8Array; overlay: OverlayDocument }
function decode(data: Saved) {
    const doc = RmDocument.parse(data.bytes, { strictFraming: true })
    assert.deepEqual(doc.serialize(), data.bytes, 'Native wire round trip')
    const overlay: unknown = JSON.parse(JSON.stringify(data.overlay))
    assert(isPageOverlay(overlay), 'Invalid overlay')
    return { doc, overlay }
}
function encode(state: ReturnType<typeof decode>): Saved {
    return { bytes: state.doc.serialize(), overlay: state.overlay }
}

function paint(doc: RmDocument) {
    const tags = new Map<string, number | undefined>()
    for (const b of doc.blocks) {
        if (b.type === 'sceneLineItem') tags.set(crdtIdKey(b.itemId), readViewerInkArgb(b.extraValueData))
    }
    const lines = [...doc.tree().walk()].flatMap(([key, line]) => {
        if (line.kind !== 'line') return []
        const { tool, color, points, thicknessScale } = line
        for (const p of points) {
            assert(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.width), 'Nonfinite native point')
        }
        return [{ tool, color, points, thicknessScale, argb: tags.get(crdtIdKey(key)) }]
    })
    return { count: lines.length, digest: createHash('sha256').update(JSON.stringify(lines)).digest('hex') }
}

class GeometryFonts extends ProjectionFontLoader {
    constructor() { super({} as ConstructorParameters<typeof ProjectionFontLoader>[0]) }
    override get(): never { throw Error('Text requires a browser measurement surface') }
    override async ensure() { return null }
}

async function open(data?: Saved) {
    let state = { revision: '0', ...decode(data ?? { bytes: RmDocument.empty(writer).serialize(), overlay: { shapes: [] } }) }
    let writes = 0
    const journal: PageJournal = {
        ...state, authorUuid: writer,
        async commit(parent, ops) {
            assert.equal(parent, state.revision)
            // This generator edits only projected ink. Mutate a private
            // fork of the last strict read. Still validate all accepted
            // pages, refreshes and reopens via the native wire and JSON.
            const doc = state.doc.forkForInkEdits()
            const overlay = structuredClone(state.overlay)
            const applied = applyOps(doc, overlay, ops, { authorUuid: writer })
            state = { ...decode(encode({ doc, overlay })), revision: String(Number(parent) + 1) }
            writes += ops.length
            return { ...applied, ...state }
        },
    }
    const errors: string[] = []
    const editor = createEditor()
    const controller = new StudioController({
        clientId: writer, fonts: new GeometryFonts(), notebook: {
            journal, current: () => true,
            asset: async () => { throw Error('Unexpected asset load') },
            status: message => { if (typeof message === 'object') errors.push(message.error) },
        },
    })
    const close = () => { controller.dispose(); editor.dispose() }
    try {
        assert(await controller.start(editor))
    } catch (error) {
        close()
        throw error
    }
    return {
        editor, close,
        refresh() {
            const base = state.revision
            state = { ...decode(encode(state)), revision: String(Number(base) + 1) }
            controller['session'].refreshJournal(base, state)
        },
        async save() {
            // Long histories accumulate immutable v6 tombstones. Drain
            // previous scene walks before allocating another full page.
            if (state.doc.blocks.length > 4096) Bun.gc(true)
            await controller.saveBeforeNavigation()
            assert.deepEqual(errors, [])
            assert(!controller.hasUnsavedEdits)
            const shape = editor.getShape(id)
            assert(shape, 'Missing editable shape')
            const { type, props, x, y, rotation, opacity, isLocked } = shape
            const record = JSON.parse(JSON.stringify({ type, props, x, y, rotation, opacity, isLocked }))
            if (state.doc.blocks.length > 4096) Bun.gc(true)
            const snapshot = { record, paint: paint(state.doc) }
            return { snapshot, saved: encode(state), writes }
        },
    }
}

function edit(editor: Editor, step: Step) {
    const shape = editor.getShape(id)!
    const { type, x, y } = shape
    switch (step.action) {
        case 'change': editor.updateShape({ id, type, props: step.props } as TLShapePartial); break
        case 'rotate': editor.updateShape({ id, type, rotation: step.angle }); break
        case 'move': editor.updateShape({ id, type, x: x + step.x, y: y + step.y }); break
        case 'opacity': editor.updateShape({ id, type, opacity: step.opacity }); break
        case 'resize': editor.resizeShape(id, step, { scaleAxisRotation: shape.rotation }); break
    }
}

type Session = Awaited<ReturnType<typeof open>>
type Result = Awaited<ReturnType<Session['save']>>
function same(a: Result, b: Result) {
    assert.deepEqual(a.snapshot.record, b.snapshot.record, 'Editable properties or pose changed')
    assert.deepEqual(a.snapshot.paint, b.snapshot.paint, 'Ordered native paint changed')
}

export class Failure extends Error {
    constructor(readonly stage: string, readonly index: number, readonly detail: unknown) {
        const reason = detail instanceof Error ? detail.message : String(detail)
        // Node and Bun append a dump of the two records on separate
        // lines. Keep that for diagnostics, outside the replay signature.
        super(stage + ': ' + reason.split('\n', 1)[0])
    }
}

export async function exercise(sample: Scenario) {
    let session: Session | undefined
    let stage = 'open', index = -1
    let histories = 0, reopens = 0, refreshes = 0
    try {
        session = await open()
        stage = 'create'
        session.editor.createShape({ id, type: sample.type, ...sample.initial } as TLShapePartial)
        let current = await session.save()
        const steps = [...sample.steps, { action: 'reopen' } as const]
        for (const step of steps) {
            index++
            stage = step.action
            if (step.action === 'reopen') {
                session.close()
                session = undefined
                session = await open(current.saved)
                const after = await session.save()
                assert.equal(after.writes, 0, 'Reopen wrote to the page')
                same(after, current)
                current = after
                reopens++
                continue
            }
            if (step.action === 'refresh') {
                session.refresh()
                const after = await session.save()
                assert.equal(after.writes, current.writes, 'Refresh wrote to the page')
                same(after, current)
                refreshes++
                current = after
                continue
            }
            const editor = session.editor
            editor.markHistoryStoppingPoint('before edit')
            edit(editor, step)
            const next = await session.save()
            // Browser opacity is metadata. It must not rewrite or hide
            // tablet strokes, even at zero.
            if (step.action === 'opacity') {
                assert.deepEqual(next.snapshot.paint, current.snapshot.paint, 'Opacity changed native ink')
                assert.equal(next.snapshot.record.opacity, step.opacity)
            }
            if (!isDeepStrictEqual(current.snapshot.record, next.snapshot.record)) {
                stage = 'undo'
                editor.undo()
                same(await session.save(), current)
                stage = 'redo'
                editor.redo()
                current = await session.save()
                same(current, next)
                histories++
            } else {
                same(next, current)
                current = next
            }
        }
        return { histories, refreshes, reopens, strokes: current.snapshot.paint.count }
    } catch (error) {
        throw new Failure(stage, index, error)
    } finally {
        session?.close()
    }
}
