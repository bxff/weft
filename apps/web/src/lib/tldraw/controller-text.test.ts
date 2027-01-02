/**
 * textFromNode: TipTap doc -> the plain text the projection renders.
 * Paragraphs join by '\n' (no trailing newline on the last block), and empty
 * paragraphs (TipTap omits `content`) survive as blank lines.
 */

import { expect, test } from 'bun:test'
import {
    ANCHOR_TEXT_END, Pen, PenColor, RmDocument, createRootText, crdtId, insertText, lww, setParagraphStyle,
} from '@weft/rm-format'
import { RM_SCALE } from '@weft/rm-ink'
import { PDF_INK_PER_PT } from '@weft/rm-ink/sheet'
import { OfflineSession } from '@weft/sync-engine'
import { StudioController } from './controller'
import { textFromNode } from './richtext-plain'

const p = (text?: string) => ({
    type: 'paragraph',
    ...(text ? { content: [{ type: 'text', text }] } : {}),
})
const doc = (...content: object[]) => ({ type: 'doc', content })

test('only a mounted guest editor exposes its unresolved device text for local copying', () => {
    const notebook = { sharedEditor: true, preview: false, current: () => true }
    const controller = Object.assign(Object.create(StudioController.prototype), { opts: { notebook } })
    expect(controller.guestTextDraft).toBeUndefined()
    controller.deviceTextConflict = { text: 'one\ntwo' }
    expect(controller.guestTextDraft).toBe('one\ntwo')
    notebook.preview = true
    expect(controller.guestTextDraft).toBeUndefined()
    notebook.preview = false
    notebook.sharedEditor = false
    expect(controller.guestTextDraft).toBeUndefined()
    notebook.sharedEditor = true
    notebook.current = () => false
    expect(controller.guestTextDraft).toBeUndefined()
    notebook.current = () => true
    controller.disposed = true
    expect(controller.guestTextDraft).toBeUndefined()
})

test('single paragraph has no trailing newline', () => {
    expect(textFromNode(doc(p('tldraw')))).toBe('tldraw')
})

test('paragraphs join with newline separators', () => {
    expect(textFromNode(doc(p('one'), p('two')))).toBe('one\ntwo')
})

test('empty paragraphs survive as blank lines', () => {
    expect(textFromNode(doc(p('a'), p(), p('b')))).toBe('a\n\nb')
    expect(textFromNode(doc(p('a'), p()))).toBe('a\n')
})

test('headings count as blocks', () => {
    expect(
        textFromNode(doc({ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'title' }] }, p('body'))),
    ).toBe('title\nbody')
})

test('list items flatten to their paragraph lines', () => {
    const list = {
        type: 'bulletList',
        content: [
            { type: 'listItem', content: [p('first')] },
            { type: 'listItem', content: [p('second')] },
        ],
    }
    expect(textFromNode(doc(list))).toBe('first\nsecond')
})

test('marked text and hard breaks stay inline', () => {
    const para = {
        type: 'paragraph',
        content: [
            { type: 'text', text: 'bo', marks: [{ type: 'bold' }] },
            { type: 'text', text: 'ld' },
        ],
    }
    expect(textFromNode(doc(para))).toBe('bold')
})

test('projection preserves marked text, hard breaks and astral characters across leaves', () => {
    const leaves = [
        { type: 'text', text: 'A\uD83D', marks: [{ type: 'bold' }] },
        { type: 'text', text: '\uDD8BD', marks: [{ type: 'italic' }] },
        { type: 'hardBreak' },
        { type: 'text', text: 'é' },
    ]
    expect(textFromNode(doc({ type: 'paragraph', content: leaves }))).toBe('A🖋D\né')
})

