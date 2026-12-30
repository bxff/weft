import { expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { button, canvas, createItem, createLibrary, expectPagePhoto, openNotebook, test } from './notebook'
import { directoryId, notebookAppend } from './v3'

type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
const shape = (page: Page, type: string) => page.locator(`.tl-shape[data-shape-type=${type}]`)
const flowchart = 'flowchart LR\nA[Ready] -->|send| B[Review]'
const svg = '<svg width="140" height="80" xmlns="http://www.w3.org/2000/svg"><rect width="140" height="80" fill="#046679"/></svg>'

test.beforeEach(async ({ page, context, browserName }) => {
    test.skip(browserName !== 'chromium', 'Clipboard permissions require Chromium')
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await createLibrary(page)
    await createItem(page, 'Paste')
    await openNotebook(page, 'Paste')
    await canvas(page).click()
})

async function paste(page: Page, text: string, html?: string, literal = false) {
    await page.bringToFront()
    await page.evaluate(async ({ text, html }) => {
        const data: Record<string, Blob> = { 'text/plain': new Blob([text], { type: 'text/plain' }) }
        if (html) data['text/html'] = new Blob([html], { type: 'text/html' })
        await navigator.clipboard.write([new ClipboardItem(data)])
    }, { text, html })
    if (literal && process.platform === 'darwin') {
        // Playwright maps ⌘V to the macOS paste command, but omits ⇧⌘V.
        // Send the native editing command with the actual key modifiers.
        const session = await page.context().newCDPSession(page)
        try {
            const key = { code: 'KeyV', key: 'V', modifiers: 12, windowsVirtualKeyCode: 86 }
            await session.send('Input.dispatchKeyEvent', {
                ...key, type: 'rawKeyDown', commands: ['PasteAndMatchStyle'],
            })
            await session.send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' })
        } finally {
            await session.detach()
        }
    } else await page.keyboard.press(literal ? 'ControlOrMeta+Shift+v' : 'ControlOrMeta+v')
}

async function inspectEditor(page: Page) {
    if (await page.evaluate(() => 'editor' in window)) return
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByText('Toggle debug mode', { exact: true }).click()
    await page.waitForFunction(() => 'editor' in window)
}

async function save(page: Page, action: () => Promise<void>) {
    const id = directoryId(page)
    await Promise.all([page.waitForResponse(r => notebookAppend(r.request(), id) && r.ok()), action()])
}

async function diagram(page: Page) {
    await expect(shape(page, 'geo')).toHaveCount(2)
    await expect(shape(page, 'geo').filter({ hasText: 'Ready' })).toHaveCount(1)
    await expect(shape(page, 'geo').filter({ hasText: 'Review' })).toHaveCount(1)
    await expect(shape(page, 'arrow')).toHaveText('send')
    await expect(shape(page, 'group')).toHaveCount(1)
    await expect(page.locator('.tl-shape')).toHaveCount(4)
    await inspectEditor(page)
    expect(await page.evaluate(() => {
        const editor = (window as unknown as { editor: Editor }).editor
        const arrow = editor.getCurrentPageShapes().find(s => s.type === 'arrow')!
        return editor.getBindingsFromShape(arrow, 'arrow').map(b =>
            [b.props.terminal, editor.getShape(b.toId)?.type]).sort()
    })).toEqual([['end', 'geo'], ['start', 'geo']])
}

test('raw Mermaid becomes one editable diagram and reconnects its arrow after offline reload', async ({ page, context }) => {
    test.setTimeout(150_000)
    await save(page, () => paste(page, flowchart))
    await diagram(page)
    await save(page, () => page.keyboard.press('ControlOrMeta+z'))
    await expect(page.locator('.tl-shape')).toHaveCount(0)
    await save(page, () => page.keyboard.press('ControlOrMeta+Shift+z'))
    await diagram(page)
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    await context.setOffline(true)
    await page.reload()
    await diagram(page)
    await paste(page, flowchart)
    await expect(shape(page, 'group')).toHaveCount(2)
    await expect(shape(page, 'arrow')).toHaveCount(2)
    await page.keyboard.press('ControlOrMeta+z')
    await diagram(page)
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('ControlOrMeta+Shift+g')
    await expect(shape(page, 'group')).toHaveCount(0)
    const box = (await shape(page, 'geo').filter({ hasText: 'Review' }).boundingBox())!
    const width = async () => (await shape(page, 'arrow').boundingBox())!.width
    const start = await width()
    await page.mouse.click(box.x, box.y + box.height + 90)
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 70, box.y + box.height / 2 + 20, { steps: 6 })
    await page.mouse.up()
    await expect.poll(width).toBeGreaterThan(start + 55)
    await button(page, 'Close').click()
    await openNotebook(page, 'Paste')
    await expect.poll(width).toBeGreaterThan(start + 55)
    await context.setOffline(false)
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
})

