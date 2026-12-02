import type { HarfBuzz, Face, Font } from 'harfbuzzjs/hbjs.js'

const FAMILIES = ['Fallback', 'Devanagari', 'Arabic', 'Hebrew', 'Japanese', 'Korean', 'Chinese', 'ThaiLooped', 'LaoLooped', 'Mono', 'Emoji'] as const
export type WrapFamily = typeof FAMILIES[number] | 'Inherited'

type Shaper = {
    hb: HarfBuzz
    faces: Map<string, Face>
    fonts: Map<string, Font>
    coverage: Map<string, Set<number>>
}

let shaper: Shaper | undefined
let loading: Promise<void> | undefined

export function wrapShapingReady(): boolean {
    return shaper !== undefined
}

/** Load immutable editor assets once. Tests may supply the same local TTC bytes. */
export function loadWrapShaping(bytes?: ArrayBuffer): Promise<void> {
    if (shaper) return Promise.resolve()
    return loading ??= (async () => {
        const wasmUrl = typeof window === 'undefined' ? undefined : import('harfbuzzjs/hb.wasm?url').then(module => module.default)
        const [initialize, wrap, data, url] = await Promise.all([
            import('harfbuzzjs/hb.js').then(module => module.default),
            import('harfbuzzjs/hbjs.js').then(module => module.default),
            bytes ?? fetch('/fonts/weft-shaping/WeftShaping.ttc').then(response => {
                if (!response.ok) throw new Error('Could not load native wrap shaping')
                return response.arrayBuffer()
            }),
            wasmUrl,
        ])
        // A static host may serve its HTML shell with a 200 for a missing
        // asset. HarfBuzz would accept that as an empty face and silently
        // return gid 0 for every script. Verify the table directories first.
        const header = new DataView(data)
        if (data.byteLength < 12 + 4 * FAMILIES.length || header.getUint32(0) !== 0x74746366 ||
            header.getUint32(8) !== FAMILIES.length) throw new Error('Invalid native wrap shaping collection')
        for (let i = 0; i < FAMILIES.length; i++) {
            const face = header.getUint32(12 + i * 4)
            if (face > data.byteLength - 12) throw new Error('Incomplete native wrap shaping collection')
            const tables = header.getUint16(face + 4)
            if (!tables || face + 12 + tables * 16 > data.byteLength) throw new Error('Invalid native wrap shaping directory')
            for (let t = 0; t < tables; t++) {
                const record = face + 12 + t * 16
                if (header.getUint32(record + 8) + header.getUint32(record + 12) > data.byteLength) {
                    throw new Error('Incomplete native wrap shaping table')
                }
            }
        }
        const hb = wrap(await initialize(url ? { locateFile: () => url } : undefined))
        const blob = hb.createBlob(data)
        const faces = new Map(FAMILIES.map((family, index) => [family, hb.createFace(blob, index)]))
        blob.destroy()
        shaper = { hb, faces, fonts: new Map(), coverage: new Map() }
    })().catch(error => {
        loading = undefined
        throw error
    })
}

function fontFor(family: WrapFamily, weight: number) {
    if (!shaper) return
    const name = family === 'Inherited' ? 'Devanagari' : family
    const key = name + weight
    let font = shaper.fonts.get(key)
    if (!font) {
        font = shaper.hb.createFont(shaper.faces.get(name)!)
        font.setVariations({ wght: weight })
        shaper.fonts.set(key, font)
    }
    return font
}

export function wrapFaceHasGlyph(family: WrapFamily, scalar: number): boolean {
    if (!shaper) return false
    const name = family === 'Inherited' ? 'Devanagari' : family
    let coverage = shaper.coverage.get(name)
    if (!coverage) {
        coverage = new Set(shaper.faces.get(name)!.collectUnicodes())
        shaper.coverage.set(name, coverage)
    }
    return coverage.has(scalar)
}

/** Shape the complete font/script item once, retaining context on both
 * sides. Qt reverses RTL output, then maps every UTF-16 offset in a cluster
 * to its first glyph in logical order, including offsets inside ligatures. */
export function wrapItemGlyphs(text: string, start: number, end: number, family: WrapFamily, weight: number, script: string, rtl: boolean): Uint16Array | undefined {
    const font = fontFor(family, weight)
    if (!shaper || !font) return
    const { hb } = shaper
    const buffer = hb.createBuffer()
    let infos
    try {
        buffer.addText(text, start, end - start)
        buffer.setDirection(rtl ? 'rtl' : 'ltr')
        buffer.setScript(script)
        buffer.setLanguage('en')
        hb.shape(font, buffer)
        infos = buffer.getGlyphInfos()
    } finally {
        buffer.destroy()
    }
    if (rtl) infos.reverse()
    const byOffset = new Uint16Array(end - start)
    let source = start
    let glyph = 0
    for (const info of infos) {
        if (info.cluster < source) continue
        byOffset.fill(glyph, source - start, info.cluster - start)
        glyph = info.codepoint
        source = info.cluster + 1
        byOffset[info.cluster - start] = glyph
    }
    byOffset.fill(glyph, source - start)
    return byOffset
}

/** Original emoji glyphs and advances after GSUB. Character-level clusters
 * retain the source boundary between two separately painted emoji. */
export function shapeEmojiPaint(text: string): { text: string; advanceEm: number }[] | undefined {
    const font = fontFor('Emoji', 400)
    if (!shaper || !font) return
    const buffer = shaper.hb.createBuffer()
    try {
        buffer.addText(text, 0, text.length)
        buffer.setDirection('ltr')
        buffer.setScript('Zyyy')
        buffer.setLanguage('en')
        buffer.setClusterLevel(1)
        shaper.hb.shape(font, buffer)
        const infos = buffer.getGlyphInfos()
        const positions = buffer.getGlyphPositions()
        const visible = infos.flatMap((info, i) => positions[i]!.x_advance
            ? [{ start: info.cluster, advanceEm: positions[i]!.x_advance / 2048 }] : [])
        return visible.map((glyph, i) => ({
            text: text.slice(i ? glyph.start : 0, visible[i + 1]?.start ?? text.length),
            advanceEm: glyph.advanceEm,
        }))
    } finally {
        buffer.destroy()
    }
}
