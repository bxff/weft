import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
    ANCHOR_TEXT_END, BlockType, DataStream, END_MARKER, HEADER_V6, RmDocument,
    TaggedBlockReader, TaggedBlockWriter, convertLegacyPage, crdtId, createRootText, insertText, lww, isImage, uuidToBytesLE,
    imageMoveOrigin, readBlocks, splitLines, withImageMoveOrigin, writeBlocks,
    type RmBlock, type SceneLineItemBlock,
} from '../src/index'

const authorUuid = '03020100-0504-0706-0809-0a0b0c0d0e0f'
const second = '13121110-1514-1716-1819-1a1b1c1d1e1f'
const blank = new Uint8Array()
const line = {
    kind: 'line' as const, tool: 2, color: 0, thicknessScale: 1, startingLength: 0,
    moveId: null, timestamp: END_MARKER,
    points: [{ x: 0, y: 1, width: 8, speed: 2, pressure: 127, direction: 1 }],
}

test('all repository pages retain exact bytes through nested and interleaved codec calls', () => {
    for (const path of new Bun.Glob('*.rm').scanSync(join(import.meta.dir, '../../../fixtures'))) {
        const input = readFileSync(join(import.meta.dir, '../../../fixtures', path))
        const blocks = readBlocks(input, { strictFraming: true })
        const first = blocks.next().value!
        const copy = RmDocument.parse(input)
        expect(input.equals(copy.serialize())).toBeTrue()
        expect(input.equals(writeBlocks([first, ...blocks]))).toBeTrue()
    }
})

test('legacy append histories preserve every slot and subsequent ID on a save', () => {
    const bytes = readFileSync(join(import.meta.dir, '../../../fixtures/ferrari-poc-append-history.rm'))
    const doc = RmDocument.parse(bytes)
    const tables = doc.blocks.filter(block => block.type === 'authorIds')
    const first = tables[0]!.authors
    expect(tables).toHaveLength(12)
    expect(tables.some(block => block.authors.get(2) !== first.get(2))).toBeTrue()
    expect(doc.authorTable()).toEqual(first)
    const next = doc.nextId(first.get(2)!)
    expect(next).toEqual(crdtId(2, 1500))
    const reopened = RmDocument.parse(doc.serialize())
    expect(reopened.authorTable()).toEqual(first)
    expect(reopened.appendLine(line, { authorUuid: first.get(2)! }).itemId).toEqual(next)
    expect(Buffer.from(reopened.serialize()).subarray(0, bytes.length).equals(bytes)).toBeTrue()
})

test('slot and clock boundaries use the 126 encodings emitted by the native ARM64 writer', () => {
    const data = new DataStream()
    for (const slot of [0, 1, 127, 128, 255, 256, 16383, 16384, 65535]) {
        for (const clock of [0, 1, 127, 128, 255, 256, 16383, 16384, 2 ** 31, 2 ** 32, 2 ** 42, 2 ** 48 - 3, 2 ** 48 - 2, 2 ** 48 - 1]) {
            const at = data.tell()
            data.writeCrdtId(crdtId(slot, clock))
            data.seek(at)
            expect(data.readCrdtId()).toEqual(crdtId(slot, clock))
        }
    }
    expect(createHash('sha256').update(data.getBytes()).digest('hex'))
        .toBe('0bd2ac7ee5a65d5fe3e6b23edbed959d03cf75b369963eee0b6eba2e1a163405')
    expect(() => data.writeCrdtId(crdtId(65536, 1))).toThrow()
    expect(() => data.writeCrdtId(crdtId(1, 2 ** 48))).toThrow()
    expect(() => new DataStream(Uint8Array.of(0x80, 0)).readVaruint()).toThrow()
    expect(() => new DataStream(Uint8Array.of(0x80, 0x80, 4, 0)).readCrdtId()).toThrow()

    const page = RmDocument.empty(authorUuid)
    const registrations = page.blocks.find(block => block.type === 'authorIds')!
    registrations.authors.set(65535, second)
    page.reserveThrough(2 ** 40)
    page.reserveThrough(3)
    const mark = page.appendLine(line, { authorUuid: second })
    expect(mark.itemId).toEqual(crdtId(65535, 2 ** 40 + 1))
    const copy = RmDocument.parse(page.serialize())
    expect(copy.nextId(second)).toEqual(crdtId(65535, 2 ** 40 + 2))
    expect(copy.serialize()).toEqual(page.serialize())
})

