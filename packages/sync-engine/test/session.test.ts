import { expect, test } from 'bun:test'
import {
    BlockType, Pen, PenColor, type Line, ParagraphStyle, RmDocument, createRootText, insertText, insertFormatCode, RootTextWireConflict, crdtIdKey, linearizeRootText, rootTextCharPositions,
} from '@weft/rm-format'
import { polylineToPoints } from '@weft/rm-ink/pure'
import { OfflineSession, type PageJournal } from '../src/offline-session'
import { applyOps, hasLayer, layerIdToRef, type LocalOp } from '../src/apply-ops'
import { readViewerInkArgb } from '@weft/rm-ink/paper-pro'
import type { ItemRef } from '../src/types'
import { RefResolver } from '../src/refs'
import { pageText, TextHistory } from '../src/page-text'
import { auditOverlay } from './audit-overlay'

const authorUuid = 'c8050a7c-0000-4000-a000-000000000001'
const tablet = '00000001-0000-4000-a000-000000000002'
const version = (ts: number) => ({ ts, actor: authorUuid })

function stroke(ts: number, x = 100, id = 'shape:line'): LocalOp {
    return {
        type: 'upsert-shape',
        shape: {
            shapeId: id, kind: 'draw-native', props: {}, x, y: 0, rotation: 0,
            version: version(ts), renderRevision: String(x),
        },
        parts: [{ partKey: 'stroke:0', strokes: [{
            points: polylineToPoints([{ x, y: 20 }, { x, y: 100 }], { width: 40 }),
            color: 'black',
        }] }],
    }
}

function open() {
    const photos: Uint8Array[] = []
    let fail = false
    let updates = 0
    const journal: PageJournal = {
        revision: '0', authorUuid, doc: RmDocument.empty(tablet), overlay: { shapes: [] },
        async commit(parent, ops, photo) {
            const doc = RmDocument.parse(this.doc.serialize())
            const overlay = structuredClone(this.overlay)
            const result = applyOps(doc, overlay, ops, { authorUuid })
            if (fail) throw Error('Storage full')
            if (parent !== this.revision) throw Error('Stale revision')
            if (photo) photos.push(photo)
            for (const op of ops) if (op.type === 'insert-image' && op.file) photos.push(op.file)
            this.revision = String(Number(parent) + 1)
            this.doc = RmDocument.parse(doc.serialize())
            this.overlay = overlay
            return { revision: this.revision, doc: this.doc, overlay, ...result }
        },
    }
    const session = new OfflineSession(journal, () => { updates++ })
    return { session, journal, photos, fail: (value: boolean) => { fail = value }, updates: () => updates }
}

test('a text draft follows the writer through a pen save that renumbers slots and reorders styles', () => {
    const draft = (first: string, reverse = false) => {
        const doc = RmDocument.empty(first)
        createRootText(doc)
        const start = insertText(doc, null, 'A\nB', { authorUuid })
        const newline = { ...start, part2: start.part2 + 1 }
        const styles = doc.rootTextBlock!.text.styles
        styles.set('0:0', { timestamp: { ...start, part2: 40 }, value: ParagraphStyle.HEADING })
        styles.set(crdtIdKey(newline), { timestamp: { ...start, part2: 41 }, value: 1 })
        if (reverse) doc.rootTextBlock!.text.styles = new Map([...styles].reverse())
        return RmDocument.parse(doc.serialize())
    }
    const history = new TextHistory()
    const original = draft(authorUuid)
    const state = history.observe(original)
    const saved = draft(tablet, true)
    const bytes = saved.serialize()
    expect(bytes).not.toEqual(original.serialize())
    expect(history.observe(saved)).toBe(state)
    expect(saved.serialize()).toEqual(bytes)
    const root = saved.rootTextBlock!
    const style = root.text.styles.get('0:0')!
    root.text.styles.set('0:0', { ...style, timestamp: { ...style.timestamp, part2: 42 } })
    expect(history.observe(saved)).not.toBe(state)
    root.text.styles.set('0:0', style)
    const same = history.observe(saved)
    root.text.posX += 1
    expect(history.observe(saved)).not.toBe(same)
})

