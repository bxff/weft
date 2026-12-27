import { Mat, type TLDrawShape } from 'tldraw'
import { getSchema } from '@tiptap/core'
import { EditorState, type Transaction } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { asciiEditClick, asciiEditVerticalMove, caretLine, projectAsciiEditor } from '../../src/lib/tldraw/device-text-ascii-edit'
import { richTextConfig } from '../../src/lib/tldraw/device-text-extensions'
import type { RmDocument } from '@weft/rm-format'
import { RM_SCALE } from '@weft/rm-ink/pure'
import type { NativeStroke } from '@weft/rm-ink/paper-pro'
import { itemRefKey, RefResolver, type LocalOp, type NativeReplacement } from '@weft/sync-engine'
import { applyOps } from '../../../../packages/sync-engine/src/apply-ops'
import { StudioController } from '../../src/lib/tldraw/controller'
import type { DeviceTextShape } from '../../src/lib/tldraw/DeviceTextShapeUtil'

const schema = getSchema(richTextConfig.extensions)

// The right edge of a soft-wrapped line shares an offset with the next line.
// The click result must paint its caret on the same row the user selected.
export function checkCarets(shape: DeviceTextShape, width: number, baselines: number[]) {
    const doc = schema.nodeFromJSON(shape.props.richText)
    const projection = projectAsciiEditor(doc, width, 0)
    if (!projection) return
    const { lines } = projection
    if (lines.length !== baselines.length || lines.some((l, i) => l.baseline !== baselines[i]))
        return { mode: 'editor rows' }
    let state = EditorState.create({ doc })
    const editor = {
        get state() { return state }, dom: { getBoundingClientRect: () => ({ width, left: 0, top: 0 }) },
        dispatch: (tr: Transaction) => { state = state.apply(tr) },
    } as unknown as EditorView
    for (const [i, line] of lines.entries()) {
        const event = { clientX: width, clientY: line.top + 1 } as MouseEvent
        asciiEditClick(editor, projection, event, width)
        const hit = lines.indexOf(caretLine(lines, state.selection)!)
        if (i !== hit) return { mode: 'caret', expected: i, actual: hit }
        if (i > 0) {
            asciiEditVerticalMove(editor, projection, { key: 'ArrowUp' } as KeyboardEvent)
            if (caretLine(lines, state.selection) !== lines[i - 1]) return { mode: 'vertical caret', row: i }
        }
    }
}