test('new clocks read committed and issued stamps without projecting a pending journal write', async () => {
    const authorUuid = 'c8050a7c-0000-4000-a000-000000000001'
    const paper = RmDocument.empty(authorUuid)
    const serialize = paper.serialize.bind(paper)
    let serialized = 0
    paper.serialize = () => { serialized++; return serialize() }
    const ahead = Date.now() + 86_400_000
    const peer = (delta: number) => ({ ts: ahead + delta, actor: 'peer' })
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const shapeId = 'shape:label'
    const session = new OfflineSession({
        revision: '1', authorUuid, doc: paper,
        overlay: {
            shapes: [{
                shapeId, kind: 'text', props: {}, x: 0, y: 0, rotation: 0, renderRevision: '',
                state: 'live', rendered: [], version: peer(10), opacity: 1, opacityVersion: peer(11),
                browserIndex: 'a1', browserIndexVersion: peer(12),
            }],
            tombstones: { 'shape:gone': peer(30) },
        },
        async commit() { entered.resolve(); await release.promise; throw Error('Write refused') },
    }, () => {})
    const controller = Object.assign(Object.create(StudioController.prototype), {
        session, issuedShapeVersions: new Map(), opts: { clientId: 'local' },
    })
    const version = controller.shapeEditVersion(shapeId)
    expect(version).toEqual({ ts: ahead + 13, actor: 'local' })
    const write = session.apply([{ type: 'set-opacity', shapeId, opacity: 0.25, version }])
    await entered.promise
    try {
        expect(controller.shapeEditVersion(shapeId).ts).toBe(ahead + 14)
        expect(controller.shapeEditVersion('shape:gone').ts).toBe(ahead + 31)
        expect(serialized).toBe(0)
    } finally {
        release.resolve()
        await expect(write).rejects.toThrow('Write refused')
    }
    // An actual preview must still expose the failed edit for retry.
    expect(session.currentOverlay.shapes[0]?.opacity).toBe(0.25)
    expect(session.pendingCount).toBe(1)
})

test('paste follows changes to the paper and PDF bounds without measuring stroke height', () => {
    const authorUuid = 'c8050a7c-0000-4000-a000-000000000001'
    const journal = {
        revision: '1', authorUuid, doc: RmDocument.empty(authorUuid), overlay: { shapes: [] },
        async commit() { throw Error('Unexpected save') },
    }
    const session = new OfflineSession(journal, () => {})
    let reads = 0
    const moves: unknown[] = []
    const controller = Object.assign(Object.create(StudioController.prototype), {
        session, opts: { notebook: { journal } },
        editor: {
            getSelectedShapes: () => [{ id: 'shape:new', parentId: 'page:first' }],
            getSelectionPageBounds: () => ({
                minX: 9960, maxX: 10040, minY: -120, w: 80, h: 20, center: { x: 10000, y: -110 },
            }),
            getViewportPageBounds: () => ({ center: { x: 15000, y: 100 } }),
            nudgeShapes: (_roots: unknown, shift: unknown) => moves.push(shift),
        },
    })
    const check = (width: number, height: number) => {
        reads = 0
        controller.keepPasteOnPaper(new Set())
        expect(reads).toBe(0)
        expect(moves.pop()).toEqual({ x: width * RM_SCALE / 2 - 40 - 10000, y: 210 })
        expect(controller.getPageGeometry()).toMatchObject({ w: width * RM_SCALE, h: height * RM_SCALE })
    }
    check(1872, 2954)
    const doc = RmDocument.empty(authorUuid)
    doc.createLayer('Second', { authorUuid })
    const first = doc.blocks.find(b => b.type === 'sceneInfo')!
    doc.blocks.push({ ...first, paperSize: [2160, 1620] })
    const line = doc.appendLine({
        kind: 'line', color: PenColor.BLACK, tool: Pen.FINELINER_2, thicknessScale: 1, startingLength: 0,
        timestamp: { part1: 0, part2: 0 }, moveId: null,
        points: [{ x: 0, y: 4000, speed: 0, direction: 0, width: 40, pressure: 150 }],
    }, { authorUuid }).line!
    const points = line.points
    Object.defineProperty(line, 'points', { get() { reads++; return points } })
    session.refreshJournal('1', { revision: '2', doc, overlay: journal.overlay })
    check(2160, 4400)
    expect(reads).toBeGreaterThan(0)
    check(2160, 4400)
    expect(reads).toBe(0)
    const source = { fileIndex: 0, zoom: { pageWidth: 1327, pageHeight: 1580 } }
    controller.opts.notebook.journal = { ...journal, source }
    check(1327, 4060)
    expect(reads).toBe(0)
    controller.opts.notebook.paper = { w: 612, h: 792 }
    check(612 * PDF_INK_PER_PT, 4060)
    controller.opts.notebook.journal.source = { fileIndex: null }
    check(2160, 4400)
    expect(reads).toBe(0)
})

