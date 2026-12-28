import { expect } from '@playwright/test'
import {
    createRootText, insertFormatCode, insertText, linearizeRootText, planFormatEdits, RmDocument, setParagraphStyle,
} from '../packages/rm-format/src/index'
import { createLibrary, test } from './notebook'
import { downloadProjection, openEditor, syncEditor } from './projection'

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 1720 }, deviceScaleFactor: 1 })

test('a slanted heading next to an upright glyph keeps both outlines legible', async ({ page }) => {
    const words = ['Tf', 'Cl', 'Wf', 'Zj', 'Uf', 'Fi']
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    createRootText(doc, { width: 936 })
    const text = words.join('\n')
    insertText(doc, null, text, { authorUuid })
    const plan = planFormatEdits(doc.rootTextBlock!.text,
        words.flatMap(() => [{ italic: true, bold: false }, { italic: false, bold: false }]))!
    for (const edit of plan.inserts) {
        let at = edit.afterId
        for (const code of edit.codes) at = insertFormatCode(doc, at, code, { authorUuid })
    }
    const rows = linearizeRootText(doc.rootTextBlock!.text)
    expect(rows.map(row => row.spans.map(span => span.text).join(''))).toEqual(words)
    expect(rows.map(r => r.spans.map(s => s.italic))).toEqual(words.map(() => [true, false]))
    for (const row of rows) setParagraphStyle(doc, row.startId, 2, { authorUuid })
    const buffer = Buffer.from(doc.serialize())
    await createLibrary(page)
    await page.getByLabel('Import files').setInputFiles({ name: 'Slant.rm', mimeType: 'application/octet-stream', buffer })
    await openEditor(page, 'Slant')
    const selector = '.tl-shape[data-shape-type=device-text] text'
    await expect(page.locator(selector)).toHaveCount(words.length * 2)
    expect((await downloadProjection(page)).bytes.equals(buffer)).toBe(true)
    // Duplicate both halves of each imported SVG row at identical origins
    // in a separate measurement surface. Never move the original ink.
    const half = 576, stride = 280
    await page.evaluate(async ({ selector, words, half, stride }) => {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
        svg.setAttribute('width', String(2 * half))
        svg.setAttribute('height', String(words.length * stride))
        svg.setAttribute('text-rendering', 'geometricPrecision')
        svg.setAttribute('id', 'slant-measure')
        svg.style.cssText = 'position:fixed;top:0;left:0;background:white;z-index:2147483647'
        const glyphs = Array.from(document.querySelectorAll<SVGTextElement>(selector))
        for (const [index, glyph] of glyphs.entries()) {
            const row = Math.floor(index / 2), side = index % 2
            if (glyph.textContent !== words[row]![side]) throw Error('Unexpected glyph order')
            const style = getComputedStyle(glyph)
            if (style.fontStyle !== (side ? 'normal' : 'italic') || style.fontSize !== '64px') throw Error('Lost marks ' + [index, style.fontStyle, style.fontSize])
            const part = document.createElementNS(svg.namespaceURI!, 'g')
            part.setAttribute('transform', 'translate(' + (side * half + 14) + ' ' + (row * stride + 216) +
                ') scale(4) translate(0 ' + -glyph.y.baseVal[0]!.value + ')')
            part.appendChild(glyph.cloneNode(true))
            svg.appendChild(part)
        }
        document.body.appendChild(svg)
        await document.fonts.ready
    }, { selector, words, half, stride })
    const sample = await page.locator('#slant-measure').screenshot()
    await test.info().attach('Separated glyph masks', { body: sample, contentType: 'image/png' })
    const counts = await page.evaluate(async ({ data, words, half, stride }) => {
        document.getElementById('slant-measure')!.remove()
        const source = new Image()
        source.src = 'data:image/png;base64,' + data
        await source.decode()
        const canvas = document.createElement('canvas')
        canvas.width = source.width
        canvas.height = source.height
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(source, 0, 0)
        return words.map((pair, i) => {
            const channel = (x: number) => ctx.getImageData(x, i * stride, half, stride).data
            const a = channel(0), b = channel(half)
            let left = 0, right = 0, overlap = 0
            for (let k = 0; k < a.length; k += 4) {
                if (a[k]! < 150) left++
                if (b[k]! < 150) right++
                if (a[k]! < 150 && b[k]! < 150) overlap++
            }
            return { pair, left, right, overlap }
        })
    }, { data: sample.toString('base64'), half, stride, words })
    console.log(JSON.stringify({ counts }))
    await syncEditor(page)
    expect(counts.every(c => c.left > 1000 && c.right > 1000)).toBe(true)
    expect(counts.filter(c => c.overlap)).toEqual([])
})
