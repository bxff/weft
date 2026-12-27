import React from 'react'
import { createRoot } from 'react-dom/client'
import { Tldraw, createShapeId, type Editor, type TLShapePartial } from 'tldraw'
import { richTextConfig } from '../src/lib/tldraw/device-text-extensions'
import { ProjectionFontLoader } from '../src/lib/tldraw/projection-fonts'
import { extractPlainText, measureBrowserLabel, projectionKeys } from '../src/lib/tldraw/shape-projection'

type Fixture = { type: 'text' | 'geo' | 'note' | 'arrow'; props: object }
type Cell = { ch: string; x: number; y: number; width: number; height: number }
type Fonts = ConstructorParameters<typeof ProjectionFontLoader>[0]

const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))

// Read only the visible SDK copy. The projector uses a different DOM tree
// and cannot supply the expected coordinates.
function mounted(root: HTMLElement) {
    const bounds = root.getBoundingClientRect()
    const content = root.querySelector('.tl-text-content .tl-rich-text')!
    const it = document.createTreeWalker(content, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    const cells: Cell[] = []
    while (it.nextNode()) {
        let offset = 0
        for (const ch of it.currentNode.textContent ?? '') {
            range.setStart(it.currentNode, offset)
            offset += ch.length
            range.setEnd(it.currentNode, offset)
            const r = range.getClientRects()[0]
            if (!r || !r.width || ch === '\n' || ch === '\r') continue
            cells.push({ ch, x: r.left - bounds.left, y: r.top - bounds.top, width: r.width, height: r.height })
        }
    }
    return cells
}

async function measure(fixtures: Fixture[], fonts: Fonts, stock: boolean) {
    const loader = new ProjectionFontLoader(fonts)
    const editor = await new Promise<Editor>(onMount => {
        createRoot(document.getElementById('root')!).render(
            <Tldraw hideUi assetUrls={{ fonts }} onMount={editor => { onMount(editor) }}
                {...stock ? {} : { textOptions: { tipTapConfig: richTextConfig } }} />,
        )
    })
    const results = []
    for (const [i, fixture] of fixtures.entries()) {
        const id = createShapeId('probe-' + i)
        editor.createShape({ ...fixture, id, x: 60, y: 60 } as TLShapePartial)
        const shape = editor.getShape(id)
        if (!shape || !('richText' in shape.props)) throw Error('Shape did not mount ' + i)
        if (stock) await editor.fonts.loadRequiredFontsForCurrentPage()
        else await Promise.all(Array.from(projectionKeys(shape), key => loader.ensure(key, document)))
        await document.fonts.ready
        await frame()
        await frame()
        const root = document.querySelector<HTMLElement>(`[data-shape-id="${id}"]`)
        if (!root?.querySelector('.tl-text-content .tl-rich-text')) throw Error('No mounted SDK label ' + i)
        const actual = mounted(root)
        if (!actual.length) throw Error('SDK comparison needs characters ' + i)
        const projected = []
        if (!stock) {
            const layout = measureBrowserLabel(editor, loader, shape, extractPlainText(shape.props))
            if (!layout) throw Error('Label projection failed ' + i)
            for (const s of layout.measured.spans) {
                projected.push({ ch: s.text, x: s.x + layout.x, y: s.y + layout.y, width: s.w, height: s.h })
            }
        }
        results.push({ actual, projected })
        editor.deleteShape(id)
    }
    return results
}

declare global {
    interface Window { measureLabels: typeof measure }
}

window.measureLabels = measure