// Run the production import, reflow, transform and paint paths. The SDK store
// here only needs one immutable shape record and the page's identity transform.
export function view(doc: RmDocument, author: { authorUuid: string }) {
    let shape: TLDrawShape, column: DeviceTextShape
    const block = () => doc.blocks.find(b => b.type === 'sceneLineItem' && !b.deletedLength)
    const session = {
        get visibleText() { return doc.rootTextBlock!.text },
        document: doc, viewKey: 0, currentOverlay: { shapes: [] },
        nativeTarget() {
            const b = block()
            if (b?.type === 'sceneLineItem') return new RefResolver(doc).toRef(b.itemId)
        },
    }
    const editor = {
        getCurrentPageId: () => 'page:sheet',
        options: { maxShapesPerPage: 10 }, inputs: { getIsPointing: () => false },
        getShape: (id: string) => column?.id === id ? column : shape?.id === id ? shape : undefined,
        getEditingShapeId: () => null, getSortedChildIdsForParent: () => [],
        createShape: (record: DeviceTextShape) => { column = { ...record, opacity: 1, rotation: 0 } },
        updateShape: (record: DeviceTextShape) => { column = { ...column, ...record } },
        getCurrentPageShapeIds: () => new Set(shape ? [shape.id] : []),
        getCurrentPageShapesSorted: () => [shape],
        createShapes: ([row]: TLDrawShape[]) => {
            shape = { ...row!, rotation: 0, opacity: 1, props: { ...row!.props, scaleX: 1, scaleY: 1 } }
        },
        updateShapes: ([change]: TLDrawShape[]) => { shape = { ...shape, ...change } },
        run: (fn: () => void) => fn(), getShapeParentTransform: () => Mat.Identity(),
    }
    const controller = Object.assign(Object.create(StudioController.prototype), {
        session, editor, layoutGen: 0, pending: new Map(), erased: new Map(), inkShapes: new Map(),
        inkLineSources: new Map(), inkImageSources: new Map(), inkShapeOff: new Map(),
        nativePlacements: new WeakMap(), dragSources: new WeakMap(),
        isLayerHidden: () => false, opts: {}, textCommands: [], textHistory: { observe() {} },
        remote: (fn: () => void) => fn(),
    })
    function paint(): NativeStroke {
        const scene = controller.paperProInkScene()
        if (!scene) throw Error('missing editor scene')
        if (scene.strokes.length !== 1 || !scene.strokes[0]?.line) throw Error('expected one editor stroke')
        return scene.strokes[0]
    }
    function refresh() {
        session.viewKey++
        // A rotation or resize replaces the document item. Mirror the
        // one-line part of reconcileToSessionState before importing it.
        const ref = session.nativeTarget()
        const current = ref && itemRefKey(ref)
        for (const key of controller.inkShapes.keys()) if (key !== current) controller.dropInkBinding(key)
        controller.renderInkItems(new Set())
        return paint()
    }
    function boundToSavedLine() {
        const ref = session.nativeTarget()
        const b = block()
        if (!ref || b?.type !== 'sceneLineItem' || !b.line) return false
        const key = itemRefKey(ref)
        return controller.inkShapes.size === 1 && controller.inkShapes.get(key) === shape.id &&
            controller.inkLineSources.get(key) === b.line
    }
    function move(x: number, y = 0) {
        const before = shape
        shape = { ...shape, x: shape.x + x * RM_SCALE, y: shape.y + y * RM_SCALE }
        const ops: LocalOp[] = []
        const moves = new Map([[shape.id, { before }]])
        const items = controller.projectInkTransforms(ops, moves, new Map())
        const submitted = controller.submittedInk(moves)
        applyOps(doc, session.currentOverlay, ops, author)
        return {
            // Compare the same two editor positions. A requested movement
            // need not survive addition to the current shape origin exactly.
            x: (shape.x - before.x) / RM_SCALE,
            y: (shape.y - before.y) / RM_SCALE,
            accept: () => controller.rebindTransformedInk(items, submitted),
        }
    }
    // Replace the stroke in the same layer. The original goes away first for
    // Undo, or after a copy, leaving one placement to compare with the file.
    function replace(type: 'paste-ink' | 'copy-ink' | 'restore-ink', x: number, y: number) {
        const b = block()
        if (b?.type !== 'sceneLineItem' || !b.line) throw Error('missing source')
        const item = new RefResolver(doc).toRef(b.itemId)!
        const source = { ...b.line, points: b.line.points.map(p => ({ ...p, x: p.x + x, y: p.y + y })) }
        const op: NativeReplacement = type === 'paste-ink' ? { type, source } : { type, item, source }
        const erase: LocalOp = { type: 'remove-ink', items: [item] }
        const placements = new Map([[shape.id, op]])
        shape = { ...shape, x: shape.x + x * RM_SCALE, y: shape.y + y * RM_SCALE }
        const submitted = controller.submittedInk(placements)
        applyOps(doc, session.currentOverlay, type === 'restore-ink' ? [erase, op] : [op, erase], author)
        controller.dropInkBinding(itemRefKey(item))
        return { x, y, accept: () => controller.rebindNative(placements, submitted) }
    }
    return { refresh, paint, move, replace, boundToSavedLine, column: () => column,
        drag: (x: number) => { shape = { ...shape, x: shape.x + x * RM_SCALE } } }
}
