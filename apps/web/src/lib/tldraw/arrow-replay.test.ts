import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
    createShapeId, createTLStore, defaultAssetUtils, defaultBindingUtils, defaultShapeUtils, defaultTools,
    Editor, getArrowInfo, getIndices,
} from 'tldraw'
import { RmDocument } from '@weft/rm-format'
import { itemRefKey, RefResolver, type LocalOp, type PageJournal } from '@weft/sync-engine'
import { applyOps, hashStrokes } from '../../../../../packages/sync-engine/src/apply-ops'
import { StudioController } from './controller'
import { createHeadlessProjector } from './headless-projection'
import type { ProjectionFontLoader } from './projection-fonts'

const authorUuid = 'db245fc2-104a-4a80-9d16-819000000033'
const start = createShapeId('start'), end = createShapeId('end'), arrow = createShapeId('arrow')
const card = createShapeId('card'), left = createShapeId('left'), right = createShapeId('right'), outer = createShapeId('outer')
const cleanup: (() => void)[] = []

// Exercise SDK binding, history and group side effects without a mounted
// canvas. The navigation save drains the SDK's frame-batched store listener.
beforeEach(() => {
    const globals = { window: globalThis, devicePixelRatio: 1, requestAnimationFrame: () => 1, cancelAnimationFrame() {} }
    for (const [key, value] of Object.entries(globals)) {
        if (key in globalThis) continue
        Object.defineProperty(globalThis, key, { value, configurable: true })
        cleanup.push(() => { Reflect.deleteProperty(globalThis, key) })
    }
})
afterEach(() => { while (cleanup.length) cleanup.pop()!() })

function makeEditor() {
    const doc = Object.assign(new EventTarget(), { defaultView: globalThis, fonts: new Set() })
    const element = () => Object.assign(new EventTarget(), {
        ownerDocument: doc, style: { setProperty() {} }, classList: { add() {}, remove() {} },
        setAttribute() {}, appendChild() {}, remove() {}, contains: () => false, focus() {}, blur() {},
    })
    Object.assign(doc, { createElement: element, body: element() })
    const container = element() as unknown as HTMLElement
    const utils = { shapeUtils: defaultShapeUtils, bindingUtils: defaultBindingUtils, assetUtils: defaultAssetUtils }
    return new Editor({ ...utils, store: createTLStore(utils), getContainer: () => container,
        tools: defaultTools, initialState: 'select', autoFocus: false })
}

type View = Pick<PageJournal, 'revision' | 'doc' | 'overlay'>
function copy(view: View): View {
    return { revision: view.revision, doc: RmDocument.parse(view.doc.serialize(), { strictFraming: true }),
        overlay: JSON.parse(JSON.stringify(view.overlay)) }
}

async function page(source?: View) {
    let view: View = source ? copy(source) : { doc: RmDocument.empty(authorUuid), overlay: { shapes: [] }, revision: '0' }
    const writes: LocalOp[] = []
    const journal: PageJournal = {
        ...view, authorUuid,
        async commit(parent, ops) {
            expect(parent).toBe(view.revision)
            const next = copy(view)
            const applied = applyOps(next.doc, next.overlay, ops, { authorUuid })
            view = copy({ ...next, revision: String(Number(parent) + 1) })
            writes.push(...ops)
            return { ...view, ...applied }
        },
    }
    const editor = makeEditor()
    const controller = new StudioController({
        clientId: authorUuid,
        fonts: { ensure: async () => null, get: () => undefined } as unknown as ProjectionFontLoader,
        notebook: { journal, current: () => true, asset: async () => undefined, status() {} },
    })
    cleanup.push(() => { controller.dispose(); editor.dispose() })
    expect(await controller.start(editor)).toBe(true)
    controller.initialCameraReady.set(true)
    async function save() {
        await controller.saveBeforeNavigation()
        expect(controller.hasUnsavedEdits).toBe(false)
        return view
    }
    function refresh(next = view) {
        const session = controller.idleNotebook!
        const parent = view.revision
        view = { ...copy(next), revision: String(Number(parent) + 1) }
        session.refreshJournal(parent, view)
    }
    return { editor, save, refresh, writes }
}