test('a committed stroke can size the mounted canvas and the later poll without expanding its points', () => {
    const authorUuid = 'c8050a7c-0000-4000-a000-000000000001'
    const paper = RmDocument.empty(authorUuid)
    paper.appendLine({
        kind: 'line', color: PenColor.BLACK, tool: Pen.FINELINER_2, thicknessScale: 1, startingLength: 0,
        timestamp: crdtId(0, 0), moveId: null,
        points: [0, 4000, 20].map(y => ({ x: 0, y, speed: 0, direction: 0, width: 40, pressure: 150 })),
    }, { authorUuid })
    const doc = RmDocument.parse(paper.serialize(), { deferPoints: true })
    const stroke = doc.blocks.find(b => b.type === 'sceneLineItem')
    if (stroke?.type !== 'sceneLineItem' || !stroke.line) throw Error('Missing pen')
    const journal = { authorUuid, revision: '1', doc, overlay: { shapes: [] },
        async commit() { throw Error('Unexpected write') } }
    const session = new OfflineSession(journal, () => {})
    const controller = Object.assign(Object.create(StudioController.prototype), {
        session, opts: { notebook: { journal } }, layoutGen: 0,
    })
    expect(controller.getPageGeometry().h).toBeCloseTo(4400 * RM_SCALE, 4)
    controller.layoutGen++
    expect(controller.pollPageGeometry().h).toBeCloseTo(4400 * RM_SCALE, 4)
    expect(Object.getOwnPropertyDescriptor(stroke.line, 'points')?.get).toBeDefined()
    stroke.line.points[1]!.y = 5000
    controller.layoutGen++
    expect(controller.pollPageGeometry().h).toBeCloseTo(5400 * RM_SCALE, 4)
})

test('page bounds retry a failed layout, follow settled fonts and include an uncommitted erasure', async () => {
    const authorUuid = 'c8050a7c-0000-4000-a000-000000000001'
    const paper = RmDocument.empty(authorUuid)
    createRootText(paper)
    insertText(paper, null, 'One', { authorUuid })
    setParagraphStyle(paper, crdtId(0, 0), 1, { authorUuid })
    const layer = paper.blocks.find(b => b.type === 'treeNode' && b.nodeId.part2 === 11)
    if (layer?.type !== 'treeNode') throw Error('Missing native layer')
    const stamp = crdtId(1, 1000)
    layer.anchorId = lww(stamp, ANCHOR_TEXT_END)
    layer.anchorType = lww(stamp, 2)
    layer.anchorThreshold = lww(stamp, 35.74803161621094)
    layer.anchorOriginX = lww(stamp, 0)
    const row = paper.appendLine({
        kind: 'line', color: PenColor.BLACK, tool: Pen.FINELINER_2, thicknessScale: 1, startingLength: 0,
        timestamp: crdtId(0, 0), moveId: null,
        points: [{ x: 0, y: 4000, speed: 0, direction: 0, width: 40, pressure: 150 }],
    }, { authorUuid, parentId: layer.nodeId })
    const groups = paper.anchoredGroups.bind(paper)
    let attempts = 0
    paper.anchoredGroups = () => {
        if (++attempts === 1) throw Error('First layout unavailable')
        return groups()
    }
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const journal = {
        revision: '1', authorUuid, doc: paper, overlay: { shapes: [] },
        async commit() { entered.resolve(); await release.promise; throw Error('Write refused') },
    }
    const session = new OfflineSession(journal, () => {})
    const controller = Object.assign(Object.create(StudioController.prototype), {
        session, opts: { notebook: { journal } }, layoutGen: 0,
    })
    const height = () => controller.getPageGeometry().h / RM_SCALE
    expect(height()).toBeCloseTo(4400, 4)
    // END type 2 follows the last body baseline, 234 + 33.59375.
    expect(height()).toBeCloseTo(4667.59375, 4)
    const settled = attempts
    expect(height()).toBeCloseTo(4667.59375, 4)
    expect(attempts).toBe(settled)
    controller.layoutGen++
    expect(height()).toBeCloseTo(4667.59375, 4)
    expect(attempts).toBeGreaterThan(settled)

    const write = session.apply([{ type: 'remove-ink', items: [{ authorUuid, clock: row.itemId.part2 }] }])
    await entered.promise
    try {
        expect(session.pendingCount).toBe(1)
        const serialize = paper.serialize
        paper.serialize = () => { throw Error('A paper-size poll replayed a pending edit') }
        try {
            expect(controller.pollPageGeometry()).toBeUndefined()
        } finally {
            paper.serialize = serialize
        }
        expect(height()).toBeCloseTo(2954, 4)
        expect(session.savedPage.doc).toBe(paper)
        expect(row.deletedLength).toBe(0)
    } finally {
        release.resolve()
        await expect(write).rejects.toThrow('Write refused')
    }
    expect(height()).toBeCloseTo(2954, 4)
    expect(controller.pollPageGeometry().h).toBeCloseTo(2954 * RM_SCALE, 4)
})