test('Undo cannot restore a deletion after a peer restores the page', () => {
    const history = new TextHistory()
    const start = {}, end = {}
    const original = RmDocument.empty(authorUuid)
    createRootText(original)
    insertText(original, null, 'a', { authorUuid })
    const before = RmDocument.parse(original.serialize())
    const b = insertText(before, rootTextCharPositions(before.rootTextBlock!.text)[0]!.id, 'bc', { authorUuid })
    const after = RmDocument.parse(before.serialize())
    applyOps(after, { shapes: [] }, [{ type: 'edit-root-text', deleteKeys: [crdtIdKey(b)] }], { authorUuid })
    history.remember(end, start, { before, after }, false)
    expect(pageText(after)).toBe('ac')
    expect(history.inverse(end, start, after)?.inserts[0]?.text).toBe('b')
    expect(history.inverse(end, start, before)).toBeNull()
    expect(history.inverse(end, start, original)).toBeNull()
    expect(history.inverse(start, end, before)).toBeNull()
})

test('Undo and Redo cannot claim a peer’s replacement text or formatting', () => {
    const history = new TextHistory()
    const start = {}, end = {}
    const before = RmDocument.empty(authorUuid)
    createRootText(before)
    const word = (writer: string, stylist: string) => {
        const doc = RmDocument.parse(before.serialize())
        insertText(doc, null, 'Friday', { authorUuid: writer })
        insertFormatCode(doc, null, 1, { authorUuid: stylist })
        return doc
    }
    const after = word(authorUuid, authorUuid)
    history.remember(end, start, { before, after }, true)
    expect(history.inverse(end, start, after)?.deleteKeys).toHaveLength(6)
    for (const peer of [word(tablet, tablet), word(authorUuid, tablet)]) {
        expect(history.inverse(end, start, peer)).toBeNull()
        expect(history.inverse(start, end, before)).toBeNull()
    }
})

test('a refresh that removes the selected layer keeps the next draw reachable', async () => {
    const { session, journal } = open()
    const id = journal.doc.createLayer('Second', { authorUuid })
    const layer = layerIdToRef(journal.doc, id)
    expect(hasLayer(session.document, layer)).toBe(true)
    const incoming = RmDocument.parse(journal.doc.serialize())
    const link = incoming.blocks.find(b => b.type === 'sceneGroupItem' &&
        b.nodeId?.part1 === id.part1 && b.nodeId.part2 === id.part2)
    if (link?.type !== 'sceneGroupItem') throw Error('Missing layer link')
    link.deletedLength = 1
    link.nodeId = null
    journal.doc = RmDocument.parse(incoming.serialize())
    session.refreshJournal('0', journal)
    expect(hasLayer(session.document, layer)).toBe(false)
    const draw = stroke(1)
    if (draw.type !== 'upsert-shape') throw Error('Missing projection')
    await session.apply([{ ...draw, layer }])
    expect([...session.document.tree().walk()].filter(([, item]) => item.kind === 'line')).toHaveLength(1)
})

test('queued writes block refresh, drain on close, and do not accept later edits', async () => {
    const { session, journal, updates } = open()
    session.refreshJournal('0', journal)
    expect(updates()).toBe(1)
    expect(() => session.refreshJournal('stale', journal)).toThrow('Page changed')
    const draw = session.apply([stroke(1)])
    const erase = session.apply([{ type: 'remove-shape', shapeId: 'shape:line', version: version(2) }])
    expect(() => session.refreshJournal('0', journal)).toThrow('Page changed')
    const drained = session.disposeAndDrainLocalWrites()
    await expect(session.apply([stroke(3)])).rejects.toThrow('Page closed')
    await Promise.all([draw, erase, drained])
    expect(session.localRevision).toBe('2')
    expect(session.currentOverlay.shapes).toEqual([])
    expect(updates()).toBe(1)
})