function diagram(editor: Editor) {
    editor.createShapes([
        { type: 'geo', id: start, x: 30, y: 50, props: { w: 70, h: 45, dash: 'solid' } },
        { type: 'geo', id: end, x: 180, y: 80, props: { w: 70, h: 45, dash: 'solid' } },
        { type: 'arrow', id: arrow, props: { start: { x: 30, y: 50 }, end: { x: 200, y: 100 }, dash: 'solid' } },
    ])
    editor.createBinding({ type: 'arrow', fromId: arrow, toId: start, props: { terminal: 'start' } })
    editor.createBinding({ type: 'arrow', fromId: arrow, toId: end, props: { terminal: 'end' } })
    editor.createShape({ type: 'geo', id: card, x: 115, y: 57,
        props: { w: 34, h: 68, fill: 'fill', dash: 'solid', color: 'orange' } })
}

function unlink(editor: Editor) {
    const link = editor.getBindingsFromShape(arrow, 'arrow').find(b => b.toId === start)!
    editor.deleteBinding(link.id, { isolateShapes: true })
}

function nativeOrder({ doc, overlay }: View) {
    const refs = new RefResolver(doc)
    const owners = new Map(overlay.shapes.flatMap(s =>
        s.rendered.flatMap(p => p.items.map(item => [itemRefKey(item), s.shapeId] as const))))
    const stack = [...doc.tree().walk()].flatMap(([id, item]) => {
        if (item.kind !== 'line') return []
        const owner = owners.get(itemRefKey(refs.toRef(id)!))
        if (!owner) throw Error('Native test stroke has no owner')
        return [owner as typeof arrow]
    })
    return stack.filter((id, i) => stack[i - 1] !== id)
}

test('Undo restores the slot beneath a card when the temporarily invalid bound arrow has no native items', async () => {
    const { editor, save } = await page()
    diagram(editor)
    expect(nativeOrder(await save())).toEqual([start, end, arrow, card])
    editor.markHistoryStoppingPoint()
    editor.updateShape({ id: start, type: 'geo', x: 180, y: 80 })
    expect(nativeOrder(await save())).toEqual([start, end, card])
    editor.undo()
    expect(nativeOrder(await save())).toEqual([start, end, arrow, card])
})

test('a restored single binding does not move the arrow below its old target group', async () => {
    const { editor, save } = await page()
    diagram(editor)
    editor.groupShapes([start, card], { groupId: left })
    await save()
    unlink(editor)
    const saved = await save()
    expect(nativeOrder(saved)).toEqual([end, start, card, arrow])
    const fresh = await page(saved)
    const stack = fresh.editor.getCurrentPageShapesSorted().filter(s => s.type !== 'group').map(s => s.id)
    expect(nativeOrder(saved)).toEqual(stack)
})

test('a disconnected start stays in the outer group after reopening, and a real edit can still reparent it', async () => {
    const { editor, save } = await page()
    diagram(editor)
    editor.groupShapes([end, card], { groupId: right })
    editor.groupShapes([start, right], { groupId: outer })
    await save()
    unlink(editor)
    const fresh = await page(await save())
    function move(e: Editor) {
        const group = e.getShape(outer)!
        e.updateShape({ id: outer, type: 'group', x: group.x + 43, y: group.y + 18 })
        const p = getArrowInfo(e, arrow)!.start.point
        return e.getShapePageTransform(arrow).applyToPoint(p)
    }
    expect(fresh.editor.getShape(arrow)!.parentId).toBe(outer)
    expect(move(fresh.editor)).toEqual(move(editor))
    await fresh.save()
    fresh.editor.createBinding({ type: 'arrow', fromId: arrow, toId: card, props: { terminal: 'start' } })
    expect(fresh.editor.getShape(arrow)!.parentId).toBe(right)
})

test('a revision-only refresh after losing a target group emits no local changes', async () => {
    const { editor, save } = await page()
    diagram(editor)
    const extra = createShapeId('extra')
    editor.createShape({ type: 'geo', id: extra, x: 10, y: 175, props: { dash: 'solid' } })
    editor.groupShapes([start, extra], { groupId: left })
    editor.groupShapes([end, card], { groupId: right })
    editor.groupShapes([left, right], { groupId: outer })
    await save()
    editor.deleteShapes([left])
    const fresh = await page(await save())
    await fresh.save()
    fresh.refresh()
    await fresh.save()
    expect(fresh.writes).toEqual([])
    expect(fresh.editor.getShape(outer)?.type).toBe('group')
    expect(fresh.editor.getBindingsFromShape(arrow, 'arrow').map(b => b.toId)).toEqual([end])
})