test('required versions stop iteration before any partial output, optional extensions survive', () => {
    const writer = new TaggedBlockWriter()
    writer.writeHeader()
    const ext = Uint8Array.of(13, 12, 5)
    writer.block(BlockType.AuthorIds, 1, 9, () => writer.data.writeVaruint(0), ext)
    writer.block(221, 0, 19, () => writer.data.writeBytes(Uint8Array.of(1, 2)), ext)
    const bytes = writer.getBytes()
    const parsed = [...readBlocks(bytes)]
    expect(parsed.map(b => b.type)).toEqual(['authorIds', 'raw'])
    expect(parsed.map(b => b.headerExtension)).toEqual([ext, ext])
    expect(writeBlocks(parsed)).toEqual(bytes)
    const reader = new TaggedBlockReader(bytes)
    reader.readHeader()
    expect(reader.readBlockHeader()?.headerExtension).toEqual(ext)
    expect(reader.endBlock()).toEqual(Uint8Array.of(0))
    expect(reader.readBlockHeader()?.blockType).toBe(221)
    expect(reader.endBlock()).toEqual(Uint8Array.of(1, 2))
    for (let i = 1; i < 13; i++) {
        const short = bytes.subarray(0, bytes.length - i)
        expect(() => readBlocks(short, { strictFraming: true }).next()).toThrow()
    }
    for (const [tag, min] of [[14, 3], [15, 2], [221, 1]] as const) {
        const newer = Uint8Array.from([...bytes, 0, 0, 0, 0, 0, min, 10, tag])
        expect(() => readBlocks(newer, { reader: '3.26' }).next()).toThrow()
        if (tag === 221) expect(() => readBlocks(newer).next()).toThrow()
        else expect(writeBlocks(readBlocks(newer))).toEqual(newer)
    }
    expect(() => readBlocks(bytes.subarray(0, HEADER_V6.length - 1)).next()).toThrow()
})

test('only the prelude accepts a migration record', () => {
    const migration = RmDocument.empty(authorUuid).blocks.find(b => b.type === 'migrationInfo')!
    const optional = { ...migration, version: { ...migration.version, min: 0 } }
    const input = writeBlocks([migration, optional])
    const blocks = [...readBlocks(input)]
    expect(blocks.map(b => b.type)).toEqual(['migrationInfo', 'raw'])
    expect(writeBlocks(blocks)).toEqual(input)
    expect(() => readBlocks(writeBlocks([migration, migration])).next()).toThrow()
})

test('public tagged strings preserve the BOM, large tag numbers and optional format', () => {
    const writer = new TaggedBlockWriter()
    const tag = 2 ** 32 + 7
    writer.writeStringWithFormat(tag, '\ufeff🌱', 51)
    writer.writeString(1, '')
    const reader = new TaggedBlockReader(writer.getBytes())
    expect(reader.hasSubblock(7)).toBeFalse()
    expect(reader.hasSubblock(tag)).toBeTrue()
    const [text, format, body] = reader.readStringWithFormat(tag)
    expect([text, format]).toEqual(['🌱', 51])
    expect(body).toEqual(Uint8Array.of(7, 1, ...new TextEncoder().encode('\ufeff🌱'), 0x24, 51, 0, 0, 0))
    expect(reader.readString(1)).toBe('')
    expect(new TaggedBlockReader(Uint8Array.of(1, 2, 3)).readBlockHeader()).toBeNull()
})