test('draw, undo, redo and stale undo preserve exactly one live projection after retry', async () => {
    const { session, journal, fail } = open()
    const undo: LocalOp = { type: 'remove-shape', shapeId: 'shape:line', version: version(2) }
    fail(true)
    await expect(session.apply([stroke(1)])).rejects.toThrow('Storage full')
    expect(session.pendingCount).toBe(1)
    expect(session.currentOverlay.shapes).toHaveLength(1)
    expect(journal.overlay.shapes).toHaveLength(0)
    expect(() => session.refreshJournal('0', journal)).toThrow('Page changed')
    fail(false)
    await session.savePending()
    await session.apply([undo])
    expect(session.currentOverlay.shapes).toHaveLength(0)
    await session.apply([stroke(3)])
    await session.apply([undo])
    const doc = RmDocument.parse(journal.doc.serialize())
    expect(session.pendingCount).toBe(0)
    expect(journal.overlay.shapes[0]?.version).toEqual(version(3))
    expect(doc.blocks.filter(b => b.type === 'sceneLineItem' && !b.deletedLength)).toHaveLength(1)
    expect(auditOverlay(doc, journal.overlay)).toEqual([])
})

test('a failed rich text plan keeps earlier ink and retries the draft once against its original character IDs', async () => {
    const { session, journal, fail } = open()
    const compose = () => session.applyStableLocalBatch(stage => {
        stage({ type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'α🖋\nTitle' }] })
        const line = rootTextCharPositions(session.textForFormatting()!).find(c => c.offset === -1)!
        stage({ type: 'edit-root-text', styles: [[crdtIdKey(line.id), ParagraphStyle.HEADING]] })
    })
    fail(true)
    await expect(session.apply([stroke(1)])).rejects.toThrow('Storage full')
    await expect(compose()).rejects.toThrow('Storage full')
    expect(session.pendingCount).toBe(1)
    expect(session.document.rootTextBlock).toBeFalsy()
    expect(journal.revision).toBe('0')
    fail(false)
    await compose()
    expect(session.pendingCount).toBe(0)
    expect(journal.revision).toBe('1')
    expect(journal.overlay.shapes).toHaveLength(1)
    expect(pageText(journal.doc)).toBe('α🖋\nTitle')
    expect(linearizeRootText(journal.doc.rootTextBlock!.text)[1]?.style).toBe(ParagraphStyle.HEADING)
})

test('formatting reads the newly assigned text positions without copying or mutating old ink', async () => {
    const { session, journal } = open()
    await session.apply([stroke(1)])
    const before = journal.doc
    const bytes = before.serialize()
    const block = before.blocks.find(b => b.type === 'sceneLineItem')!
    if (block.type !== 'sceneLineItem' || !block.line) throw Error('Missing pen')
    const line = block.line
    const points = line.points
    let anchor = ''
    await session.applyStableLocalBatch(stage => {
        stage({ type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'α🖋\nSubtitle' }] })
        Object.defineProperty(line, 'points', { configurable: true, get() { throw Error('Unrelated pen samples read') } })
        try {
            const draft = session.textForFormatting()!
            const separator = rootTextCharPositions(draft).find(c => c.offset === -1)!
            expect(separator.id.part2).toBeGreaterThan(before.maxClock())
            anchor = crdtIdKey(separator.id)
            stage({ type: 'edit-root-text', styles: [[anchor, ParagraphStyle.HEADING]] })
            expect(before.rootTextBlock).toBeNull()
        } finally {
            Object.defineProperty(line, 'points', { value: points, configurable: true, writable: true })
        }
    })
    expect(before.serialize()).toEqual(bytes)
    expect(pageText(journal.doc)).toBe('α🖋\nSubtitle')
    expect(journal.doc.rootTextBlock!.text.styles.get(anchor)?.value).toBe(ParagraphStyle.HEADING)
    expect(journal.overlay.shapes).toHaveLength(1)
})