test('a remote regroup is accepted without another edit', async () => {
    const writer = await page()
    diagram(writer.editor)
    const reader = await page(await writer.save())
    expect(reader.editor.getShape(arrow)!.parentId).toBe(reader.editor.getCurrentPageId())
    writer.editor.groupShapes([end, card], { groupId: right })
    writer.editor.groupShapes([start, right], { groupId: outer })
    const regrouped = await writer.save()
    expect(writer.editor.getShape(arrow)!.parentId).toBe(outer)
    reader.refresh(regrouped)
    await reader.save()
    expect(reader.editor.getShape(arrow)!.parentId).toBe(outer)
    expect(reader.writes).toEqual([])
})

test('restoring a hidden rectangle also reclaims the slot under an overlapping card', async () => {
    const { editor, save } = await page()
    editor.createShapes([
        { type: 'geo', id: start, x: 42, y: 52, props: { w: 60, h: 70, dash: 'solid', color: 'red' } },
        { type: 'geo', id: card, x: 76, y: 58, props: { w: 57, h: 78, dash: 'solid', color: 'orange', fill: 'fill' } },
    ])
    expect(nativeOrder(await save())).toEqual([start, card])
    editor.markHistoryStoppingPoint()
    editor.updateShape({ id: start, type: 'geo', props: { dash: 'none' } })
    expect(nativeOrder(await save())).toEqual([card])
    editor.undo()
    const restored = await save()
    expect(nativeOrder(restored)).toEqual([start, card])
    const fresh = await page(restored)
    expect(fresh.editor.getCurrentPageShapesSorted().map(s => s.id)).toEqual([start, card])
})

test('a peer can remove a grouped parent and change the same arrow’s stack after reload', async () => {
    const writer = await page()
    const e = writer.editor
    diagram(e)
    e.groupShapes([end, card], { groupId: right })
    e.groupShapes([start, right], { groupId: outer })
    await writer.save()
    unlink(e)
    const reader = await page(await writer.save())
    expect(reader.editor.getShape(arrow)?.parentId).toBe(outer)
    e.ungroupShapes([outer, right])
    e.sendToBack([arrow])
    const ungrouped = await writer.save()
    const order = nativeOrder(ungrouped)
    // The SDK keeps a connected arrow immediately above its highest target,
    // even after Send to back. Ungrouping places the card above both.
    expect(order).toEqual([start, end, arrow, card])
    expect(e.getCurrentPageShapesSorted().map(s => s.id)).toEqual(order)
    reader.refresh(ungrouped)
    await reader.save()
    const peer = reader.editor
    expect(peer.getShape(outer)).toBeUndefined()
    expect(peer.getShape(right)).toBeUndefined()
    expect(peer.getShape(arrow)?.parentId).toBe(peer.getCurrentPageId())
    expect(peer.getCurrentPageShapesSorted().map(s => s.id)).toEqual(order)
    expect(peer.getBindingsFromShape(arrow, 'arrow').map(b => b.toId)).toEqual([end])
    expect(reader.writes).toEqual([])
    peer.sendToBack([card])
    const next = await reader.save()
    expect(nativeOrder(next)).toEqual([card, start, end, arrow])
    expect(peer.getCurrentPageShapesSorted().map(s => s.id)).toEqual(nativeOrder(next))
    expect(reader.writes.length).toBeGreaterThan(0)
})

