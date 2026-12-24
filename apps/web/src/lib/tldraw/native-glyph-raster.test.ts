import { expect, test } from 'bun:test'
import { createGlyphRaster } from './native-glyph-raster.mjs'

test('a failed speculative prime does not poison later requests for the native glyph runtime', async () => {
    // (module (func (export "_initialize"))) suffices to exercise the real loader.
    const module = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0,
        1, 4, 1, 96, 0, 0, 3, 2, 1, 0,
        7, 15, 1, 11, ...new TextEncoder().encode('_initialize'), 0, 0, 10, 4, 1, 2, 0, 11)
    let fetches = 0
    const server = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        fetch() {
            if (++fetches === 1) return new Response(null, { status: 503 })
            return new Response(module, { headers: { 'Content-Type': 'application/wasm' } })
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
