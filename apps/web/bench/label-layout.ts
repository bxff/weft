// Run after the web build. Each side mounts its own editor in a fresh
// browser context. Serve only the supplied fixture, without network access.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium, firefox, webkit } from 'playwright'
import type {} from './label-renderer'

type Input = Parameters<Window['measureLabels']>
const fixtures: Input[0] = []
const fonts = {} as Input[1]
const web = resolve(import.meta.dir, '..')
const p = (text: string, ...marks: string[]) => ({
    type: 'paragraph', content: [{ type: 'text', text, marks: marks.map(type => ({ type })) }],
})
const tasks = { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: true }, content: [
    p('First task'), { type: 'taskList', content: [{ type: 'taskItem', content: [p('Next')] }] },
] }] }
const list = { type: 'bulletList', content: [{ type: 'listItem', content: [p('A line that wraps at the edge')] }] }
const heading = (level: number) => ({ ...p('Title', level % 2 ? 'italic' : 'code'), type: 'heading', attrs: { level } })

for (const font of ['draw', 'sans', 'serif', 'mono'] as const) {
    const name = font[0]!.toUpperCase() + font.slice(1)
    for (const [style, suffix] of [['', ''], ['Bold', '_bold'], ['Italic', '_italic'], ['BoldItalic', '_italic_bold']] as const) {
        const file = font === 'draw' && !style ? 'ShantellSans.ttf' : 'projection/WeftOverlay' + name + style + '.woff'
        fonts[`tldraw_${font}${suffix}`] = 'data:font/woff;base64,' + readFileSync(resolve(web, 'static/fonts', file)).toString('base64')
    }
    for (const [i, size] of ['s', 'm', 'l', 'xl'].entries()) {
        for (const type of ['geo', 'note', 'arrow', 'text'] as const) {
            const box = type === 'geo' ? { w: 270.6, h: 220.8, dash: 'solid' }
                : type === 'text' ? { w: 217.75, autoSize: false, textAlign: ['start', 'middle', 'end', 'start'][i] }
                  : type === 'arrow' ? { start: { x: 0, y: 0 }, end: { x: 325, y: 65 } } : {}
            const rows = [
                [p('same\twidth', 'bold'), p('  indent'), p('short', 'italic')],
                [heading(1 + Math.floor(fixtures.length / 16) % 6), p('body'), list],
                [tasks],
                [p('العالم'), p('left'), p('אבג')],
            ]
            for (const [j, content] of rows.entries()) fixtures.push({ type, props: {
                font, size, ...box, scale: [0.67, 1, 1.25, 1.5][(i + j) % 4], richText: { type: 'doc', content },
            } })
        }
    }
}
for (const type of ['geo', 'note'] as const) {
    for (const align of ['start', 'middle', 'end', 'start-legacy', 'middle-legacy', 'end-legacy']) {
        for (const verticalAlign of ['start', 'middle', 'end']) fixtures.push({ type, props: {
            ...(type === 'geo' ? { w: 310, h: 260 } : {}), align, verticalAlign,
            richText: { type: 'doc', content: [p('Title'), p('RTL עברית'), tasks] },
        } })
    }
}
for (let i = 1; i <= 6; i++) fixtures.push({ type: 'text', props: {
    autoSize: true, richText: { type: 'doc', content: [heading(i), p('body')] },
} })

const bundle = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'label-renderer.tsx')], target: 'browser', minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
})
assert(bundle.success, bundle.logs.join('\n'))
const source = await bundle.outputs[0]!.text()
const styles = resolve(web, 'build/_app/immutable/assets')
const css = readdirSync(styles).filter(f => f.endsWith('.css')).map(f => readFileSync(resolve(styles, f), 'utf8'))
const actual = css.filter(s => s.includes('.tl-rich-text'))
assert.equal(actual.length, 1, 'Build the Weft web app before comparing labels')
const sdk = readFileSync(resolve(web, 'node_modules/tldraw/tldraw.css'), 'utf8')
const engine = process.argv[2] ?? 'chromium'
const browser = await ({ chromium, webkit, firefox } as const)[engine as 'chromium' | 'webkit' | 'firefox'].launch()

async function measure(stock: boolean) {
    const page = await browser.newPage({ viewport: { width: 1200, height: 960 } })
    page.on('pageerror', error => console.error(error.message))
    try {
        const url = 'http://localhost/label-layout'
        await page.route('**/*', route => route.request().url() === url ? route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><meta charset="utf-8"><div id="root" style="position:fixed;inset:0"></div>',
        }) : route.abort())
        await page.goto(url)
        await page.addStyleTag({ content: stock ? sdk : actual[0]! })
        await page.addScriptTag({ type: 'module', content: source })
        await page.waitForFunction(() => !!window.measureLabels)
        return await page.evaluate(args => window.measureLabels(...args), [fixtures, fonts, stock] as Input)
    } finally {
        await page.close()
    }
}

try {
    const reference = await measure(true)
    const weft = await measure(false)
    assert.equal(reference.length, fixtures.length)
    assert.equal(weft.length, fixtures.length)
    let characters = 0, layoutError = 0, styleError = 0
    for (const [i, r] of reference.entries()) {
        const label = weft[i]!
        const message = JSON.stringify(fixtures[i])
        for (const candidate of [label.actual, label.projected]) {
            assert.equal(candidate.length, r.actual.length, message)
            for (const [j, cell] of candidate.entries()) {
                const expected = r.actual[j]!
                assert.equal(cell.ch, expected.ch, message)
                for (const field of ['x', 'y', 'width', 'height'] as const) {
                    const delta = Math.abs(cell[field] - expected[field])
                    if (candidate === label.actual) styleError = Math.max(styleError, delta)
                    else layoutError = Math.max(layoutError, delta)
                    assert(delta < 0.1, `${message} character ${j} ${field} off by ${delta}`)
                }
            }
        }
        characters += r.actual.length
    }
    console.log({ engine, shapes: fixtures.length, characters, styleError, layoutError })
} finally {
    await browser.close()
}