for (const gesture of ['rebind', 'delete-target', 'ungroup'] as const)
test('Undo keeps the disconnected end in its group after ' + gesture, async () => {
    const writer = await page()
    diagram(writer.editor)
    writer.editor.groupShapes([end, card], { groupId: right })
    writer.editor.groupShapes([start, right], { groupId: outer })
    await writer.save()
    unlink(writer.editor)
    const { editor, save } = await page(await writer.save())
    const point = () => editor.getShapePageTransform(arrow).applyToPoint(getArrowInfo(editor, arrow)!.start.point)
    const initial = point()
    expect(editor.getShape(arrow)?.parentId).toBe(outer)
    editor.markHistoryStoppingPoint()
    if (gesture === 'rebind') {
        editor.createBinding({ type: 'arrow', fromId: arrow, toId: card, props: { terminal: 'start' } })
        expect(editor.getShape(arrow)?.parentId).toBe(right)
    } else if (gesture === 'delete-target') editor.deleteShape(end)
    else editor.ungroupShapes([outer])
    await save()
    editor.undo()
    const restored = await save()
    expect(restored.overlay.shapes.find(s => s.shapeId === arrow)?.parentId).toBe(outer)
    const order = nativeOrder(restored)
    editor.redo()
    await save()
    if (gesture === 'rebind') expect(editor.getShape(arrow)?.parentId).toBe(right)
    else if (gesture === 'delete-target') expect(editor.getShape(end)).toBeUndefined()
    else expect(editor.getShape(outer)).toBeUndefined()
    editor.undo()
    expect(nativeOrder(await save())).toEqual(order)
    expect(editor.getShape(arrow)?.parentId).toBe(outer)
    expect(editor.getBindingsFromShape(arrow, 'arrow').map(b => b.toId)).toEqual([end])
    const group = editor.getShape(outer)!
    editor.updateShape({ id: outer, type: 'group', x: group.x + 42.75, y: group.y + 18.125 })
    expect(point().x - initial.x).toBeCloseTo(42.75, 6)
    expect(point().y - initial.y).toBeCloseTo(18.125, 6)
})


for (const spelling of ['omitted', 'empty'] as const)
test('a peer can remove both arrow bindings with the link list ' + spelling, async () => {
    const writer = await page()
    diagram(writer.editor)
    const saved = await writer.save()
    const reader = await page(saved)
    expect(reader.editor.getBindingsFromShape(arrow, 'arrow')).toHaveLength(2)
    const incoming = copy(saved)
    const record = incoming.overlay.shapes.find(s => s.shapeId === arrow)!
    const props = record.props as { weftArrowLinks?: unknown[] }
    if (spelling === 'omitted') delete props.weftArrowLinks
    else props.weftArrowLinks = []
    record.renderRevision = ''
    const fresh = await page(incoming)
    reader.refresh(incoming)
    await reader.save()
    expect(reader.writes).toEqual([])
    for (const state of [reader, fresh]) {
        const { editor } = state
        expect(editor.getBindingsFromShape(arrow, 'arrow')).toHaveLength(0)
        const prior = getArrowInfo(editor, arrow)!.end.point
        editor.updateShape({ id: end, type: 'geo', x: 421, y: 261 })
        await state.save()
        expect(getArrowInfo(editor, arrow)!.end.point).toEqual(prior)
        expect(state.writes.some(op => op.type === 'upsert-shape' && op.shape.shapeId === arrow)).toBe(false)
    }
    expect(reader.editor.getShape(arrow)?.props).toEqual(fresh.editor.getShape(arrow)?.props)
})

function inspectScene(editor: Editor) {
    const live = editor.getCurrentPageShapeIds()
    for (const item of editor.store.allRecords()) if (item.typeName === 'shape') {
        expect(live.has(item.id)).toBe(true)
    }
    const info = editor.getShape(arrow) && getArrowInfo(editor, arrow)
    const ends = info && [info.start.point, info.end.point].map(p => {
        const at = editor.getShapePageTransform(arrow).applyToPoint(p)
        return [at.x, at.y].map(v => Math.round(v * 1e5) / 1e5)
    })
    return {
        stack: editor.getCurrentPageShapesSorted().map(s => [s.id, s.parentId]),
        targets: editor.getBindingsFromShape(arrow, 'arrow').map(b => [b.props.terminal, b.toId]).sort(),
        ends,
    }
}

