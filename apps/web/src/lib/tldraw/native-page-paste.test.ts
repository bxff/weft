import { beforeAll, expect, test } from 'bun:test'
import type { JSONContent } from '@tiptap/core'
import {
    createTLStore, DrawShapeUtil, getSchema, getTipTapDefaultExtensions, ImageShapeUtil, PageRecordType, TextShapeUtil, type Editor,
} from 'tldraw'
import { crdtIdEquals, encodeStyleExtra, END_MARKER, linearizeRootText, Pen, RmDocument, setParagraphStyle, type TextParagraph } from '@weft/rm-format'
import { argb, fixtureBook, fixturePage, sample } from '../../../../../fixtures/native-paste'
import init from '../../../../../device/target/revisions/weft_revisions.js'
import { CanvasPasteError, nativePaste, prepareCanvasPaste } from './canvas-paste'
import { StudioController } from './controller'
import { canvasParagraphs, describePage, readNativePages } from './native-page-file'
import { prepareNativePage } from './native-page-paste'
import { textFromNode } from './richtext-plain'

beforeAll(async () => {
    const url = new URL('../../../../../device/target/revisions/weft_revisions_bg.wasm', import.meta.url)
    await init({ module_or_path: await Bun.file(url).arrayBuffer() })
})
const signal = new AbortController().signal
const file = (bytes: Uint8Array, name = 'Drawing.RM') => new File([Uint8Array.from(bytes)], name)
const book = (bytes: Uint8Array) => file(bytes, 'Drawing.rmdoc')
const editor = {
    store: createTLStore(),
    options: { maxShapesPerPage: 1000, maxFilesAtOnce: 10 },
    getCurrentPageId: () => PageRecordType.createId('target'),
    getCurrentPageShapeIds: () => new Set(),
    getShapeUtil: (type: string) => type === 'draw' ? DrawShapeUtil.prototype
        : type === 'image' ? ImageShapeUtil.prototype : TextShapeUtil.prototype,
} as unknown as Editor
const direct = async () => { throw Error('Unexpected page picker') }

test('a real file takes precedence over accompanying text, links and previews, and a mixed batch fails closed', async () => {
    const page = file(fixturePage())
    const data = { files: [page], getData: () => '<div data-tldraw>preview</div>' } as unknown as DataTransfer
    expect(nativePaste(data)).toEqual({ type: 'files', files: [page] })
    const input = { type: 'files' as const, files: [page] }
    expect(await prepareCanvasPaste(editor, input, false)).toEqual({ type: 'native-page', file: page })
    await expect(prepareCanvasPaste(editor, input, true)).rejects.toThrow(/own library/)
    await expect(prepareCanvasPaste(editor, { type: 'files', files: [file(new Uint8Array(), 'one.png'), page] }, false))
        .rejects.toThrow(/one .rm page/)
})

test('stage complete native lines with fresh IDs without touching the editor', async () => {
    const source = file(fixturePage())
    const first = (await prepareNativePage(editor, source, signal, direct))!
    const second = (await prepareNativePage(editor, source, signal, direct))!
    const [shape] = first.content.shapes
    expect(first.content.rootShapeIds).toEqual([shape!.id])
    expect(shape!.meta.rmArgb).toBe(argb)
    expect(first.lines.get(shape!.id)!.line).toMatchObject({
        ...sample, timestamp: expect.any(Object),
        points: sample.points.map(p => ({ ...p, x: Math.fround(p.x), y: Math.fround(p.y) })),
    })
    expect(second.content.rootShapeIds).not.toEqual(first.content.rootShapeIds)
    expect(editor.store.has(shape!.id)).toBe(false)
    expect(first.content.assets).toEqual([])
    expect(first.notice).toBeUndefined()
})

test('a single visible page with text or a template pastes directly with a notice', async () => {
    const typed = file(fixturePage({ text: 'Paste me' }))
    const batch = (await prepareNativePage(editor, typed, signal, direct))!
    expect(batch.content.shapes.map(s => s.type)).toEqual(['text', 'draw'])
    expect(batch.notice).toContain('editable box')
    expect(batch.notice).not.toContain('template')
    const lined = book(fixtureBook([fixturePage()], { template: 'Lines' }))
    const ink = (await prepareNativePage(editor, lined, signal, direct))!
    expect(ink.notice).toBe('Kept the current paper template.')
})

test('pre-existing v6 tablet pages load the live strokes and exclude old erasures', async () => {
    for (const [name, count] of [['before', 174], ['after', 190]] as const) {
        const bytes = await Bun.file(new URL('../../../../../fixtures/diagram-' + name + '.rm', import.meta.url)).bytes()
        const batch = (await prepareNativePage(editor, file(bytes), signal, direct))!
        expect(batch.lines.size).toBe(count)
        expect(batch.content.shapes).toHaveLength(count)
        expect(batch.content.shapes.every(s => s.type === 'draw' && !s.meta.detached)).toBe(true)
    }
})

