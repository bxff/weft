import { expect, test } from 'bun:test'
import { createGlyphRaster } from './native-glyph-raster.mjs'

// (module (func (export "_initialize"))) suffices to exercise the real loader.
const runtime = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0,
    1, 4, 1, 96, 0, 0, 3, 2, 1, 0,
    7, 15, 1, 11, ...new TextEncoder().encode('_initialize'), 0, 0, 10, 4, 1, 2, 0, 11)

test('fractional origins preserve the glyph phase and snap each edge of a strike', async () => {
    const point = { x: 0, y: 0 }
    const original = Object.getOwnPropertyDescriptor(globalThis, 'ImageData')
    const url = 'data:application/wasm;base64,' + Buffer.from(runtime).toString('base64')
    const paint = createGlyphRaster({ wasmUrl: url, fontUrl: () => '' })
    const draw = (id: number, y: number) => paint({
        rows: [], fitRows: [], boxes: [{ x: -1, y, size: 3, height: 1.59375 }],
        textOrigin: point, camera: point, scale: 1, w: 3, h: 3, measuredGlyphPhases: {},
        retain: { id, baseId: id - 1 },
    })
    try {
        if (!original) Object.defineProperty(globalThis, 'ImageData', {
            configurable: true, value: class {
                data: Uint8ClampedArray
                constructor(readonly width: number, readonly height: number) { this.data = new Uint8ClampedArray(width * height * 4) }
            },
        })
        const red = (frame: ImageData | null) => [...frame!.data.filter((_, i) => i % 4 === 0)]
        expect(red((await draw(1, .58)).frame)).toEqual([255,255,255, 0,0,255, 255,255,255])
        expect((await draw(2, .58)).region).toBeNull()
        expect(red((await draw(3, .48)).frame)).toEqual([0,0,255, 0,0,255, 255,255,255])
        const backing = new ImageData(3, 3)
        const paper = [25, 127, 237, 255]
        for (let i = 0; i < 9; i++) backing.data.set(paper, i * 4)
        const { frame } = await paint({
            rows: [], fitRows: [], boxes: [{ x: -1, y: .58, size: 3, height: 1.59375 }],
            textOrigin: point, camera: point, scale: 1, w: 3, h: 3, measuredGlyphPhases: {}, backing,
        })
        expect(frame).toBe(backing)
        expect(Array.from(frame!.data.slice(12, 24))).toEqual([0, 0, 0, 255, 0, 0, 0, 255, ...paper])
        const letter = { font: 'test', em: 32, ch: 'i', y: 1 }
        const phase = async (x: number) => (await paint({
            rows: [], fitRows: [{ ...letter, x }], boxes: [],
            textOrigin: point, camera: point, scale: 1, w: 6, h: 3, measuredGlyphPhases: {},
        })).faceDelta.test
        // A fractional column can put the pen less than 1/128 below a
        // phase boundary. Only the value on the boundary rolls over.
        expect(await phase(4 + 63 / 64 - 1 / 192)).toBe(48)
        expect(await phase(4 + 63 / 64)).toBe(0)
    } finally {
        if (!original) Reflect.deleteProperty(globalThis, 'ImageData')
    }
})

test('a failed speculative prime does not poison later requests for the native glyph runtime', async () => {
    let fetches = 0
    const server = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        fetch() {
            if (++fetches === 1) return new Response(null, { status: 503 })
            return new Response(runtime, { headers: { 'Content-Type': 'application/wasm' } })
        },
    })
    try {
        const raster = createGlyphRaster({ wasmUrl: server.url.href, fontUrl: () => '' })
        const first = raster.prime()
        expect(raster.prime()).toBe(first)
        await expect(first).rejects.toThrow()
        const retry = raster.prime()
        expect(retry).not.toBe(first)
        expect(raster.prime()).toBe(retry)
        expect(await retry).toHaveProperty('_initialize')
        expect(raster.prime()).toBe(retry)
        expect(fetches).toBe(2)
    } finally { server.stop(true) }
})

test('an initialization failure retries the runtime, a missing font retries only that face', async () => {
    let primes = 0, faces = 0
    const server = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        fetch(request) {
            if (new URL(request.url).pathname === '/face') {
                faces++
                return new Response(null, { status: 503 })
            }
            // A valid empty WASM module instantiates, but has no _initialize.
            return new Response(++primes === 1 ? runtime.slice(0, 8) : runtime,
                { headers: { 'Content-Type': 'application/wasm' } })
        },
    })
    try {
        const raster = createGlyphRaster({ wasmUrl: server.url.href, fontUrl: () => server.url.href + 'face' })
        await expect(raster.prime()).rejects.toThrow()
        const point = { x: 0, y: 0 }
        const draw = () => raster({
            rows: [{ ...point, font: 'Sans', ch: 'A', em: 15, glyphX: 0, glyphY: 0 }],
            fitRows: [], boxes: [], textOrigin: point, camera: point, w: 40, h: 40, scale: 1, measuredGlyphPhases: {},
        })
        await expect(draw()).rejects.toThrow('Missing face Sans')
        await expect(raster.prime()).resolves.toHaveProperty('_initialize')
        await expect(draw()).rejects.toThrow('Missing face Sans')
        expect({ primes, faces }).toEqual({ primes: 2, faces: 2 })
    } finally { server.stop(true) }
})