// Exercise the cross product, including a no-op when the affected group
// was already dissolved by the other editor. Each pair starts on a clean page.
const gestures = ['rebind', 'delete-arrow', 'delete-end', 'send-back', 'reparent', 'ungroup'] as const
const changes = [
    'refresh', 'ungroup-outer', 'ungroup-right', 'delete-card', 'move-outer',
    'move-right', 'delete-right', 'delete-outer', 'move-end',
] as const
for (const gesture of gestures) for (const change of changes)
test(`Undo and Redo after a peer revision / ${gesture} / ${change}`, async () => {
    const initial = await page()
    diagram(initial.editor)
    initial.editor.groupShapes([end, card], { groupId: right })
    initial.editor.groupShapes([start, right], { groupId: outer })
    await initial.save()
    unlink(initial.editor)
    const local = await page(await initial.save())
    const e = local.editor
    expect(e.getShape(arrow)?.parentId).toBe(outer)
    e.markHistoryStoppingPoint()
    switch (gesture) {
        case 'rebind': e.createBinding({ type: 'arrow', fromId: arrow, toId: card, props: { terminal: 'start' } }); break
        case 'delete-arrow': e.deleteShape(arrow); break
        case 'delete-end': e.deleteShape(end); break
        case 'send-back': e.sendToBack([arrow]); break
        case 'reparent': e.reparentShapes([arrow], e.getCurrentPageId()); break
        case 'ungroup': e.ungroupShapes([outer]); break
    }
    const peer = await page(await local.save())
    const w = peer.editor
    switch (change) {
        case 'ungroup-outer': if (w.getShape(outer)) w.ungroupShapes([outer]); break
        case 'ungroup-right': if (w.getShape(right)) w.ungroupShapes([right]); break
        case 'delete-card': w.deleteShape(card); break
        case 'move-outer': if (w.getShape(outer)) w.updateShape({ id: outer, type: 'group', x: 144, y: 358 }); break
        case 'move-right': if (w.getShape(right)) w.updateShape({ id: right, type: 'group', x: 333, y: 188 }); break
        case 'delete-right': if (w.getShape(right)) w.deleteShape(right); break
        case 'delete-outer': if (w.getShape(outer)) w.deleteShape(outer); break
        case 'move-end': if (w.getShape(end)) w.updateShape({ id: end, type: 'geo', x: 412, y: 261 }); break
        case 'refresh': break
    }
    local.writes.length = 0
    local.refresh(await peer.save())
    await local.save()
    expect(local.writes).toEqual([])
    const accepted = inspectScene(e)
    for (const command of ['undo', 'redo'] as const) {
        e[command]()
        const state = await local.save()
        const current = inspectScene(e)
        const fresh = await page(state)
        expect(current).toEqual(inspectScene(fresh.editor))
        const ink = nativeOrder(state)
        expect(e.getCurrentPageShapesSorted().map(s => s.id).filter(id => ink.includes(id))).toEqual(ink)
        if (change === 'ungroup-outer' && (gesture === 'rebind' || gesture === 'delete-arrow')) {
            expect(current).toEqual(accepted)
            expect(local.writes).toEqual([])
        }
    }
})

test('a peer move can invalidate two nested groups without consuming an unrelated undo', async () => {
    const local = await page()
    const e = local.editor
    const side = createShapeId('independent')
    const all = [start, end, card, side]
    e.createShapes(all.map((id, i) => ({ id, type: 'geo' as const, x: 90 * i + 10, y: 80,
        props: { w: 60, h: 50, dash: 'solid' as const } })))
    e.groupShapes([start, end], { groupId: right })
    e.groupShapes([right, card], { groupId: outer })
    await local.save()
    e.markHistoryStoppingPoint()
    e.deleteShapes([start, card])
    e.updateShape({ id: side, type: 'geo', y: 140 })
    const peer = await page(await local.save())
    expect(peer.editor.getCurrentPageShapesSorted().map(s => s.id)).toEqual([end, side])
    peer.editor.updateShape({ id: end, type: 'geo', x: 580 })
    local.refresh(await peer.save())
    await local.save()
    local.writes.length = 0

    for (const y of [80, 140, 80]) {
        if (y === 80) e.undo()
        else e.redo()
        const saved = await local.save()
        const fresh = await page(saved)
        for (const editor of [e, fresh.editor]) {
            expect(editor.getCurrentPageShapesSorted().map(s => s.id)).toEqual([end, side])
            expect(editor.getShape(end)?.x).toBe(580)
            expect(editor.getShape(side)?.y).toBe(y)
            for (const deleted of [start, card, right, outer]) expect(editor.getShape(deleted)).toBeUndefined()
        }
        expect(nativeOrder(saved)).toEqual([end, side])
        expect(local.writes.some(op => op.type === 'upsert-shape' && op.shape.shapeId === side)).toBe(true)
        expect(local.writes.some(op => op.type === 'upsert-shape' && op.shape.shapeId !== side)).toBe(false)
        local.writes.length = 0
    }
})

