import PDFDocument from 'pdfkit'
import { create } from 'fontkit'
import { LEGACY_NOTEBOOK_HEIGHT, LEGACY_NOTEBOOK_WIDTH, PDF_INK_PER_PT } from '@weft/rm-ink/sheet'
import type { Reading, PrintedBook } from './epub'

const margin = 36
const width = LEGACY_NOTEBOOK_WIDTH / PDF_INK_PER_PT
const height = LEGACY_NOTEBOOK_HEIGHT / PDF_INK_PER_PT
const measure = width - 2 * margin
const bottom = height - margin
const font = async (weight: '' | 'Bold') => {
    const response = await fetch('/fonts/projection/WeftOverlaySerif' + weight + '.woff')
    if (!response.ok) throw Error('Missing typeface')
    const bytes = new Uint8Array(await response.arrayBuffer())
    const face = create(bytes)
    if (!('hasGlyphForCodePoint' in face)) throw Error('Invalid typeface')
    return { bytes, face }
}

async function jpeg(canvas: OffscreenCanvas) {
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: .92 })
    return blob.arrayBuffer()
}

function fit(text: string, ctx: OffscreenCanvasRenderingContext2D, max: number) {
    const lines: string[] = []
    let line = ''
    function add(chunk: string) {
        if (line && ctx.measureText(line + chunk).width > max) {
            lines.push(line.trimEnd())
            line = ''
        }
        line += chunk
    }
    for (const word of text.match(/\s+|\S+\s*/gu) ?? []) {
        if (ctx.measureText(word).width <= max) add(word)
        else {
            // A word without spaces may be a whole paragraph. Keep marks,
            // joined characters and emoji together across line breaks.
            const splitter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
            for (const { segment } of splitter.segment(word)) add(segment)
        }
    }
    if (line.trim()) lines.push(line.trimEnd())
    return lines
}

async function print({ sections, pictures }: Reading): Promise<PrintedBook> {
    const [body, bold] = await Promise.all([font(''), font('Bold')])
    const doc = new PDFDocument({ autoFirstPage: false, size: [width, height], margin, font: '' })
    const output: Uint8Array[] = []
    const limit = 128 << 20
    let count = 0, length = 0
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    doc.on('data', (chunk: Uint8Array) => {
        // PDFKit drains asynchronously, outside print()'s exception handler.
        // The parent terminates this worker on the first error.
        if (length > limit) return
        length += chunk.length
        if (length > limit) self.postMessage({ error: 'Too large' })
        else output.push(chunk)
    })
    doc.on('end', resolve)
    doc.on('error', reject)
    doc.on('pageAdded', () => {
        if (++count > 650) throw Error('Too large')
        if (count % 10 === 0) self.postMessage({ progress: count })
    })
    const space = (points: number) => {
        if (doc.y + points > bottom && doc.y > margin) doc.addPage()
    }
    for (const section of sections) {
        doc.addPage()
        for (const part of section) {
            if ('image' in part) {
                const bitmap = await createImageBitmap(pictures.get(part.image)!)
                try {
                    const scale = Math.min(measure / bitmap.width, (height - 2 * margin) / bitmap.height, 1 / PDF_INK_PER_PT)
                    const w = bitmap.width * scale, h = bitmap.height * scale
                    const canvas = new OffscreenCanvas(Math.ceil(w * PDF_INK_PER_PT), Math.ceil(h * PDF_INK_PER_PT))
                    const ctx = canvas.getContext('2d')!
                    ctx.fillStyle = '#fff'
                    ctx.fillRect(0, 0, canvas.width, canvas.height)
                    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
                    space(h)
                    doc.image(await jpeg(canvas), (width - w) / 2, doc.y, { width: w, height: h })
                    doc.y += h + 10
                } finally { bitmap.close() }
                continue
            }
            const { heading, text } = part
            const size = heading ? heading === 1 ? 22 : 16 : 12
            const gap = heading ? 10 : part.literal ? 0 : 6
            const rtl = part.rtl || /^[^\p{Letter}]*[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(text)
            const { bytes, face } = heading ? bold : body
            space(heading ? 3 * size : 1.5 * size)
            if (!rtl && Array.from(text).every(c => face.hasGlyphForCodePoint(c.codePointAt(0)!))) {
                doc.font(bytes).fontSize(size).text(text, margin, doc.y, { width: measure, lineGap: 2 })
            } else {
                // Let the browser shape complete lines with its fallback
                // fonts for scripts outside the bundled serif faces.
                const pixels = Math.floor(measure * PDF_INK_PER_PT)
                const line = Math.ceil(size * 1.65 * PDF_INK_PER_PT)
                const canvas = new OffscreenCanvas(pixels, line)
                const ctx = canvas.getContext('2d')!
                ctx.font = (heading ? 'bold ' : '') + size * PDF_INK_PER_PT + 'px serif'
                ctx.direction = rtl ? 'rtl' : 'ltr'
                ctx.textAlign = 'start'
                ctx.textBaseline = 'middle'
                for (const row of fit(text, ctx, pixels - 8)) {
                    ctx.fillStyle = '#fff'
                    ctx.fillRect(0, 0, pixels, line)
                    ctx.fillStyle = '#111'
                    ctx.fillText(row, rtl ? pixels - 4 : 4, line / 2, pixels - 8)
                    space(line / PDF_INK_PER_PT)
                    doc.image(await jpeg(canvas), margin, doc.y, { width: pixels / PDF_INK_PER_PT, height: line / PDF_INK_PER_PT })
                    doc.y += line / PDF_INK_PER_PT
                }
            }
            doc.y += gap
        }
    }
    doc.end()
    await promise
    if (length > limit) throw Error('Too large')
    const pdf = new Uint8Array(length)
    let position = 0
    for (const chunk of output) { pdf.set(chunk, position); position += chunk.length }
    return { pdf, count }
}

self.onmessage = async ({ data }: MessageEvent<Reading>) => {
    try {
        const book = await print(data)
        self.postMessage(book, { transfer: [book.pdf.buffer] })
    } catch (e) {
        self.postMessage({ error: e instanceof Error ? e.message : 'Layout failed' })
    }
}
