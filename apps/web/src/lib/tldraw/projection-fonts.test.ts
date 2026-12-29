import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { editorAssets } from './editor-assets'
import { ProjectionFontLoader, type ProjectionFamily } from './projection-fonts'
import { projectionFontKey } from './richtext-projection'

// Depending on the Bun version, ?inline yields a file path or the same data URL as Vite.
const fonts = { ...editorAssets.fonts }
for (const key of Object.keys(fonts) as (keyof typeof fonts)[]) {
    const source = fonts[key]
    if (!source.startsWith('data:')) fonts[key] = 'data:font/woff;base64,' + readFileSync(source).toString('base64')
}

const originalFontFace = globalThis.FontFace

afterEach(() => {
    globalThis.FontFace = originalFontFace
})

function browserFaceHarness() {
    const faces = new Set<{
        family: string; weight: string; style: string; status: 'loading' | 'loaded' | 'error'
    }>()
    let rejectFace = false
    let loads = 0
    class BrowserFace {
        status: 'loading' | 'loaded' | 'error' = 'loading'
        constructor(
            readonly family: string,
            readonly bytes: ArrayBuffer,
            readonly descriptors: FontFaceDescriptors,
        ) {}
        get weight() { return this.descriptors.weight ?? 'normal' }
        get style() { return this.descriptors.style ?? 'normal' }
        async load() {
            loads++
            if (rejectFace) {
                this.status = 'error'
                throw new Error('Transient browser decoder failure')
            }
            this.status = 'loaded'
            return this
        }
    }
    globalThis.FontFace = BrowserFace as unknown as typeof FontFace
    return {
        doc: { fonts: faces } as unknown as Document,
        faces,
        loads: () => loads,
        setReject: (value: boolean) => { rejectFace = value },
    }
}

test('every built-in family variant loads actual outline bytes and the expected CSS style', async () => {
    const { doc, faces, loads } = browserFaceHarness()
    const loader = new ProjectionFontLoader(fonts)
    for (const family of ['draw', 'sans', 'serif', 'mono'] as const satisfies readonly ProjectionFamily[]) {
        const outlines = new Set<string>()
        for (const bold of [false, true]) {
            for (const italic of [false, true]) {
                const key = projectionFontKey(family, bold, italic)
                const face = await loader.ensure(key, doc)
                expect(face).not.toBeNull()
                expect(loader.get(key)).toBe(face!)
                const glyph = face!.charToGlyph('A').getPath()
                outlines.add(JSON.stringify(glyph.commands))
                expect([...faces].at(-1)).toMatchObject({
                    family: `tldraw_${family}`,
                    weight: bold ? 'bold' : 'normal',
                    style: italic ? 'italic' : 'normal',
                    status: 'loaded',
                })
            }
        }
        expect(outlines.size).toBe(4)
    }
    expect(loads()).toBe(16)
})

test('a failed browser face can be decoded again from the same outlines', async () => {
    const { doc, faces, setReject, loads } = browserFaceHarness()
    faces.add({ family: 'tldraw_serif', weight: 'bold', style: 'italic', status: 'error' })
    // Same family with a different style must not admit a layout.
    faces.add({ family: 'tldraw_serif', weight: 'bold', style: 'normal', status: 'loaded' })
    const key = 'serif:bold-italic'
    const loader = new ProjectionFontLoader(fonts)
    setReject(true)
    const pending = loader.ensure(key, doc)
    expect(loader.ensure(key, doc)).toBe(pending)
    expect(await pending).toBeNull()
    expect(loader.get(key)).toBeUndefined()
    expect(loads()).toBe(1)

    setReject(false)
    expect(await loader.ensure(key, doc)).not.toBeNull()
    expect(await loader.ensure(key, doc)).toBe(loader.get(key)!)
    expect(loads()).toBe(2)
    expect([...faces].at(-1)).toMatchObject({
        family: 'tldraw_serif', weight: 'bold', style: 'italic', status: 'loaded',
    })
})

test('reuses a loaded browser face without registering another', async () => {
    const { doc, faces, loads } = browserFaceHarness()
    faces.add({ family: 'tldraw_mono', weight: '700', style: 'normal', status: 'loaded' })
    expect(await new ProjectionFontLoader(fonts).ensure('mono:bold', doc)).not.toBeNull()
    expect(loads()).toBe(0)
    expect(faces.size).toBe(1)
})

// Recorded Range measurements for the same text in a 106 px wide SDK box.
// Both engines split it into the same glyphs but disagree about their origins.
test('the same edit in WebKit and Chromium keeps native glyph positions and unchanged ink', async () => {
    const { doc } = browserFaceHarness()
    const loader = new ProjectionFontLoader(fonts)
    const face = (await loader.ensure('draw', doc))!
    const starts = [0, 14.625, 29.4375, 45.140625, 56.875, 71.125, 86.609375]
    function measure(engine: 'webkit' | 'chromium', align: string, word = 'BeaconQ') {
        const webkit = engine === 'webkit'
        const y = webkit ? -0.078125 : 0
        const offset = align === 'center' ? 0.572 : align === 'end' ? 1.144 : 0
        const spans = [...word].map((text, i) => ({
            text, sourceIndex: i, font: face, fontSize: 24, baseline: y + 24, y,
            x: webkit ? Math.floor(offset + starts[i]!) : Math.floor(offset * 64) / 64 + starts[i]!,
            w: webkit ? 15 : 14.6, h: webkit ? 32.15625 : 32,
        }))
        loader.place(spans, { align, left: 0, top: 0, width: 106, lineHeight: 32, scale: 1 })
        return spans.map(({ x, w, baseline }) => [x, w, baseline])
    }
    for (const align of ['start', 'center', 'end']) {
        expect(measure('webkit', align)).toEqual(measure('chromium', align))
    }
    const kept = measure('webkit', 'start')
    expect(kept.map(cell => cell[0])).toEqual(starts)
    expect(kept.slice(0, 6).map(([x, , y]) => [x, y]))
        .toEqual(measure('chromium', 'start', 'Beacon').map(([x, , y]) => [x, y]))
})