test('a malformed bounded body is kept raw without consuming the next record', () => {
    for (const bad of [
        [0x0c, 0xff, 0xff, 0xff, 0xff],
        [1, 0x0c, 0xff, 0xff, 0xff, 0xff],
        [0x80, 0x80, 0x80, 0x80, 0x10],
        [0x80, 0x00],
    ]) {
        const bytes = Uint8Array.from([...HEADER_V6, bad.length, 0, 0, 0, 0, 0, 1, 9, ...bad,
            1, 0, 0, 0, 0, 0, 1, 9, 0])
        const blocks = [...readBlocks(bytes, { strictFraming: true })]
        expect(blocks.map(b => b.type)).toEqual(['raw', 'authorIds'])
        expect(writeBlocks(blocks)).toEqual(bytes)
    }
})

test('camera, canvas and orientation stamps reserve clocks and unresolved author slots', () => {
    const page = RmDocument.empty(authorUuid)
    const writer = new TaggedBlockWriter()
    for (const [field, slot, clock] of [[6, 2, 500], [8, 3, 700], [9, 4, 900]] as const) {
        writer.subblock(field, () => {
            writer.writeId(1, crdtId(slot, clock))
            writer.subblock(2, () => {
                if (field === 9) writer.data.writeVaruint(0xffffffff)
                else for (let i = 0; i < (field === 6 ? 4 : 2); i++) writer.data.writeFloat64(0)
            })
        })
    }
    writer.data.writeBytes(Uint8Array.of(255, 254, 253))
    page.blocks.push({
        type: 'sceneInfo', version: { min: 0, current: 1 }, extraData: writer.getBytes(),
        currentLayer: { timestamp: END_MARKER, value: END_MARKER }, backgroundVisible: null,
        rootDocumentVisible: null, paperSize: null,
    })
    const bytes = page.serialize()
    const copy = RmDocument.parse(bytes)
    expect(copy.serialize()).toEqual(bytes)
    expect(copy.nextId(second)).toEqual(crdtId(5, 901))
})

test('repeated image registries choose the last row per block and compare fields across blocks', () => {
    // 1 is lexically smaller in print, but 2 starts with the smaller wire byte.
    const first = '010000ff-0000-4000-8000-000000000000'
    const other = 'ff000001-0000-4000-8000-000000000000'
    for (const [a, x, b, y, firstWins] of [
        [1, 25, 2, 24, true], [1, 24, 2, 25, false],
        // The WASM bridge must not truncate native clocks to 32 bits.
        [1, 2 ** 40 + 25, 2, 25, true], [2, 25, 1, 2 ** 40 + 25, false],
        [1, 2 ** 48 - 4096, 2, 2 ** 48 - 4096, false],
        [1, 25, 2, 25, false], [2, 25, 1, 25, true], [1, 25, 1, 25, false],
        [0, 0, 0, 0, false], [0, 25, 2, 25, true], [2, 25, 0, 25, false],
        [4, 25, 2, 25, true], [2, 25, 4, 25, false], [4, 25, 5, 25, false],
    ] as const) {
        const page = RmDocument.empty(first)
        page.resolveAuthor(other)
        page.appendImage({
            kind: 'image', uuid: lww(END_MARKER, uuidToBytesLE(authorUuid)), timestamp: END_MARKER,
            vertices: [], indices: [], filename: null,
        }, { authorUuid: first })
        const row = (slot: number, clock: number, name: string, flagsClock: number) => ({
            uuid: authorUuid, filename: lww(crdtId(slot, clock), name),
            flags: lww(crdtId(slot, flagsClock), Uint8Array.of(flagsClock)),
        })
        const registry = { type: 'sceneImageInfo' as const, version: { min: 3, current: 3 }, extraData: blank }
        page.blocks.push({ ...registry, images: [
            row(2, 200, 'superseded.png', 200), row(a, x, 'first.png', 31),
        ] }, { ...registry, images: [row(b, y, 'second.jpg', 30)] })
        const bytes = page.serialize()
        const copy = RmDocument.parse(bytes)
        const tree = copy.tree()
        const photo = [...tree.walk()].map(([, item]) => item).find(isImage)
        expect(photo?.filename).toBe(firstWins ? 'first.png' : 'second.jpg')
        expect(tree.imageRegistry.get(authorUuid)?.flags.value).toEqual(Uint8Array.of(31))
        expect(copy.serialize()).toEqual(bytes)
    }
})

