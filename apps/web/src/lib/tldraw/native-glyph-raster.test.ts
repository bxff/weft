import { expect, test } from 'bun:test'
import { createGlyphRaster } from './native-glyph-raster.mjs'

// (module (func (export "_initialize"))) suffices to exercise the real loader.
const runtime = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0,
    1, 4, 1, 96, 0, 0, 3, 2, 1, 0,
    7, 15, 1, 11, ...new TextEncoder().encode('_initialize'), 0, 0, 10, 4, 1, 2, 0, 11)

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
