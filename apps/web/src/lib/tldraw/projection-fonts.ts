import { parse, type Font } from 'opentype.js'
import { create, type Font as Metrics } from 'fontkit'
import type { MeasuredSpan } from '@weft/rm-ink'

const families = ['draw', 'sans', 'serif', 'mono'] as const
const styles = ['bold', 'italic', 'bold-italic'] as const
export type ProjectionFamily = (typeof families)[number]
export type ProjectionFontKey = ProjectionFamily | `${ProjectionFamily}:${(typeof styles)[number]}`

export function projectionFontKey(family: ProjectionFamily, bold = false, italic = false): ProjectionFontKey {
    return bold ? `${family}:${italic ? 'bold-italic' : 'bold'}` : italic ? `${family}:italic` : family
}

function faceOf(key: ProjectionFontKey) {
    const [family, variant] = key.split(':') as [ProjectionFamily, (typeof styles)[number]?]
    const suffix = variant === 'bold-italic' ? '_italic_bold' : variant === 'bold' ? '_bold' : variant === 'italic' ? '_italic' : ''
    return {
        asset: `tldraw_${family}${suffix}` as const,
        family: `tldraw_${family}`,
        style: variant?.includes('italic') ? 'italic' : 'normal',
        weight: variant?.includes('bold') ? 'bold' : 'normal',
    }
}

type Face = ReturnType<typeof faceOf>

function matchingLoadedFace(doc: Document, face: Face): boolean {
    // FontFaceSet.check() alone reports true even if a font never registered.
    // Require a successfully loaded face of the right weight and style, not
    // merely a layout that the browser can paint using a fallback.
    return Array.from(doc.fonts).some((font) =>
        font.family === face.family && font.style === face.style &&
        (font.weight === face.weight || font.weight === (face.weight === 'bold' ? '700' : '400')) &&
        font.status === 'loaded',
    )
}

async function ensureBrowserFace(doc: Document, face: Face, bytes: ArrayBuffer): Promise<void> {
    if (matchingLoadedFace(doc, face)) return
    // The SDK can report a failed FontFace as ready.
    const instance = new FontFace(face.family, bytes, { style: face.style, weight: face.weight })
    await instance.load()
    if (instance.status !== 'loaded') throw new Error('Projection browser face is not loaded')
    if (!matchingLoadedFace(doc, face)) doc.fonts.add(instance)
}

// Decode outlines on first use. Do not measure browser text in a fallback face.
export class ProjectionFontLoader {
    private readonly metrics = new WeakMap<Font, Metrics>()
    private readonly loaded = new Map<ProjectionFontKey, Font>()
    private readonly pending = new Map<ProjectionFontKey, Promise<Font | null>>()

    constructor(private readonly sources: Record<Face['asset'], string>) {}

    get(key: ProjectionFontKey): Font | undefined {
        return this.loaded.get(key)
    }

    ensure(key: ProjectionFontKey, doc: Document): Promise<Font | null> {
        const loaded = this.loaded.get(key)
        if (loaded) return Promise.resolve(loaded)
        const pending = this.pending.get(key)
        if (pending) return pending

        const face = faceOf(key)
        const work = this.load(key, face, doc).finally(() => this.pending.delete(key))
        this.pending.set(key, work)
        return work
    }

    // The DOM decides line breaks. Range rectangles can round a glyph to a
    // whole pixel in WebKit, changing the ID of every stroke on the next edit.
    // Use the bundled advances only where they describe that same layout.
    place(spans: MeasuredSpan[], box: LabelBox) {
        for (let i = 0; i < spans.length;) {
            const first = spans[i]!
            let end = i + 1
            while (end < spans.length && Math.abs(spans[end]!.baseline! - first.baseline!) < box.lineHeight * box.scale / 2)
                end++
            const metrics = first.font && this.metrics.get(first.font)
            if (metrics) placeLine(metrics, spans.slice(i, end), box)
            i = end
        }
    }

    private async load(key: ProjectionFontKey, face: Face, doc: Document): Promise<Font | null> {
        try {
            const url = this.sources[face.asset]
            const bytes = Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), c => c.charCodeAt(0)).buffer
            const font = parse(bytes)
            await ensureBrowserFace(doc, face, bytes)
            const metrics = create(new Uint8Array(bytes))
            if (!('layout' in metrics)) return null
            this.metrics.set(font, metrics)
            this.loaded.set(key, font)
            return font
        } catch {
            return null
        }
    }
}

type LabelBox = { align: string; left: number; top: number; width: number; lineHeight: number; scale: number }

function placeLine(face: Metrics, spans: MeasuredSpan[], { align, left, top, width, lineHeight, scale }: LabelBox) {
    const first = spans[0]!
    if (!first.fontSize || !(scale > 0 && lineHeight > 0) || spans.some(s =>
        s.fallback || s.font !== first.font || s.fontSize !== first.fontSize || s.text === '\t')) return
    // The original clusters, bidi runs and fallback outlines have their own
    // caret mapping. Never spread a ligature across unrelated erase IDs.
    const text = spans.map(s => s.text).join('')
    let run
    try { run = face.layout(text) } catch { return }
    if (run.direction !== 'ltr' || run.glyphs.length !== spans.length ||
        run.glyphs.some((g, i) => !g.id || g.codePoints.length !== 1 || g.codePoints[0] !== spans[i]!.text.codePointAt(0)) ||
        run.positions.some(p => p.yAdvance || p.yOffset || !(p.xAdvance > 0))) return
    const unit = first.fontSize / scale / face.unitsPerEm
    const extra = width - run.advanceWidth * unit
    const offset = align === 'center' ? extra / 2 : align === 'end' || align === 'right' ? extra : 0
    // Keep the 1/64 CSS pixel grid used by existing Chromium drafts. Accumulate
    // in font units so that rounding errors never move the end of a long line.
    const grid = (x: number) => Math.floor(x * 64) / 64
    const ascent = Math.round(face.ascent * unit), descent = Math.round(face.descent * unit)
    const base = top + (lineHeight + ascent + descent) / 2
    const baseline = base + Math.round((first.baseline! / scale - base) / lineHeight) * lineHeight
    let pen = 0
    const positions = run.positions.map(p => {
        const x = left + grid(offset) + grid((pen + p.xOffset) * unit)
        pen += p.xAdvance
        return x
    })
    // Preserve browser placement for a different line box or typography.
    if (spans.some((s, i) => !(Math.abs(s.x / scale - positions[i]!) <= 1 &&
        Math.abs(s.baseline! / scale - baseline) <= 1))) return
    for (const [i, span] of spans.entries()) {
        span.x = positions[i]! * scale
        span.w = run.positions[i]!.xAdvance * unit * scale
        span.baseline = baseline * scale
        span.y = (baseline - ascent) * scale
        span.h = (ascent - descent) * scale
    }
}