test('repeated layer metadata resolves each timestamp and a new visibility edit survives reopen', () => {
    const page = RmDocument.empty(authorUuid)
    page.resolveAuthor(second)
    const layer = page.defaultLayerId()!
    const first = page.blocks.find(b => b.type === 'treeNode' && b.nodeId.part2 === layer.part2)!
    if (first.type !== 'treeNode') throw Error('missing layer')
    first.label = lww(crdtId(1, 28), 'first')
    first.visible = lww(crdtId(1, 25), false)
    page.blocks.push({ ...first, label: lww(crdtId(2, 27), 'second'), visible: lww(crdtId(2, 26), true) })
    const bytes = page.serialize()
    const copy = RmDocument.parse(bytes)
    expect(copy.layers()[0]).toMatchObject({ label: 'first', visible: true })
    expect(copy.tree().get(layer)?.label?.value).toBe('first')
    expect(copy.serialize()).toEqual(bytes)
    expect(copy.setLayerVisible(layer, false, { authorUuid })).toBeTrue()
    const reopened = RmDocument.parse(copy.serialize())
    expect(reopened.layers()[0]).toMatchObject({ label: 'first', visible: false })
    expect(reopened.tree().get(layer)?.visible?.value).toBeFalse()
})

test('an explicit zero move origin behaves as absent and survives an untouched save', () => {
    const page = RmDocument.empty(authorUuid)
    const pen = page.appendLine({ ...line, moveId: END_MARKER }, { authorUuid })
    pen.extraValueData = Uint8Array.of(0x01, 2)
    const image = page.appendImage({
        kind: 'image', uuid: lww(END_MARKER, new Uint8Array(16)), timestamp: END_MARKER,
        vertices: [], indices: [], filename: null,
    }, { authorUuid })
    image.extraValueData = Uint8Array.of(0x5f, 0, 0, 0x01, 2)
    const bytes = page.serialize()
    const copy = RmDocument.parse(bytes)
    const opened = copy.blocks.find(b => b.type === 'sceneLineItem')!
    const photo = copy.blocks.find(b => b.type === 'sceneImageItem')!
    expect(opened.line!.moveId).toBeNull()
    expect(imageMoveOrigin(photo.extraValueData)).toBeNull()
    expect(copy.serialize()).toEqual(bytes)
    opened.line!.moveId = crdtId(1, 101)
    photo.extraValueData = withImageMoveOrigin(photo.extraValueData, crdtId(1, 102))
    expect(photo.extraValueData).toEqual(Uint8Array.of(0x5f, 1, 102, 0x01, 2))
    const moved = RmDocument.parse(copy.serialize()).blocks.find(b => b.type === 'sceneLineItem')!
    expect(moved.line!.moveId).toEqual(crdtId(1, 101))
    expect(moved.extraValueData).toEqual(pen.extraValueData)
})

test('clock reservations apply across layers, images, scoped appends, forks and text', () => {
    const page = RmDocument.empty(authorUuid)
    const original = page.serialize()
    page.reserveThrough(700)
    expect(page.serialize()).toEqual(original)
    const layer = page.createLayer('second', { authorUuid })
    expect(layer.part2).toBe(701)
    page.reserveThrough(900)
    const image = page.appendImage({
        kind: 'image', uuid: lww(END_MARKER, new Uint8Array(16)), timestamp: END_MARKER,
        vertices: [], indices: [], filename: null,
    }, { authorUuid })
    expect(image.itemId.part2).toBe(901)
    page.reserveThrough(999)
    const fork = page.forkForInkEdits()
    fork.withLineAppender(authorUuid, append => {
        expect(append(line, layer).itemId.part2).toBe(1000)
        fork.reserveThrough(2000)
        expect(append(line, layer).itemId.part2).toBe(2001)
    })
    createRootText(page)
    page.reserveThrough(3000)
    insertText(page, null, '🌱', { authorUuid })
    expect(page.maxClock()).toBe(3002)
    expect(() => page.reserveThrough(2 ** 48 - 2)).toThrow()
})