test('use live page order and review text, templates and hidden layers before any conversion', async () => {
    const input = book(fixtureBook([fixturePage({ blank: true }), fixturePage({ hidden: true, text: 'Tasks', task: true })],
        { template: 'Lines' }))
    const pages = await readNativePages(input, signal)
    expect(pages.map(describePage)).toEqual([
        { strokes: 0, photos: 0, text: false, hidden: false, layers: 1, template: 'Lines', anchored: false },
        { strokes: 2, photos: 0, text: true, textNotice: 'Checkboxes become [ ] or [x] text.', hidden: true, layers: 2, template: 'Lines', anchored: false },
    ])
    expect(await prepareNativePage(editor, input, signal, async () => undefined)).toBeUndefined()
    await expect(prepareNativePage(editor, input, signal, async () => 0)).rejects.toThrow(/no marks/)
    const batch = (await prepareNativePage(editor, input, signal, async () => 1))!
    expect(batch.content.shapes.map(s => s.type)).toEqual(['text', 'draw', 'draw'])
    expect(JSON.stringify(batch.content.shapes[0]!.props)).toContain('[x] ')
    const limited = { ...editor, options: { ...editor.options, maxShapesPerPage: 2 } } as Editor
    await expect(prepareNativePage(limited, input, signal, async () => 1)).rejects.toThrow(/too many marks/)
})

test('keep H3 and emphasis, and only literalize real task markers', () => {
    const paragraph = (style: number): TextParagraph => ({
        style, startId: END_MARKER, spans: [{ text: 'Plan', bold: false, italic: true }],
    })
    const rich = canvasParagraphs([3, 6, 7, 8, 9].map(paragraph))
    expect(rich.content[0]).toMatchObject({
        type: 'heading', attrs: { level: 3 }, content: [{ text: 'Plan', marks: [{ type: 'italic' }] }],
    })
    expect(textFromNode(rich).split('\n')).toEqual(['Plan', '[ ] Plan', '[x] Plan', '    [ ] Plan', '    [x] Plan'])
    expect(() => canvasParagraphs([paragraph(23)])).toThrow(CanvasPasteError)
})

test('packed zero, hierarchy, task bits and size overrides project into one valid SDK text box', async () => {
    const doc = RmDocument.parse(fixturePage({ text: 'Parent\nNumber\nDeep\nBullet\nDone\nTitle' }))
    const rows = linearizeRootText(doc.rootTextBlock!.text)
    const authorUuid = crypto.randomUUID()
    const properties = [0, 0x21, 0x22, 1, 0x110, 0x111]
    rows.forEach((p, i) => setParagraphStyle(doc, p.startId, i ? 1 : 7, {
        authorUuid, indent: properties[i]!, extra: i === 5 ? encodeStyleExtra({ size: 3 }) : undefined,
    }))
    const batch = (await prepareNativePage(editor, file(doc.serialize()), signal, direct))!
    const shape = batch.content.shapes[0]!
    if (shape.type !== 'text') throw Error('Missing text')
    const rich = shape.props.richText
    getSchema(getTipTapDefaultExtensions()).nodeFromJSON(rich).check()
    expect(textFromNode(rich)).toBe('Parent\nNumber\nDeep\nBullet\n[x] Done\nTitle')
    const blocks = (rich.content[0] as JSONContent).content![0]!.content!
    expect(blocks.map(n => n.type)).toEqual(['paragraph', 'orderedList', 'bulletList'])
    expect(blocks[1]!.content![0]!.content![1]!.type).toBe('orderedList')
    expect(rich.content.at(-1)).toMatchObject({ type: 'heading', attrs: { level: 2 } })
    expect(batch.notice).toContain('Checkboxes')
    expect(batch.notice).toContain('numbering')
})

test('a marker alone counts as text, and a hidden task code never creates a task warning', async () => {
    const doc = RmDocument.parse(fixturePage({ text: '\n' }))
    const authorUuid = crypto.randomUUID()
    setParagraphStyle(doc, END_MARKER, 1, { authorUuid, indent: 0 })
    expect(describePage({ ink: doc.serialize() }).text).toBe(true)
    const batch = (await prepareNativePage(editor, file(doc.serialize()), signal, direct))!
    const shape = batch.content.shapes[0]!
    if (shape.type !== 'text') throw Error('Missing text')
    expect(textFromNode(shape.props.richText)).toBe('• \n')
    expect(batch.notice).toContain('typed markers')
    expect(batch.notice).not.toContain('Checkboxes')
    setParagraphStyle(doc, END_MARKER, 7, { authorUuid, indent: 0x110, extra: encodeStyleExtra({ size: 1 }) })
    expect(describePage({ ink: doc.serialize() }).text).toBe(false)
})