test('offline before the first Mermaid paste keeps editable source and explains why', async ({ page, context }) => {
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    await context.setOffline(true)
    await paste(page, flowchart)
    await expect(page.getByText(/^Couldn’t convert this Mermaid diagram/)).toBeVisible()
    await expect(shape(page, 'text')).toHaveText(flowchart, { useInnerText: true })
    await expect(page.getByText('Saved in this browser.', { exact: true })).toBeVisible()
    await page.reload()
    await expect(shape(page, 'text')).toHaveText(flowchart, { useInnerText: true })
    await expect(page.locator('.tl-shape')).toHaveCount(1)
})

for (const [name, text] of [
    ['sequence', 'sequenceDiagram\nAlice->>Bob: Question\nBob-->>Alice: Answer'],
    ['state', 'stateDiagram-v2\nStart --> Running\nRunning --> Done'],
    ['mind map', 'mindmap\n  Root\n    First\n    Second'],
    ['subgraph', 'flowchart TD\nsubgraph Inner\nA[First] --> B[Second]\nend\nB --> C[Finish]'],
] as const) test('editable Mermaid ' + name + ' survives reopening', async ({ page }) => {
    await save(page, () => paste(page, text))
    await expect(shape(page, 'geo').first()).toBeVisible()
    await expect(shape(page, 'arrow').first()).toBeVisible()
    const count = await page.locator('.tl-shape').count()
    expect(count).toBeGreaterThanOrEqual(4)
    await page.reload()
    await expect(page.locator('.tl-shape')).toHaveCount(count)
    await expect(shape(page, 'arrow').first()).toBeVisible()
    await expect(shape(page, 'geo').first()).toBeVisible()
})

test('a fenced diagram uses the code from the plain flavor and the explicit paste point', async ({ page }) => {
    await inspectEditor(page)
    await page.evaluate(() => {
        const editor = (window as unknown as { editor: Editor }).editor
        editor.user.updateUserPreferences({ isPasteAtCursorMode: true })
    })
    const paper = (await page.getByTestId('editor-page-border').boundingBox())!
    const x = paper.x + paper.width * 0.54, y = paper.y + 270
    await page.mouse.move(x, y)
    await paste(page, '```mermaid\n' + flowchart + '\n```', '<pre><code>flowchart LR A[Ready] --&gt; B[Review]</code></pre>')
    await diagram(page)
    const group = (await shape(page, 'group').boundingBox())!
    expect(group.x + group.width / 2).toBeCloseTo(x, 0)
    expect(group.y + group.height / 2).toBeCloseTo(y, 0)
})

test('keyboard paste uses the original plain text and still reads rich clipboard data', async ({ page }) => {
    await inspectEditor(page)
    const calls = await page.evaluateHandle(() => {
        // Observe the original text before the SDK's ordinary indentation cleanup.
        const { options } = (window as unknown as { editor: Editor }).editor
        const before = options.onBeforePasteFromClipboard
        const texts: string[] = []
        options.onBeforePasteFromClipboard = info => {
            if (info.content.type === 'text') texts.push(info.content.text)
            return before?.(info)
        }
        const counts = { events: 0, reads: 0 }
        window.addEventListener('paste', e => { if (e.isTrusted) counts.events++ }, true)
        const read = navigator.clipboard.read.bind(navigator.clipboard)
        navigator.clipboard.read = (...args) => {
            counts.reads++
            return read(...args)
        }
        return { counts, texts }
    })
    const text = shape(page, 'text')
    const labels = ['Hello 24', '<b>literal</b>', 'https://paste.invalid/a?q=1#b']
    const padded = '  padded  '
    for (const label of [...labels, padded]) {
        await save(page, () => paste(page, label))
        await expect(text.filter({ hasText: label.trim() })).toHaveCount(1)
        await page.keyboard.press('Escape')
    }
    const plain = await calls.jsonValue()
    expect(plain.counts).toEqual({ events: 4, reads: 0 })
    expect(plain.texts).toContain(padded)
    await save(page, () => paste(page, 'My note', '<p>My <b>note</b></p>'))
    await expect(text.locator('strong')).toHaveText('note')
    expect((await calls.jsonValue()).counts).toEqual({ events: 5, reads: 1 })

    // Model a host exposing only tldraw's one-space placeholder in the event.
    // Keep the actual rich OS clipboard and the trusted keyboard action intact.
    await page.evaluate(() => window.addEventListener('paste', event => {
        const data = new DataTransfer()
        data.setData('text/plain', ' ')
        Object.defineProperty(event, 'clipboardData', { value: data })
    }, { capture: true, once: true }))
    await save(page, () => paste(page, ' ', '<p>Rich <b>fallback</b></p>'))
    await expect(text.filter({ hasText: 'Rich fallback' }).locator('strong')).toHaveText('fallback')
    expect((await calls.jsonValue()).counts).toEqual({ events: 6, reads: 2 })

    await page.reload()
    await expect.poll(async () => (await text.allTextContents()).sort()).toEqual([...labels, padded.trim(), 'My note', 'Rich fallback'].sort())
})