test('a temporary reservation on the displayed page cannot displace a new paragraph style', async () => {
    const { journal, session } = open()
    journal.doc.reserveThrough(5000)
    await session.applyStableLocalBatch(stage => {
        stage({ type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'a\nb' }] })
        const separator = rootTextCharPositions(session.textForFormatting()!).find(c => c.offset === -1)!
        stage({ type: 'edit-root-text', styles: [[crdtIdKey(separator.id), ParagraphStyle.HEADING]] })
    })
    expect(linearizeRootText(journal.doc.rootTextBlock!.text)[1]!.style).toBe(ParagraphStyle.HEADING)
})

test('a failed text plan cannot change the saved column, its authors, styles or deleted IDs', async () => {
    const { session, journal } = open()
    createRootText(journal.doc)
    insertText(journal.doc, null, 'one\ntwo', { authorUuid: tablet })
    const original = journal.doc.serialize()
    const first = rootTextCharPositions(journal.doc.rootTextBlock!.text)[0]!
    await expect(session.applyStableLocalBatch(stage => {
        stage({
            type: 'edit-root-text', deleteKeys: [crdtIdKey(first.id)],
            inserts: [{ afterKey: null, text: '新' }],
            styles: [['0:0', ParagraphStyle.HEADING]],
        })
        const draft = session.textForFormatting()!
        expect(linearizeRootText(draft)[0]!.style).toBe(ParagraphStyle.HEADING)
        expect(journal.doc.serialize()).toEqual(original)
        throw Error('Invalid inline marks')
    })).rejects.toThrow('Invalid inline marks')
    expect(journal.doc.serialize()).toEqual(original)
    expect(session.pendingCount).toBe(0)
    expect(session.localRevision).toBe('0')
})

test('opaque native text prevents writing a new column or part of a batch', async () => {
    const { session, journal } = open()
    journal.doc.blocks.push({
        type: 'raw', blockType: BlockType.RootText, version: { min: 1, current: 1 },
        extraData: new Uint8Array(), data: Uint8Array.of(1), parseError: null,
    })
    const original = journal.doc.serialize()
    const edit: LocalOp = { type: 'edit-root-text', create: {} }
    await expect(session.apply([edit])).rejects.toBeInstanceOf(RootTextWireConflict)
    await expect(session.applyStableLocalBatch(stage => {
        stage(stroke(1))
        stage(edit)
    })).rejects.toBeInstanceOf(RootTextWireConflict)
    expect(session.pendingCount).toBe(0)
    expect(journal.doc.serialize()).toEqual(original)
    expect(journal.revision).toBe('0')
})

test('photo bytes and placement commit together, then a moved photo keeps its replacement identity', async () => {
    const { session, journal, photos, fail } = open()
    const vertices = [0, 0, 0, 0, 50, 0, 1, 0, 50, 50, 1, 1, 0, 50, 0, 1]
    const placement: Extract<LocalOp, { type: 'insert-image' }> = {
        type: 'insert-image', assetUuid: authorUuid, filename: authorUuid + '.png', vertices,
    }
    const bytes = Uint8Array.of(1, 2, 3)
    await expect(session.apply([placement])).rejects.toThrow('file')
    const collapsed = [239.9997, 269.9996, 0, 0, 240.0003, 270.0004, 1, 0,
        160.0003, 330.0004, 1, 1, 159.9997, 329.9996, 0, 1]
    await expect(session.apply([{ ...placement, vertices: collapsed, file: bytes }])).rejects.toThrow('Invalid image placement')
    expect(session.pendingCount).toBe(0)
    fail(true)
    await expect(session.insertJournalImage(placement, bytes)).rejects.toThrow('Storage full')
    expect(session.pendingCount).toBe(0)
    expect(photos).toHaveLength(0)
    expect(journal.revision).toBe('0')
    fail(false)
    await session.insertJournalImage(placement, bytes)
    const live = () => journal.doc.blocks.flatMap(b => b.type === 'sceneImageItem' && !b.deletedLength
        ? [new RefResolver(journal.doc).toRef(b.itemId)!] : [])
    const move: LocalOp = {
        type: 'move-image', item: live()[0]!, vertices: vertices.map((v, i) => i % 4 ? v : v + 20),
    }
    let bound = move.item
    const drag = (op: typeof move) => session.apply([op], () => {
        bound = session.nativeTarget(op)!
    })
    fail(true)
    await expect(drag(move)).rejects.toThrow('Storage full')
    expect(bound).not.toEqual(move.item)
    const moved = { ...move, item: bound, vertices: vertices.map((v, i) => i % 4 ? v : v + 40) }
    fail(false)
    await drag(moved)
    expect(bound).not.toEqual(moved.item)
    expect(live()).toEqual([bound])
    const placementAfterRetry = journal.doc.blocks.find(b => b.type === 'sceneImageItem' && !b.deletedLength)
    expect(placementAfterRetry?.type === 'sceneImageItem' && placementAfterRetry.image?.vertices).toEqual(moved.vertices)
    expect(photos).toEqual([bytes])
    fail(true)
    await expect(drag({ ...move, item: bound })).rejects.toThrow('Storage full')
    fail(false)
    await session.apply([{ type: 'remove-ink', items: [bound] }])
    expect(live()).toHaveLength(0)
    expect(session.pendingCount).toBe(0)
})