test('invalid, oversized, incomplete and printed books never reach the editor or start a partial paste', async () => {
    const ink = fixturePage()
    const photo = fixturePage({ photos: true })
    const limit = (name: string, size: number) => ({ name, size }) as File
    for (const [source, message] of [
        [limit('big.rm', (32 << 20) + 1), /32 MiB/], [limit('big.rmdoc', (128 << 20) + 1), /128 MiB/],
        [file(ink.slice(0, -3)), /v6/], [file(photo), /complete .rmdoc/],
        [book(ink), /unencrypted/], [book(fixtureBook([ink], { pdf: true })), /PDF and EPUB/],
        [book(fixtureBook([ink, photo])), /photo is missing/],
        [book(fixtureBook([ink], { badCrc: true })), /complete/],
        [book(fixtureBook([ink, ink], { omit: 1 })), /Page 2 is missing/],
    ] as const) await expect(prepareNativePage(editor, source, signal, direct)).rejects.toThrow(message)
    await expect(prepareNativePage(editor, file(fixturePage({ blank: true })), signal, direct)).rejects.toThrow(/no marks/)
    for (const opaque of [false, true]) {
        const doc = RmDocument.parse(ink)
        const block = doc.blocks.find(b => b.type === 'sceneLineItem')!
        if (opaque) block.extraValueData = Uint8Array.from([...block.extraValueData, 52, 0, 0, 0, 0])
        else block.line!.tool = Pen.ERASER
        await expect(prepareNativePage(editor, file(doc.serialize()), signal, direct)).rejects.toThrow(CanvasPasteError)
    }
})

test('leaving the destination while choosing a page aborts before staging', async () => {
    const abort = new AbortController()
    const input = book(fixtureBook([fixturePage(), fixturePage()]))
    await expect(prepareNativePage(editor, input, abort.signal, async () => {
        abort.abort(new Error('Left notebook'))
        return 1
    })).rejects.toThrow('Left notebook')
})

test('an asset registry crop is never exposed by copying the full photo', () => {
    const doc = RmDocument.parse(fixturePage({ photos: true }))
    const registry = doc.blocks.find(b => b.type === 'sceneImageInfo')!
    // Native optional rectangle, separate from the full texture on each placement.
    const entry = registry.images[0]!
    entry.flags = { ...entry.flags, value: Uint8Array.of(17, 1, 36, 0, 0, 0, 0, 52, 0, 0, 0, 0,
        68, 20, 0, 0, 0, 84, 30, 0, 0, 0) }
    expect(() => describePage({ ink: doc.serialize() })).toThrow(/cropped/)
})

test('reject lossy v1 pen conversions and SDK point overflows before insertion', async () => {
    for (const property of ['direction', 'width', 'x'] as const) {
        const doc = RmDocument.parse(fixturePage())
        const block = doc.blocks.find(b => b.type === 'sceneLineItem')!
        if (property === 'x') block.line!.points[1]!.x = 200_000
        else {
            block.version = { min: 1, current: 1 }
            block.line!.points[0]![property] = property === 'direction' ? -5 : 18.88
        }
        await expect(prepareNativePage(editor, file(doc.serialize()), signal, direct))
            .rejects.toThrow(property === 'x' ? /too large/ : /older pen samples/)
    }
})

test('a change of the implicit destination layer cancels a pending native paste', async () => {
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    const statuses: { error: string }[] = []
    const controller = Object.assign(Object.create(StudioController.prototype), {
        activeLayer: null, pendingCommands: new Set(), session: { document: doc },
        editor: { getIsReadonly: () => false },
        opts: { notebook: { current: () => true, status: (status: { error: string }) => statuses.push(status) } },
    })
    const work = controller.paste({ type: 'files', files: [file(fixturePage())], point: { x: 0, y: 0 } })
    const first = doc.blocks.find(b => b.type === 'sceneGroupItem')!
    doc.createLayer('New default', { authorUuid })
    first.nodeId = null
    first.deletedLength = 1
    await work
    expect(statuses).toEqual([{ error: 'The destination layer changed. Select a layer and paste again.' }])
})

test('a nested native group needs confirmation even on one visible layer', async () => {
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    const parentId = doc.defaultLayerId()!
    const group = doc.createLayer('Nested', { authorUuid })
    const edge = doc.blocks.find(b => b.type === 'sceneGroupItem' && b.nodeId && crdtIdEquals(b.nodeId, group))
    if (edge?.type !== 'sceneGroupItem') throw Error('Missing nested group')
    edge.parentId = parentId
    edge.leftId = END_MARKER
    doc.appendLine(sample, { authorUuid, parentId: group })
    const batch = await prepareNativePage(editor, file(doc.serialize()), signal, async pages => {
        expect(pages[0]).toMatchObject({ strokes: 1, layers: 1, nested: true })
        return undefined
    })
    expect(batch).toBeUndefined()
})