test('a missing binding target cannot leave a singleton during an ungroup Undo', async () => {
    const local = await page()
    const e = local.editor
    diagram(e)
    e.groupShapes([end, card], { groupId: right })
    e.groupShapes([start, right], { groupId: outer })
    await local.save()
    unlink(e)
    await local.save()
    e.markHistoryStoppingPoint()
    e.deleteBinding(e.getBindingsFromShape(arrow, 'arrow')[0]!.id, { isolateShapes: true })
    e.ungroupShapes([outer])
    const peer = await page(await local.save())
    peer.editor.deleteShape(end)
    local.refresh(await peer.save())
    await local.save()
    local.writes.length = 0
    e.undo()
    const restored = await local.save()
    const fresh = await page(restored)
    expect(e.getShape(outer)).toBeUndefined()
    expect(e.getShape(end)).toBeUndefined()
    expect(e.getBindingsFromShape(arrow, 'arrow')).toHaveLength(0)
    expect(e.getCurrentPageShapesSorted().map(s => s.id)).toEqual(fresh.editor.getCurrentPageShapesSorted().map(s => s.id))
    expect(local.writes.some(op => op.type === 'upsert-shape' && op.shape.shapeId === outer)).toBe(false)
})

for (const type of ['geo', 'line'] as const) test(type + ' speed is stable across a rotated group reload, move and Undo', async () => {
    const { editor, save } = await page()
    editor.createShape({ type: 'geo', id: start, x: 30, y: 50, props: { w: 40, h: 60, dash: 'solid' } })
    if (type === 'geo') editor.createShape({
        type, id: end, x: 180, y: 80, props: { w: 70, h: 45, color: 'blue', dash: 'solid' },
    })
    else {
        const points = Object.fromEntries(getIndices(1).map((index, i) =>
            [index, { id: index, index, x: 0, y: i * 45 }]))
        editor.createShape({ type, id: end, x: 180, y: 80, props: { points, color: 'blue', dash: 'solid' } })
    }
    editor.groupShapes([start, end], { groupId: outer })
    editor.rotateShapesBy([outer], -0.61)
    const saved = await save()
    const fresh = await page(saved)
    await fresh.save()
    expect(fresh.writes).toEqual([])
    const group = fresh.editor.getShape(outer)!
    fresh.editor.markHistoryStoppingPoint()
    fresh.editor.updateShape({ id: outer, type: 'group', x: group.x + 42.75, y: group.y + 18.125 })
    const moved = await fresh.save()
    fresh.editor.undo()
    const restored = await fresh.save()
    const record = (view: View) => view.overlay.shapes.find(s => s.shapeId === end)!
    const ink = (view: View) => {
        const ref = record(view).rendered[0]!.items[0]!
        const refs = new RefResolver(view.doc)
        return [...view.doc.tree().walk()].flatMap(([id, item]) =>
            item.kind === 'line' && itemRefKey(refs.toRef(id)!) === itemRefKey(ref) ? item.points : [])
    }
    // 45 editor units / (144 / 226) times four gives exactly 282.5.
    const speeds = type === 'geo' ? [0, 439, 283, 439, 283] : [0, 283]
    expect(ink(saved).map(p => p.speed)).toEqual(speeds)
    expect(ink(moved).map(p => p.speed)).toEqual(speeds)
    expect(ink(restored)).toEqual(ink(saved))
    expect(record(restored).rendered[0]!.contentHash).toBe(record(saved).rendered[0]!.contentHash)

    // Ungrouping at the same pose must restore ordinary headless ownership.
    fresh.editor.ungroupShapes([outer])
    const loose = await fresh.save()
    const { shapeId, x, y, rotation, props, renderRevision, rendered } = record(loose)
    const project = createHeadlessProjector(() => { throw Error('Unexpected font request') })
    const headless = project({ id: shapeId, x, y, rotation, props: props as object, type })
    expect(renderRevision).toBe(headless.renderRevision)
    expect(rendered[0]!.contentHash).toBe(hashStrokes(headless.parts[0]!.strokes))
    expect(ink(loose).map(p => p.speed)).toEqual(headless.parts[0]!.strokes[0]!.points.map(p => p.speed))
})
