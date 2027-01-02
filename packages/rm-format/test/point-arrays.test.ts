import { expect, test } from 'bun:test'
import {
    END_MARKER, HEADER_V6, Pen, PenColor, RmDocument, tombstoneItem, writeBlocks,
    type Point, type SceneLineItemBlock,
} from '../src/index'

const authorUuid = '03020100-0504-0706-0809-0a0b0c0d0e0f'

function point(i: number): Point {
    return {
        x: i + 0.25, y: -i - 0.5, speed: (7 * i) % 65536, width: (13 * i + 9) % 65536,
        direction: (17 * i) % 256, pressure: (29 * i) % 256,
    }
}

function page(...strokes: Point[][]) {
    const doc = RmDocument.empty(authorUuid)
    for (const points of strokes) {
        doc.appendLine({
            kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK,
            thicknessScale: 1, startingLength: 0, moveId: null, timestamp: END_MARKER, points,
        }, { authorUuid })
    }
    return doc
}

function rows(doc: RmDocument) {
    return doc.blocks.filter((b): b is SceneLineItemBlock => b.type === 'sceneLineItem')
}

test('a mixed page encodes each complete frame once across numeric buffer boundaries', () => {
    const counts = [2, 41, 42, 43, 2, 175, 1, 342, 1, 1365, 7, 4097, 3]
    const blocks = rows(page(...counts.map((n, j) => Array.from({ length: n }, (_, i) => point(j * 1000 + i)))))
    for (const [i, b] of blocks.entries()) b.version.current = i % 2 ? 1 : 2
    const ref = () => Buffer.concat([
        writeBlocks([]),
        ...blocks.map(b => writeBlocks([b]).subarray(HEADER_V6.length)),
    ])
    const first = ref()
    const sample = blocks[8]!.line!.points[0]!
    let x = sample.x
    let calls = 0
    Object.defineProperty(sample, 'x', { get() {
        calls++
        // The nested operation grows and overwrites the shared codec memory.
        const encoded = writeBlocks([blocks[11]!])
        expect(rows(RmDocument.parse(encoded))[0]!.line!.points.length).toBe(counts[11]!)
        return x
    } })
    expect(first.equals(writeBlocks(blocks))).toBeTrue()
    expect(calls).toBe(1)
    x += 0.5
    blocks[4]!.line!.points.splice(0, 1, point(372), point(999))
    const second = ref()
    expect(first.equals(second)).toBeFalse()
    expect(second.equals(writeBlocks(blocks))).toBeTrue()
    expect(calls).toBe(3)
})

test('a stroke growing or shrinking during encoding cannot truncate the frame', () => {
    for (const change of ['grow', 'shrink'] as const) {
        const [row] = rows(page(Array.from({ length: 86 }, (_, i) => point(i))))
        const samples = row!.line!.points
        let changed = false
        const x = samples[0]!.x
        Object.defineProperty(samples[0]!, 'x', { get() {
            if (!changed) {
                changed = true
                if (change === 'grow') samples.push(point(86))
                else samples.pop()
            }
            return x
        } })
        expect(() => writeBlocks([row!])).toThrow()
        const retried = RmDocument.parse(writeBlocks([row!]))
        expect(rows(retried)[0]!.line!.points).toEqual(samples)
    }
})

test('unread strokes own their samples across input reuse and intervening native codec calls', () => {
    const a = Array.from({ length: 513 }, (_, i) => point(i))
    const b = [point(931), point(932)]
    const original = page(a, b).serialize()
    const input = original.slice()
    const doc = RmDocument.parse(input)
    input.fill(0)
    const other = page(Array.from({ length: 4096 }, (_, i) => point(i + 900)))
    RmDocument.parse(other.serialize())
    expect(doc.serialize()).toEqual(original)
    const [first, next] = rows(doc)
    expect(first!.line!.points).toEqual(a)
    expect(next!.line!.points).toEqual(b)
})

test('ordinary point arrays and their aliases remain live across repeated saves', () => {
    const doc = RmDocument.parse(page([point(1), point(2), point(3)], [point(4)]).serialize())
    const [first, next] = rows(doc)
    const line = first!.line!
    const copy = { ...line }
    const points = copy.points
    expect(Array.isArray(points)).toBeTrue()
    expect(Object.getPrototypeOf(points)).toBe(Array.prototype)
    expect(points).toBe(line.points)
    next!.line!.points = points
    const sample = points[2]!
    points.splice(1, 1, point(7), point(9))
    points.reverse()
    const edited = [point(3), point(9), point(7), point(1)]
    expect(doc.serialize()).toEqual(page(edited, edited).serialize())
    sample.width = 65535
    next!.line!.points.pop()
    const saved = [{ ...point(3), width: 65535 }, point(9), point(7)]
    expect(doc.serialize()).toEqual(page(saved, saved).serialize())
    const [a, b] = rows(RmDocument.parse(doc.serialize()))
    a!.line!.points[0]!.x++
    expect(b!.line!.points).toEqual(saved)
})