test('retrying a failed mixed paste keeps the file, ink and a subsequent image move together', async () => {
    const { session, journal, photos, fail } = open()
    const placement = {
        type: 'insert-image' as const, editorId: 'shape:photo', assetUuid: authorUuid, filename: authorUuid + '.png',
        vertices: [0, 0, 0, 0, 50, 0, 1, 0, 50, 50, 1, 1, 0, 50, 0, 1], file: Uint8Array.of(1, 2, 3),
    }
    fail(true)
    await expect(session.apply([placement, stroke(1)])).rejects.toThrow('Storage full')
    expect(session.pendingCount).toBe(2)
    expect(journal.revision).toBe('0')
    expect(photos).toEqual([])
    const item = session.nativeTarget(placement)!
    const move = { type: 'move-image' as const, item, vertices: placement.vertices.map((v, i) => i % 4 ? v : v + 20) }
    fail(false)
    await session.apply([move])
    expect(session.pendingCount).toBe(0)
    expect(journal.revision).toBe('1')
    expect(photos).toEqual([placement.file])
    expect(journal.overlay.shapes.map(shape => shape.shapeId)).toEqual(['shape:line'])
    const live = [...journal.doc.tree().walk()].flatMap(([id, image]) => image.kind === 'image'
        ? [{ vertices: image.vertices, item: new RefResolver(journal.doc).toRef(id) }] : [])
    const moved = session.nativeTarget(move)
    expect(moved).toBeDefined()
    expect(live).toEqual([{ vertices: move.vertices, item: moved! }])
    expect(live[0]!.item).not.toEqual(item)
})

test('a failed tablet stroke move can be moved again or erased before retry', async () => {
    const { session, journal, fail } = open()
    await session.apply([stroke(1), { type: 'release-shape', shapeId: 'shape:line', version: version(2) }])
    const line = () => {
        const doc = session.document
        const block = doc.blocks.find(b => b.type === 'sceneLineItem' && b.line && !b.deletedLength)
        if (block?.type !== 'sceneLineItem' || !block.line) throw Error('Missing line')
        return { ref: new RefResolver(doc).toRef(block.itemId)!, points: block.line.points }
    }
    let bound = line()
    const move = () => session.apply([{
        type: 'transform-ink',
        items: [{ ...bound, translation: { x: 20, y: 0 } }],
    }], () => { bound = line() })
    fail(true)
    await expect(move()).rejects.toThrow('Storage full')
    expect(bound.points[0]!.x).toBe(120)
    fail(false)
    await move()
    expect(bound.points[0]!.x).toBe(140)
    fail(true)
    await expect(move()).rejects.toThrow('Storage full')
    fail(false)
    await session.apply([{ type: 'remove-ink', items: [bound.ref] }])
    expect(journal.doc.blocks.some(b => b.type === 'sceneLineItem' && b.line)).toBe(false)
    expect(session.pendingCount).toBe(0)
})

