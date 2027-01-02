import { expect, test } from 'bun:test'
import {
    END_MARKER, HEADER_V6, Pen, PenColor, RmDocument, tombstoneItem, writeBlocks, lineBottom, sameLineSamples,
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

function deferred(data: Uint8Array) {
    return RmDocument.parse(data, { strictFraming: true, deferPoints: true })
}

test('sizing and comparing a saved page leaves untouched strokes packed, including empty strokes', () => {
    const a = { ...point(1), x: -0, y: -83.25 }
    const b = { ...point(2), y: -34.5 }
    const bytes = page([a, b, point(200)], []).serialize()
    const [x, empty] = rows(deferred(bytes)).map(row => row.line!)
    const [y] = rows(deferred(bytes)).map(row => row.line!)
    const [plain] = rows(RmDocument.parse(bytes)).map(row => row.line!)
    expect(lineBottom(empty!)).toBe(-Infinity)
    expect(lineBottom(x!)).toBe(b.y)
    expect(sameLineSamples(x!, y!)).toBe(true)
    expect(sameLineSamples(x!, plain!)).toBe(true)
    expect(sameLineSamples(plain!, y!)).toBe(true)
    expect(Object.getOwnPropertyDescriptor(x!, 'points')?.get).toBeDefined()
    expect(Object.getOwnPropertyDescriptor(y!, 'points')?.get).toBeDefined()
    x!.points[0]!.x = 0
    expect(sameLineSamples(x!, y!)).toBe(true)
    x!.points[0]!.y = 99.25
    expect(lineBottom(x!)).toBe(99.25)
    expect(sameLineSamples(y!, x!)).toBe(false)
    expect(lineBottom(y!)).toBe(-34.5)
    for (const key of ['x', 'y', 'speed', 'width', 'direction', 'pressure'] as const) {
        const edited = plain!.points[1]!
        edited[key] += .25
        expect(sameLineSamples(plain!, y!)).toBe(false)
        edited[key] -= .25
    }
    // Accessing an old shape may call the same WASM codec again.
    Object.defineProperty(plain!.points[1]!, 'x', { get() {
        deferred(bytes).serialize()
        return b.x
    } })
    expect(sameLineSamples(plain!, y!)).toBe(true)
    expect(Object.getOwnPropertyDescriptor(y!, 'points')?.get).toBeDefined()
})

test('indexed edits, missing points and a getter exposing the other line cannot hide a change', () => {
    const bytes = page([point(1), point(2)]).serialize()
    const read = () => rows(RmDocument.parse(bytes))[0]!.line!
    const packed = rows(deferred(bytes))[0]!.line!
    const altered = read()
    const before = read().points
    Object.defineProperty(altered.points, Symbol.iterator, { value: () => before[Symbol.iterator]() })
    altered.points[0]!.x++
    expect(sameLineSamples(altered, packed)).toBe(false)
    expect(sameLineSamples(packed, altered)).toBe(false)
    const sparse = read()
    Reflect.deleteProperty(sparse.points, 0)
    expect(sameLineSamples(sparse, read())).toBe(false)
    expect(sameLineSamples(read(), sparse)).toBe(false)
    expect(sameLineSamples(sparse, packed)).toBe(false)
    const other = read()
    Object.defineProperty(other.points[1]!, 'pressure', { get() {
        packed.points[0]!.speed = 77
        return point(2).pressure
    } })
    expect(sameLineSamples(other, packed)).toBe(false)
})

test('a restored older pen with fractional channels differs from its new v2 placement', () => {
    const source = page([{ ...point(1), speed: 3.75, width: 2.5, pressure: 127.5 }])
    rows(source)[0]!.version.current = 1
    const older = rows(deferred(source.serialize()))[0]!.line!
    const newer = page(older.points)
    const saved = rows(deferred(newer.serialize()))[0]!.line!
    expect(sameLineSamples(older, saved)).toBe(false)
    expect(sameLineSamples(saved, older)).toBe(false)
    expect(sameLineSamples(saved, rows(RmDocument.parse(newer.serialize()))[0]!.line!)).toBe(true)
    expect(saved.points[0]).toMatchObject({ speed: 3, width: 2, pressure: 127 })
})

test('unchanged sample payloads survive different writer fields, source reuse and another codec call', () => {
    const a = Array.from({ length: 1025 }, (_, i) => point(i))
    a[1]!.x = -0
    const b = [point(41)]
    const initial = rows(page(a, b, []))
    initial[0]!.extraValueData = Uint8Array.of(0x93, 0x10)
    initial[0]!.emptyMoveId = true
    initial[1]!.extraData = Uint8Array.of(0x19, 0x44)
    const original = writeBlocks(initial)
    const input = original.slice()
    const doc = deferred(input)
    input.fill(0)
    const expected = RmDocument.parse(original)
    const [first, next] = rows(doc)
    for (const d of [doc, expected]) {
        const [old, newer] = rows(d)
        old!.line!.thicknessScale = 1.25
        old!.line!.color = PenColor.BLUE
        newer!.line!.moveId = old!.itemId
    }
    // Changes to the body and opaque tails survive without making a
    // snapshot of the mutable point array or of its enclosing frame.
    expect(doc.serialize()).toEqual(expected.serialize())
    const nested = page(Array.from({ length: 8193 }, (_, i) => point(i)))
    expect(deferred(nested.serialize()).serialize()).toEqual(nested.serialize())
    const copy = { ...first!.line! }
    const points = copy.points
    expect(Array.isArray(points)).toBe(true)
    expect(Object.is(points[1]!.x, -0)).toBe(true)
    expect(points).toBe(first!.line!.points)
    expect(points).toEqual(a)
    next!.line!.points = points
    points[1]!.x = 18.75
    const round = rows(RmDocument.parse(doc.serialize()))
    expect(round[0]!.line!.points).toEqual(points)
    expect(round[1]!.line!.points).toEqual(points)
    expect(round[2]!.line!.points).toEqual([])
    points[1]!.y = Infinity
    expect(() => doc.serialize()).toThrow()
})

test('an unread array can be replaced, deleted, frozen or observed through another object', () => {
    const bytes = page([point(1)], [point(2)], [point(3)], [point(4)], [point(5)]).serialize()
    const doc = deferred(bytes)
    const [a, b, c, d, e] = rows(doc)
    Object.defineProperty(a!.line!, 'points', { value: [point(7)], enumerable: true })
    b!.line = new Proxy(b!.line!, { get(line, key) {
        return key === 'points' ? [point(8)] : Reflect.get(line, key)
    } })
    Object.freeze(c!.line!)
    expect(() => { c!.line!.points = [point(100)] }).toThrow()
    c!.line!.points[0]!.width = 2
    const saved = d!.line!.points
    Object.defineProperty(d!.line!, 'points', { get() {
        expect(rows(deferred(bytes))[0]!.line!.points[0]).toEqual(point(1))
        return saved
    } })
    saved[0]!.pressure = 1
    tombstoneItem(e!)
    expect(rows(RmDocument.parse(doc.serialize())).map(row => row.line?.points)).toEqual([
        [point(7)], [point(8)], [{ ...point(3), width: 2 }], [{ ...point(4), pressure: 1 }], undefined,
    ])
    const unread = deferred(bytes)
    expect(Reflect.deleteProperty(rows(unread)[0]!.line!, 'points')).toBeTrue()
    expect(() => unread.serialize()).toThrow()
})

test('a draft stops deferring points after first access without clobbering property changes', () => {
    const doc = deferred(page([point(4)], [point(8)], [point(7)]).serialize())
    const [a, b, c] = rows(doc).map(r => r.line!)
    Object.defineProperty(a!, 'points', { enumerable: false })
    const alias = a!.points
    expect(Object.keys(a!)).not.toContain('points')
    Object.defineProperty(a!, 'points', { writable: false })
    expect(a!.points).toBe(alias)
    let writes = 0
    Object.defineProperty(b!, 'points', { set() { writes++ } })
    expect(b!.points).toEqual([point(8)])
    b!.points = [point(123)]
    expect(writes).toBe(1)
    c!.points = alias
    alias[0]!.x = -43
    expect(Object.getOwnPropertyDescriptor(c!, 'points')?.writable).toBe(true)
    expect(rows(RmDocument.parse(doc.serialize())).map(r => r.line!.points)).toEqual([alias, [point(8)], alias])
})

test('point packing cannot outlive a change of the line version in either direction', () => {
    const v1 = { ...point(7), speed: 3.75, width: 2.5, direction: 63.75, pressure: 127.5 }
    const doc = page([v1], [point(4)])
    rows(doc)[0]!.version.current = 1
    const data = doc.serialize()
    const change = (page: RmDocument) => {
        const [a, b] = rows(page)
        a!.version.current = 2
        b!.version.current = 1
        return page.serialize()
    }
    expect(deferred(data).serialize()).toEqual(RmDocument.parse(data).serialize())
    expect(change(deferred(data))).toEqual(change(RmDocument.parse(data)))
})

test('a malformed sample stays opaque without shifting or hiding later pens', () => {
    const original = page([point(111)], [point(2)]).serialize()
    const find = Buffer.alloc(9)
    find.set([0x5c, 14, 0, 0, 0])
    find.writeFloatLE(point(111).x, 5)
    const first = Buffer.from(original).indexOf(find)
    expect(first).toBeGreaterThan(0)
    for (const value of ['partial', 'x', 'y']) {
        const bytes = Buffer.from(original)
        if (value === 'partial') bytes[first + 1] = 13
        else bytes.writeFloatLE(value === 'x' ? NaN : -Infinity, first + (value === 'x' ? 5 : 9))
        const expected = RmDocument.parse(bytes)
        const doc = deferred(bytes)
        expect(doc.blocks.filter(b => b.type === 'raw')).toHaveLength(1)
        expect(doc.blocks.filter(b => b.type === 'raw')).toEqual(expected.blocks.filter(b => b.type === 'raw'))
        expect(doc.serialize()).toEqual(new Uint8Array(bytes))
        expect(rows(doc)[0]!.line!.points).toEqual([point(2)])
    }
})