test('cloning and shallow freezing an unread line preserve access and nested edits', () => {
    const doc = RmDocument.parse(page([point(8)], [point(9)]).serialize())
    const [a, b] = rows(doc)
    const clone = structuredClone(a!)
    clone.line!.points[0]!.y = 33
    expect(a!.line!.points).toEqual([point(8)])
    const line = b!.line!
    Object.freeze(line)
    Object.freeze(b!)
    const samples = line.points
    expect(samples).toEqual([point(9)])
    try {
        Reflect.set(line, 'points', [])
    } catch (error) {
        expect(error).toBeInstanceOf(TypeError)
    }
    expect(line.points).toBe(samples)
    samples[0]!.pressure = 255
    Object.freeze(samples[0]!)
    Object.freeze(samples)
    expect(writeBlocks([clone, b!])).toEqual(writeBlocks(rows(page(
        [{ ...point(8), y: 33 }], [{ ...point(9), pressure: 255 }],
    ))))
})

test('unread values follow reordered lines, replacement properties and tombstones', () => {
    const doc = RmDocument.parse(page([point(1)], [point(2)], [point(3)], [point(4)]).serialize())
    const [a, b, c, d] = rows(doc)
    const replacement = [point(5), point(6)]
    Object.defineProperty(a!.line!, 'points', { value: replacement, enumerable: true })
    tombstoneItem(c!)
    const blocks = [d!, c!, b!, a!]
    const saved = RmDocument.parse(writeBlocks(blocks))
    expect(rows(saved).map(row => row.line?.points)).toEqual([
        [point(4)], undefined, [point(2)], replacement,
    ])
    expect(rows(saved)[1]!.deletedLength).toBe(1)
})

test('v1 fractional samples retain their field order and obey a later change of wire version', () => {
    const legacy = { ...point(8), speed: 3.75, width: 2.5, direction: 63.75, pressure: 127.5 }
    const source = page([legacy, { ...legacy, x: -1.25 }])
    rows(source)[0]!.version.current = 1
    const bytes = source.serialize()
    const doc = RmDocument.parse(bytes)
    expect(doc.serialize()).toEqual(bytes)
    const old = rows(doc)[0]!.line!.points[0]!
    expect(old.direction).toBeCloseTo(legacy.direction, 4)
    expect(old).toEqual({ ...legacy, direction: old.direction })
    const changed = RmDocument.parse(bytes)
    rows(changed)[0]!.version.current = 2
    const converted = { ...legacy, speed: 3, width: 2, direction: 63, pressure: 127 }
    expect(changed.serialize()).toEqual(page([converted, { ...converted, x: -1.25 }]).serialize())
})

test('invalid edited samples, missing array entries and deleted points cannot reuse a prior save', () => {
    const bytes = page([point(1), point(2)]).serialize()
    const doc = RmDocument.parse(bytes)
    const samples = rows(doc)[0]!.line!.points
    expect(doc.serialize()).toEqual(bytes)
    for (const bad of [{ width: -1 }, { pressure: 256 }, { speed: 65536 }, { x: NaN }]) {
        Object.assign(samples[1]!, bad)
        expect(() => doc.serialize()).toThrow()
        Object.assign(samples[1]!, point(2))
        expect(doc.serialize()).toEqual(bytes)
    }
    Reflect.deleteProperty(samples, 0)
    expect(() => doc.serialize()).toThrow()
    const unread = RmDocument.parse(bytes)
    expect(Reflect.deleteProperty(rows(unread)[0]!.line!, 'points')).toBeTrue()
    expect(() => unread.serialize()).toThrow()
})

test('a nonfinite sample makes the whole stroke opaque without affecting the next stroke', () => {
    const x = 12345.25
    const bytes = Buffer.from(writeBlocks(rows(page([point(1), { ...point(2), x }], [point(3)]))))
    const marker = Buffer.alloc(4)
    marker.writeFloatLE(x)
    const offset = bytes.indexOf(marker)
    expect(offset).toBeGreaterThan(0)
    expect(bytes.lastIndexOf(marker)).toBe(offset)
    bytes.writeFloatLE(Infinity, offset)
    for (const reader of ['3.26', '3.29'] as const) {
        const doc = RmDocument.parse(bytes, { reader, strictFraming: true })
        expect(doc.blocks.map(row => row.type)).toEqual(['raw', 'sceneLineItem'])
        expect(rows(doc)[0]!.line!.points).toEqual([point(3)])
        expect(bytes.equals(doc.serialize())).toBeTrue()
    }
})