test('native tree order survives a tablet rewrite grouped by author and clock', async () => {
    const { session, journal } = open()
    await session.apply([stroke(1), stroke(2, 200, 'shape:b'), stroke(3, 300, 'shape:c')])
    const doc = RmDocument.parse(journal.doc.serialize())
    const first = doc.blocks.find(b => b.type === 'sceneLineItem')!
    const pen = doc.appendLine({ ...first.line!, points: first.line!.points.map(point => ({ ...point, x: 150 })) },
        { authorUuid: tablet })
    const ink = doc.blocks.filter(b => b.type === 'sceneLineItem')
        .sort((a, b) => a.itemId.part1 - b.itemId.part1 || a.itemId.part2 - b.itemId.part2)
    doc.blocks.splice(0, doc.blocks.length, ...doc.blocks.filter(b => b.type !== 'sceneLineItem'), ...ink)
    expect(ink.map(b => b.line!.points[0]?.x)).toEqual([150, 100, 200, 300])
    const walk = [...RmDocument.parse(doc.serialize()).tree().walk()].filter(([, item]) => item.kind === 'line')
    expect(walk.flatMap(([, item]) => item.kind === 'line' ? [item.points[0]?.x] : [])).toEqual([100, 200, 300, 150])
    expect(pen.leftId).toEqual(walk[2]![0])
})

test('native paste, erase, Undo and a later move keep the pen colour and restored depth', () => {
    const doc = RmDocument.empty(tablet)
    const line = (color: PenColor): Line => ({
        kind: 'line', color, tool: Pen.FINELINER_2, thicknessScale: 1, startingLength: 0, moveId: null,
        timestamp: { part1: 0, part2: 0 }, points: [{ x: 0, y: 0, width: 40, speed: 14, pressure: 50, direction: 1 }],
    })
    const source = line(PenColor.HIGHLIGHT), argb = 0x81422304
    const apply = (op: LocalOp) => applyOps(doc, { shapes: [] }, [op], { authorUuid })
    const paste = { type: 'paste-ink', source, argb } as const
    const item = apply(paste).nativeIds!.get(paste)!
    const above = doc.appendLine(line(PenColor.RED), { authorUuid: tablet })
    const order = () => [...RmDocument.parse(doc.serialize()).tree().walk()]
        .flatMap(([, item]) => item.kind === 'line' ? [item.color] : [])
    const ink = (id: ItemRef) => doc.findLineItem(new RefResolver(doc).toId(id)!)!
    expect(readViewerInkArgb(ink(item).extraValueData)).toBe(argb)
    apply({ type: 'remove-ink', items: [item] })
    const undo = { type: 'restore-ink', source, item, argb } as const
    const restored = apply(undo).nativeIds!.get(undo)!
    expect(order()).toEqual([PenColor.HIGHLIGHT, PenColor.RED])
    expect(readViewerInkArgb(ink(restored).extraValueData)).toBe(argb)
    apply({ type: 'remove-ink', items: [restored] })
    const again = { ...undo, item: restored }
    const twice = apply(again).nativeIds!.get(again)!
    expect(order()).toEqual([PenColor.HIGHLIGHT, PenColor.RED])
    expect(doc.appendFrontier(above.parentId)).toEqual(above.itemId)
    apply({ type: 'transform-ink', items: [{ ref: twice, points: source.points.map(p => ({ ...p, x: 20 })) }] })
    expect(order()).toEqual([PenColor.HIGHLIGHT, PenColor.RED])
    expect(doc.appendFrontier(above.parentId)).toEqual(above.itemId)
    const moved = RmDocument.parse(doc.serialize()).blocks.find(b => b.type === 'sceneLineItem' && b.line?.moveId)
    expect(moved?.type === 'sceneLineItem' && readViewerInkArgb(moved.extraValueData)).toBe(argb)
})
