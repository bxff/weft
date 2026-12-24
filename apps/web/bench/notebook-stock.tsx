// Pinned stock tldraw painter, with the exact synthetic centerlines that populate Weft.
import { getAssetUrls } from '@tldraw/assets/selfHosted'
import { createRoot } from 'react-dom/client'
import { createShapeId, Tldraw, type Editor, type TLDrawShape, type TLShapePartial } from 'tldraw'
import 'tldraw/tldraw.css'
import { lineToDrawShape } from '../../../packages/rm-ink/src/render-tldraw'
import { PenColor } from '../../../packages/rm-format/src'
import { notebookInkLines, type FixturePens, type FixtureStyle } from './notebook-geometry'
import type {} from './notebook-camera'

export type StockFixture = {
    page: number
    count: number
    points: number
    style: FixtureStyle
    pens: FixturePens
}

declare global {
    interface Window {
        __openStockNotebook(fixture: StockFixture): Promise<{ shapes: number; points: number }>
    }
}

const root = createRoot(document.querySelector('#app')!)
let opened = false
window.__openStockNotebook = async fixture => {
    if (opened) throw Error('Open a new context per stock editor')
    opened = true
    const editor = await new Promise<Editor>(resolve => root.render(
        <Tldraw
            assetUrls={getAssetUrls({ baseUrl: '/__weft_stock/sdk' })}
            options={{ maxShapesPerPage: 32_768 }}
            onMount={resolve}
        />,
    ))
    editor.user.updateUserPreferences({ colorScheme: 'light' })
    const lines = notebookInkLines(fixture.page, fixture.count, fixture.points, fixture.style, fixture.pens)
    const shapes = lines.map((line, i): TLShapePartial<TLDrawShape> => {
        const shape = lineToDrawShape(createShapeId('stock-ink-' + i), line)
        if (!shape) throw Error('Missing stock draw shape ' + i)
        // Stock draw cannot reproduce the native paint. Do not install Weft shape utilities.
        return { ...shape, meta: {}, props: { ...shape.props,
            color: line.color === PenColor.BLUE ? 'blue' : line.color === PenColor.YELLOW ? 'yellow' : 'black',
        } }
    })
    editor.createShapes(shapes)
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    if (editor.getCurrentPageShapes().length !== lines.length) throw Error('Stock scene lost fixture geometry')
    window.__weftNotebookCamera = {
        get: () => {
            const { x, y, z } = editor.getCamera()
            return { x, y, z }
        },
        set: pose => { editor.setCamera(pose, { immediate: true }) },
        viewport: () => {
            const { w, h } = editor.getViewportScreenBounds()
            return { width: w, height: h, dpr: devicePixelRatio }
        },
    }
    return { shapes: shapes.length, points: lines.reduce((n, line) => n + line.points.length, 0) }
}