test('plain text, numbers, JSON and lists of links stay editable without fetching a preview', async ({ page }) => {
    const requests: string[] = []
    await page.route('https://paste.invalid/**', route => { requests.push(route.request().url()); return route.abort() })
    for (const value of ['A note', '42', '{"answer":42}', 'https://paste.invalid/home',
        'https://paste.invalid/one\nhttps://paste.invalid/two']) {
        await paste(page, value)
        await expect(shape(page, 'text')).toHaveCount(1)
        await expect(shape(page, 'text')).toHaveText(value, { useInnerText: true })
        await page.keyboard.press('ControlOrMeta+z')
        await expect(page.locator('.tl-shape')).toHaveCount(0)
    }
    expect(requests).toEqual([])
})

test('rich text keeps formatting and pasting into its editor inserts literal text', async ({ page }) => {
    await paste(page, 'My note', '<p>My <b>note</b></p>')
    const text = shape(page, 'text')
    await expect(text.locator('strong')).toHaveText('note')
    const box = (await text.boundingBox())!
    await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2)
    await expect(text.locator('.ProseMirror')).toBeFocused()
    await page.keyboard.press('ControlOrMeta+a')
    await paste(page, flowchart)
    await expect(text).toContainText('flowchart')
    await expect(page.locator('.tl-shape')).toHaveCount(1)
    await page.keyboard.press('Escape')
    await button(page, 'Close').click()
    await openNotebook(page, 'Paste')
    await expect(text).toContainText('Review')
})

test('paste as plain text leaves even a valid Mermaid diagram as source', async ({ page }) => {
    await paste(page, flowchart, undefined, true)
    await expect(shape(page, 'text')).toHaveText(flowchart, { useInnerText: true })
    await expect(page.locator('.tl-shape')).toHaveCount(1)
})

for (const [name, source] of [
    ['unsupported chart', 'pie\n"Yes": 42'],
    ['syntax error', 'flowchart LR\nA[unfinished'],
    ['external image', 'flowchart TD\nA@{ img: "https://paste.invalid/a.png" }'],
] as const) test(name + ' keeps the complete diagram source with a notice', async ({ page }) => {
    const requests: string[] = []
    await page.route('https://paste.invalid/**', route => { requests.push(route.request().url()); return route.abort() })
    await paste(page, source)
    await expect(page.getByText(/^Couldn’t convert this Mermaid diagram/)).toBeVisible()
    await expect(shape(page, 'text')).toHaveText(source, { useInnerText: true })
    await expect(page.locator('.tl-shape')).toHaveCount(1)
    expect(requests).toEqual([])
})

test('static SVG becomes a locally stored photo with an explicit conversion notice', async ({ page }) => {
    await paste(page, svg)
    await expect(page.getByText(/^Pasted as a PNG image/)).toBeVisible()
    await expectPagePhoto(page, 140, 80)
    await page.keyboard.press('ControlOrMeta+z')
    await expect(page.locator('.tl-shape')).toHaveCount(0)
    await page.keyboard.press('ControlOrMeta+Shift+z')
    await expectPagePhoto(page, 140, 80)
    await page.getByLabel('Close', { exact: true }).click()
    await openNotebook(page, 'Paste')
    const image = await expectPagePhoto(page, 140, 80)
    await expect.poll(() => image.evaluate((el: HTMLImageElement) => {
        const ctx = document.createElement('canvas').getContext('2d')!
        ctx.drawImage(el, 0, 0)
        return [el.naturalWidth, el.naturalHeight, ...ctx.getImageData(20, 20, 1, 1).data]
    })).toEqual([140, 80, 4, 102, 121, 255])
})