test('repeated image moves retain the first placement and opaque fields', () => {
    const extra = Uint8Array.of(0x6c, 2, 0, 0, 0, 11, 12)
    const first = crdtId(65535, 2 ** 40 + 7)
    const linked = withImageMoveOrigin(extra, first)
    expect(imageMoveOrigin(extra)).toBeNull()
    expect(imageMoveOrigin(linked)).toEqual(first)
    expect(withImageMoveOrigin(linked, null)).toEqual(extra)
    expect(withImageMoveOrigin(extra, null)).toEqual(extra)
    expect(withImageMoveOrigin(Uint8Array.of(0x5f, 0, 0, ...extra), null)).toEqual(extra)
    expect(withImageMoveOrigin(linked, first)).toEqual(linked)
    expect(withImageMoveOrigin(linked, crdtId(3, 4))).toEqual(Uint8Array.of(0x5f, 3, 4, ...extra))
    expect(() => imageMoveOrigin(Uint8Array.of(0x5f, 0x80))).toThrow()
    expect(() => imageMoveOrigin(Uint8Array.of(0x5f, 1, 2, ...linked))).toThrow()
    expect(() => withImageMoveOrigin(extra, ANCHOR_TEXT_END)).toThrow()
})

for (const reversed of [false, true]) {
    test(`compact scene erasures cover the interval within one parent and author, reversed=${reversed}`, () => {
        const doc = RmDocument.empty(authorUuid)
        doc.resolveAuthor(second)
        const parent = doc.defaultLayerId()!
        const other = doc.createLayer('other', { authorUuid })
        const item = (clock: number, parentId = parent, author = 1): SceneLineItemBlock => ({
            type: 'sceneLineItem', version: { min: 2, current: 2 }, parentId,
            itemId: crdtId(author, clock), deletedLength: 0, leftId: END_MARKER, rightId: END_MARKER,
            line, extraData: blank, extraValueData: blank,
        })
        const records: RmBlock[] = [
            { ...item(40), line: null, deletedLength: 10 },
            ...[39, 40, 46, 49, 50].map(clock => item(clock)),
            item(46, parent, 2), item(46, other),
        ]
        if (reversed) records.reverse()
        doc.blocks.push(...records)
        const bytes = doc.serialize()
        const copy = RmDocument.parse(bytes)
        const tree = copy.tree()
        expect(tree.get(parent)!.children.entries().map(([id]) => id)).toEqual([
            crdtId(1, 39), crdtId(1, 50), crdtId(2, 46),
        ])
        expect(tree.get(other)!.children.entries().map(([id]) => id)).toEqual([crdtId(1, 46)])
        expect(copy.serialize()).toEqual(bytes)
    })
}

// Synthetic 3.29 reader/saver controls. The winner is selected globally
// before layer visibility and erasures, even for different placement types.
for (const reversed of [false, true]) {
    test(`linked ink and image replacements select one native placement, reversed=${reversed}`, () => {
        const authorUuid = 'ff000000-0000-4000-8000-000000000001'
        const doc = RmDocument.empty(authorUuid)
        doc.resolveAuthor('00000001-0000-4000-8000-000000000001')
        const parentId = doc.defaultLayerId()!
        const other = doc.createLayer('other', { authorUuid })
        const origin = crdtId(1, 40)
        const pen = (clock: number, moveId = origin): SceneLineItemBlock => ({
            type: 'sceneLineItem', version: { min: 2, current: 2 }, parentId, itemId: crdtId(1, clock),
            leftId: END_MARKER, rightId: END_MARKER, deletedLength: 0,
            line: { ...line, moveId }, extraData: blank, extraValueData: blank,
        })
        const image = doc.appendImage({
            kind: 'image', uuid: lww(END_MARKER, new Uint8Array(16)), timestamp: END_MARKER,
            vertices: [], indices: [], filename: null,
        }, { authorUuid })
        doc.blocks.pop()
        const photo = (clock: number) => ({
            ...image, parentId: other, itemId: crdtId(2, clock), extraValueData: withImageMoveOrigin(blank, origin),
        })
        const visible = (...records: RmBlock[]) => {
            const bytes = writeBlocks([...doc.blocks, ...(reversed ? records.reverse() : records)])
            const copy = RmDocument.parse(bytes)
            const tree = copy.tree()
            const ids = [...tree.walk()].filter(([, item]) => item.kind === 'line' || isImage(item))
                .map(([id]) => id).sort((a, b) => a.part2 - b.part2)
            expect(copy.serialize()).toEqual(bytes)
            return ids
        }
        const low = crdtId(1, 50), high = crdtId(2, 51)
        expect(visible(pen(50), pen(51))).toEqual([crdtId(1, 51)])
        expect(visible(photo(50), photo(51))).toEqual([high])
        expect(visible(pen(50), photo(50))).toEqual([low]) // smaller raw UUID
        expect(visible(pen(50), photo(51))).toEqual([high])
        expect(visible(pen(40), pen(50), photo(51))).toEqual([high]) // self-link
        expect(visible(pen(40, END_MARKER), pen(50), photo(51))).toEqual([origin, high])
        expect(visible(pen(50), pen(51, low))).toEqual([low, crdtId(1, 51)]) // no link chasing
        const removed = { ...photo(51), image: null, extraValueData: blank, deletedLength: 1 }
        expect(visible(pen(50), photo(51), removed)).toEqual([])
        expect(visible(pen(50), photo(51), { ...removed, itemId: crdtId(2, 49), deletedLength: 4 })).toEqual([])
        expect(visible(pen(50), { ...photo(51), parentId: crdtId(2, 91) })).toEqual([])
        expect(visible(pen(50), photo(51), { ...pen(52, END_MARKER), leftId: low })).toEqual([high, crdtId(1, 52)])
    })
}

function oldPage(version: number): Uint8Array {
    const bytes = new DataStream()
    bytes.writeBytes(new TextEncoder().encode('reMarkable .lines file, version=' + version + '          '))
    bytes.writeUint32(1)
    bytes.writeUint32(3)
    for (const [tool, count] of [[8, 4], [2, 2], [2, 3]] as const) {
        bytes.writeUint32(tool)
        bytes.writeUint32(0)
        bytes.writeFloat64(1.5)
        if (version === 5) bytes.writeFloat32(0.25)
        bytes.writeUint32(count)
        for (let i = 0; i < count; i++) {
            for (const value of [20 + i, 30 + i, 10, Math.PI, 2.5, 0.5]) bytes.writeFloat32(value)
        }
    }
    return bytes.getBytes()
}