test('external SVG resources stay inert and the user keeps the source', async ({ page }) => {
    const requests: string[] = []
    await page.route('https://paste.invalid/**', route => { requests.push(route.request().url()); return route.abort() })
    const source = '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://paste.invalid/img"/></svg>'
    await paste(page, source)
    await expect(page.getByText(/^Couldn’t convert this SVG/)).toBeVisible()
    await expect(shape(page, 'text')).toHaveText(source)
    expect(requests).toEqual([])
})

// Browser clipboard.write cannot put two Finder files or a PDF on the OS
// clipboard. Exercise the same native paste event with actual File objects.
async function pasteFiles(page: Page, files: { name: string; type: string; base64: string }[]) {
    await page.evaluate(files => {
        const data = new DataTransfer()
        for (const { name, type, base64 } of files) {
            data.items.add(new File([Uint8Array.from(atob(base64), s => s.charCodeAt(0))], name, { type }))
        }
        document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    }, files)
}
const png = { name: 'photo.png', type: 'image/png', base64: readFileSync('fixtures/test-photo.png').toString('base64') }

test('a batch of photos is one undo step and both placements survive a reload', async ({ page }) => {
    await save(page, () => pasteFiles(page, [png, { ...png, name: 'second.png' }]))
    const images = shape(page, 'image')
    await expect(images).toHaveCount(2)
    await save(page, () => page.keyboard.press('ControlOrMeta+z'))
    await expect(images).toHaveCount(0)
    await save(page, () => page.keyboard.press('ControlOrMeta+Shift+z'))
    await page.reload()
    await expect(images).toHaveCount(2)
    const boxes = await images.evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().x))
    expect(Math.abs(boxes[0]! - boxes[1]!)).toBeGreaterThan(20)
})

test('an unsupported file rejects the whole batch with feedback', async ({ page }) => {
    await pasteFiles(page, [png, { name: 'doc.pdf', type: 'application/pdf', base64: 'JVBERg==' }])
    await expect(page.getByText(/^Couldn’t paste these files/)).toBeVisible()
    await expect(page.locator('.tl-shape')).toHaveCount(0)
})

test('a local Mermaid source file follows the editable diagram path', async ({ page }) => {
    await pasteFiles(page, [{ name: 'steps.mmd', type: 'text/plain', base64: Buffer.from(flowchart).toString('base64') }])
    await diagram(page)
})

test('Excalidraw clipboard data keeps the two shapes and their bound arrow', async ({ page }) => {
    const base = {
        width: 120, height: 60, x: 0, y: 0, angle: 0, opacity: 100, locked: false, strokeWidth: 2,
        strokeColor: '#000000', backgroundColor: 'transparent', boundElements: null, groupIds: [],
    }
    const elements = [
        { ...base, id: 'one', type: 'rectangle' }, { ...base, id: 'two', type: 'ellipse', x: 300 },
        { ...base, id: 'arrow', type: 'arrow', x: 130, y: 30, width: 160, height: 0, points: [[0, 0], [160, 0]],
            startBinding: { elementId: 'one' }, endBinding: { elementId: 'two' }, endArrowhead: 'arrow' },
    ]
    await save(page, () => paste(page, JSON.stringify({ type: 'excalidraw/clipboard', elements, files: {} })))
    await page.reload()
    await expect(shape(page, 'geo')).toHaveCount(2)
    await expect(shape(page, 'arrow')).toHaveCount(1)
    await inspectEditor(page)
    expect(await page.evaluate(() => {
        const editor = (window as unknown as { editor: Editor }).editor
        const arrow = editor.getCurrentPageShapes().find(s => s.type === 'arrow')!
        return editor.getBindingsFromShape(arrow, 'arrow').length
    })).toBe(2)
})

test('a complete text paste saves before the next frame and stays one undo step', async ({ page }) => {
    const id = directoryId(page)
    const requests: string[] = []
    page.on('request', req => {
        if (notebookAppend(req, id)) requests.push(req.url())
    })
    // Hold paint and longer debounce timers, leaving the real clipboard,
    // local store, signer and network alone.
    const now = Date.now()
    await page.clock.install({ time: now })
    await page.clock.pauseAt(now + 1000)
    try {
        await paste(page, 'Hello 24')
        await page.clock.runFor(2)
        await expect.poll(() => requests.length, { timeout: 2500 }).toBe(1)
    } finally {
        await page.clock.resume()
    }
    const text = shape(page, 'text')
    await expect(text).toHaveText('Hello 24')
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    expect(requests).toHaveLength(1)
    await save(page, () => page.keyboard.press('ControlOrMeta+z'))
    await expect(text).toHaveCount(0)
    await page.reload()
    await expect(canvas(page)).toBeVisible()
    await expect(text).toHaveCount(0)
    expect(requests).toHaveLength(2)
})