test('opening an old page requires a conversion author and retains the first migration across saves', () => {
    for (const version of [3, 4, 5]) {
        const original = oldPage(version)
        const saved = original.slice()
        expect(() => RmDocument.parse(original)).toThrow()
        expect(() => convertLegacyPage(original.subarray(0, -1), { authorUuid })).toThrow()
        const page = RmDocument.parse(original, { legacy: { authorUuid } })
        const strokes = page.blocks.filter(b => b.type === 'sceneLineItem')
        expect(strokes.length).toBe(version === 3 ? 1 : 2)
        expect(strokes[0]!.line!.points[0]).toEqual({ x: -682, y: 30, speed: 40, width: 10, direction: 128, pressure: 128 })
        expect(strokes[0]!.line!.startingLength).toBe(version === 5 ? 0.25 : 0)
        expect(strokes[0]!.itemId).toEqual(crdtId(0, 13))
        expect(strokes[0]!.line!.timestamp).toEqual(crdtId(0, 13 + strokes.length))
        expect(page.authorTable().get(1)).toBe(authorUuid)
        expect(page.blocks.find(b => b.type === 'migrationInfo')).toMatchObject({
            migrationId: crdtId(1, 1), isDevice: true, unknown: true,
        })
        const serialized = page.serialize()
        const copy = RmDocument.parse(serialized, { legacy: { authorUuid: second } })
        expect(copy.serialize()).toEqual(serialized)
        expect(copy.nextId(authorUuid)).toEqual(crdtId(1, 14 + strokes.length))
        expect(copy.appendLine(line, { authorUuid: second }).itemId).toEqual(crdtId(2, 14 + strokes.length))
        expect(original).toEqual(saved)
    }
    for (const [options, expected] of [
        [{ landscape: true }, { x: 906, y: 20, width: 10 }],
        [{ width: 612, height: 792 }, { y: Math.fround(30 * 612 / 1404), width: 4 }],
    ] as const) {
        const page = RmDocument.parse(convertLegacyPage(oldPage(5), { authorUuid, ...options }))
        const first = page.blocks.find(b => b.type === 'sceneLineItem')!
        expect(first.line!.points[0]).toMatchObject(expected)
    }
})

test('the browser reproduces the 3.29 ARM64 raw-tilt brush controls', () => {
    const input = new DataStream()
    input.writeBytes(new TextEncoder().encode('reMarkable lines with selections and layers'))
    const tools = [0, 1, 2, 3, 4, 5, 6, 7, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 23]
    for (const n of [1, 1, tools.length]) input.writeUint32(n)
    for (const tool of tools) {
        input.writeUint32(tool)
        input.writeUint32(0)
        input.writeFloat64(1.5)
        input.writeUint32(4)
        for (const sample of [
            [20, 30, 0.3, 0.2, 0.8], [23, 34, 0.75, 0.1, 0.2],
            [12, 34, 0.87, 0.7, 0.6], [11, 30, 1, 0.5, 0.5],
        ]) for (const value of sample) input.writeFloat32(value)
    }
    const pages = splitLines(input.getBytes())
    expect(pages).toHaveLength(1)
    expect(createHash('sha256').update(pages[0]!).digest('hex'))
        .toBe('01d36196153ff755807ab0fea0f41a137b3a7bb3402ed398123b19b363e940a7')
})

test('combined v2 pages split in order and never return a partial batch', () => {
    const page = oldPage(4).subarray(HEADER_V6.length)
    const input = Uint8Array.of(...new TextEncoder().encode('reMarkable .lines file, version=2          '),
        2, 0, 0, 0, ...page, 1, 0, 0, 0, 0, 0, 0, 0)
    const parts = splitLines(input)
    expect(parts).toHaveLength(2)
    for (const [i, part] of parts.entries()) {
        expect(new TextDecoder().decode(part.subarray(0, HEADER_V6.length)).trimEnd()).toEndWith('version=5')
        const doc = RmDocument.parse(part, { legacy: { authorUuid } })
        expect(doc.blocks.filter(b => b.type === 'sceneLineItem')).toHaveLength(i ? 0 : 2)
    }
    expect(() => splitLines(input.subarray(0, -1))).toThrow()
})

test('root-level compact erasures also hide an old layer in the default view', () => {
    const doc = RmDocument.empty(authorUuid)
    const next = doc.createLayer('live', { authorUuid })
    const first = doc.blocks.find(b => b.type === 'sceneGroupItem')!
    doc.blocks.push({
        ...first, type: 'sceneTombstoneItem', itemId: crdtId(0, first.itemId.part2 - 1), deletedLength: 3,
    })
    const bytes = doc.serialize()
    const copy = RmDocument.parse(bytes)
    expect(copy.layers().map(row => row.label)).toEqual(['live'])
    expect(copy.defaultLayerId()).toEqual(next)
    expect(copy.serialize()).toEqual(bytes)
})
