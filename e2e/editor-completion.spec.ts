import { expect, type Browser, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { Pen, PenColor, RmDocument, crdtId, type CrdtId } from '../packages/rm-format/src/index'
import { addText, button, canvas, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'
import { directoryId, notebookAppend } from './v3'

const name = 'Edit boundaries'
const synced = (page: Page) => expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
const shape = (page: Page, type: string) => page.locator('.tl-shape:not(.tl-shape-background)[data-shape-type=' + type + ']')

async function notebook(page: Page) {
    const code = await createLibrary(page)
    await createItem(page, name)
    await openNotebook(page, name)
    return code
}

// No browser storage or draft from the writer can satisfy a fresh signed read.
async function readBack(browser: Browser, code: string, check: (peer: Page) => Promise<void>) {
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, name)
        await check(peer)
    } finally { await peer.close() }
}

async function nativePage(page: Page) {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    const downloading = page.waitForEvent('download')
    await page.getByText('Download .rm (reMarkable)').click()
    return readFile(await (await downloading).path())
}

async function strokes(page: Page) {
    const native = RmDocument.parse(await nativePage(page))
    return [...native.tree().walk()].filter(([, item]) => item.kind === 'line').length
}

async function publish(page: Page, edit: () => Promise<unknown>) {
    const directory = directoryId(page)
    await Promise.all([page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok()), edit()])
    await synced(page)
}

// Only defer the page's timeout callbacks. Real input, animation frames,
// IndexedDB transactions and the signed relay keep running. A shorter idle
// timer (even zero) cannot make a completed action pass this ordering check.
async function observe(page: Page) {
    const directory = directoryId(page)
    const probe = await page.evaluateHandle(directory => {
        const pending = new Map<number, () => void>()
        const schedule = window.setTimeout.bind(window)
        const state = {
            starts: 0, commits: 0, hold: false,
            release() {
                state.hold = false
                for (const [id, run] of pending) schedule(() => {
                    if (pending.delete(id)) run()
                }, 0)
            },
        }
        const add = IDBObjectStore.prototype.add
        IDBObjectStore.prototype.add = function (value, key) {
            const request = add.call(this, value, key)
            // The notebook outbox insertion and its signed edit are atomic.
            // A remote read or directory touch must not count as a save.
            if (typeof key === 'string' && key.startsWith('v3/send/') && !key.startsWith('v3/send/' + directory + '/')) {
                state.starts++
                this.transaction.addEventListener('complete', () => state.commits++)
            }
            return request
        }
        window.setTimeout = new Proxy(window.setTimeout, {
            apply(target, receiver, args) {
                const callback = args[0]
                if (typeof callback !== 'function') return Reflect.apply(target, receiver, args)
                let id: number
                args[0] = function (this: unknown, ...values: unknown[]) {
                    const run = () => Reflect.apply(callback, this, values)
                    if (state.hold) pending.set(id, run)
                    else run()
                }
                id = Reflect.apply(target, receiver, args)
                return id
            },
        })
        window.clearTimeout = new Proxy(window.clearTimeout, {
            apply(target, receiver, args) {
                pending.delete(Number(args[0]))
                return Reflect.apply(target, receiver, args)
            },
        })
        return state
    }, directory)

    let posts = 0, actions = 0
    const accepted = new Set<string>()
    page.on('request', r => { if (notebookAppend(r, directory)) posts++ })
    page.on('response', r => {
        if (!r.ok() || !notebookAppend(r.request(), directory)) return
        for (const save of r.request().postDataJSON().saves) accepted.add(save.commitment)
    })
    const local = () => probe.evaluate(({ starts, commits }) => ({ starts, commits }))
    const read = async () => ({ ...await local(), posts, accepted: accepted.size })
    async function action(label: string, edit: () => Promise<unknown>) {
        actions++
        await probe.evaluate(state => { state.hold = true })
        await publish(page, async () => {
            try {
                await edit()
                await expect.configure({ soft: true }).poll(async () => (await local()).commits,
                    { timeout: 2500, message: label + ' must commit before page timers resume' }).toBe(actions)
            } finally { await probe.evaluate(state => state.release()) }
        })
        expect.soft(await read(), label + ' must publish exactly once').toEqual({
            starts: actions, commits: actions, posts: actions, accepted: actions,
        })
    }
    return { action, read }
}

async function stroke(page: Page, key: string, x: number, y: number) {
    await page.keyboard.press(key)
    await page.mouse.move(x - 70, y)
    await page.mouse.down()
    await page.mouse.move(x + 70, y, { steps: 12 })
    await page.mouse.up()
}

async function frames(page: Page) {
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() =>
        requestAnimationFrame(() => resolve()))))
}

test('completed highlighter, duplicate, delete, undo, redo and erase each commit without waiting for idle',
    async ({ page, browser }) => {
        const code = await notebook(page)
        const box = (await canvas(page).boundingBox())!
        const x = box.x + box.width / 2, y = box.y + 275
        const highlight = shape(page, 'highlight')
        const pen = shape(page, 'draw')
        await publish(page, () => stroke(page, 'd', x, y + 120))
        await expect(pen).toHaveCount(1)
        const retained = await pen.getAttribute('data-shape-id')
        const probe = await observe(page)
        await probe.action('highlight', () => stroke(page, 'Shift+d', x, y))
        await expect(highlight).toHaveCount(1)
        const original = await highlight.getAttribute('data-shape-id')
        expect(original).toBeTruthy()
        await page.keyboard.press('v')
        await page.mouse.click(x, y)
        await probe.action('duplicate', () => page.keyboard.press('ControlOrMeta+d'))
        await expect(highlight).toHaveCount(2)
        const ids = () => highlight.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-shape-id')).sort())
        const both = await ids()
        expect(new Set(both).size).toBe(2)
        expect(both).toContain(original)
        await probe.action('delete', () => page.keyboard.press('Delete'))
        await expect.poll(ids).toEqual([original])
        await probe.action('undo', () => page.keyboard.press('ControlOrMeta+z'))
        await expect.poll(ids).toEqual(both)
        await probe.action('redo', () => page.keyboard.press('ControlOrMeta+Shift+z'))
        await expect.poll(ids).toEqual([original])
        await page.keyboard.press('e')
        await page.mouse.move(x, y - 55)
        await probe.action('erase', async () => {
            await page.mouse.down()
            await page.mouse.move(x, y + 55, { steps: 7 })
            await page.mouse.up()
        })
        await expect(highlight).toHaveCount(0)
        await expect(pen).toHaveAttribute('data-shape-id', retained!)
        await readBack(browser, code, async peer => {
            await expect(peer.locator('.tl-shape:not(.tl-shape-background)')).toHaveCount(1)
            await expect(peer.locator('.tl-shape[data-shape-type=draw]')).toHaveAttribute('data-shape-id', retained!)
            expect(await strokes(peer)).toBe(1)
        })
    })

test('paste without formatting and Cut each commit once before idle and restore one identity on Undo',
    async ({ page, browser, browserName, context }) => {
        test.skip(browserName !== 'chromium', 'Trusted clipboard permissions require Chromium')
        await context.grantPermissions(['clipboard-read', 'clipboard-write'])
        const code = await notebook(page)
        await canvas(page).click()
        const text = page.locator('.tl-shape[data-shape-type=text]')
        const payload = 'Hello 24'
        await page.evaluate(async value => {
            await navigator.clipboard.write([new ClipboardItem({
                'text/plain': new Blob([value], { type: 'text/plain' }),
                'text/html': new Blob(['<b>Other formatting</b>'], { type: 'text/html' }),
            })])
        }, payload)
        const probe = await observe(page)
        await probe.action('Paste and Match Style', async () => {
            if (process.platform !== 'darwin') return page.keyboard.press('ControlOrMeta+Shift+v')
            // Playwright omits the native editing command for ⇧⌘V on macOS.
            // Match the trusted literal-paste driver in canvas-paste.spec.
            const session = await page.context().newCDPSession(page)
            try {
                const key = { code: 'KeyV', key: 'V', modifiers: 12, windowsVirtualKeyCode: 86 }
                await session.send('Input.dispatchKeyEvent', {
                    ...key, type: 'rawKeyDown', commands: ['PasteAndMatchStyle'],
                })
                await session.send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' })
            } finally { await session.detach() }
        })
        await expect(text).toHaveCount(1)
        await expect(text).toHaveText(payload)
        await expect(text.locator('strong')).toHaveCount(0)
        const id = await text.getAttribute('data-shape-id')
        expect(id).toBeTruthy()
        const original = await strokes(page)
        expect(original).toBeGreaterThan(0)
        await page.keyboard.press('ControlOrMeta+a')
        await probe.action('Cut', () => page.keyboard.press('ControlOrMeta+x'))
        await expect(text).toHaveCount(0)
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(payload)
        expect(await strokes(page)).toBe(0)
        await probe.action('Undo Cut', () => page.keyboard.press('ControlOrMeta+z'))
        await expect(text).toHaveAttribute('data-shape-id', id!)
        await expect(text).toHaveText(payload)
        await readBack(browser, code, async peer => {
            const received = peer.locator('.tl-shape[data-shape-type=text]')
            await expect(received).toHaveCount(1)
            await expect(received).toHaveAttribute('data-shape-id', id!)
            await expect(received).toHaveText(payload)
            await expect(received.locator('strong')).toHaveCount(0)
            expect(await strokes(peer)).toBe(original)
        })
    })

// In contrast to the completion check, let the real idle timeout run while
// the button is down, long enough to reproduce the original five-POST burst.
async function pause(page: Page) {
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() =>
        requestAnimationFrame(() => setTimeout(resolve, 460)))))
}

test('four pauses in one drag publish only the released position', async ({ page, browser }) => {
    const code = await notebook(page)
    const box = (await canvas(page).boundingBox())!
    const x = box.x + box.width / 2, y = box.y + 260
    await publish(page, () => stroke(page, 'Shift+d', x, y))
    const highlight = shape(page, 'highlight')
    const id = await highlight.getAttribute('data-shape-id')
    const before = (await highlight.boundingBox())!
    const original = await nativePage(page)
    async function moved(view: Page, dx: number, dy: number) {
        const ink = shape(view, 'highlight')
        await expect(ink).toHaveAttribute('data-shape-id', id!)
        await expect.poll(async () => {
            const after = (await ink.boundingBox())!
            return Math.max(Math.abs(after.x - before.x - dx), Math.abs(after.y - before.y - dy),
                Math.abs(after.width - before.width), Math.abs(after.height - before.height))
        }).toBeLessThan(2)
    }
    await page.keyboard.press('v')
    await page.keyboard.press('ControlOrMeta+a')
    await page.mouse.move(x, y)
    await frames(page)
    const probe = await observe(page)
    await page.mouse.down()
    for (const [dx, dy] of [[12, 7], [26, 14], [36, 21], [44, 28]] as const) {
        await page.mouse.move(x + dx, y + dy, { steps: 4 })
        await moved(page, dx, dy)
        await pause(page)
        expect.soft(await probe.read(), 'still dragging at ' + dx).toEqual({ starts: 0, commits: 0, posts: 0, accepted: 0 })
    }
    await probe.action('pointer release', async () => {
        await page.mouse.move(x + 63, y + 39, { steps: 4 })
        await moved(page, 63, 39)
        expect.soft((await probe.read()).starts).toBe(0)
        await page.mouse.up()
    })
    await pause(page)
    expect(await probe.read()).toEqual({ starts: 1, commits: 1, posts: 1, accepted: 1 })
    const final = await nativePage(page)
    expect(final.equals(original)).toBe(false)
    await readBack(browser, code, async peer => {
        await moved(peer, 63, 39)
        expect((await nativePage(peer)).equals(final)).toBe(true)
    })
})

test('one blocked write drains one newer label while the editor is still focused', async ({ page, browser }) => {
    const code = await notebook(page)
    await publish(page, () => addText(page, 'Before'))
    const label = shape(page, 'text')
    const id = await label.getAttribute('data-shape-id')
    const box = (await label.boundingBox())!
    await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2)
    const editing = label.locator('.ProseMirror')
    await expect(editing).toBeFocused()
    await page.keyboard.press('ControlOrMeta+a')
    const probe = await observe(page)
    // Wait *inside* the first real shared lock after trusted input. Holding an
    // exclusive lock instead would make the writer's ifAvailable request fail.
    const gate = await page.evaluateHandle(() => {
        const original = navigator.locks.request
        let release!: () => void
        const pause = new Promise<void>(resolve => { release = resolve })
        const state = { armed: false, held: false, release }
        window.addEventListener('beforeinput', e => {
            if (e.isTrusted && e instanceof InputEvent && e.data === 'A') state.armed = true
        }, true)
        navigator.locks.request = new Proxy(original, {
            apply(target, locks, args) {
                if (state.armed && args[0] === 'weft-key-change' && args[1]?.mode === 'shared') {
                    navigator.locks.request = original
                    const work = args[2]
                    args[2] = async (lock: Lock | null) => {
                        if (lock) {
                            state.held = true
                            await pause
                        }
                        return work(lock)
                    }
                }
                return Reflect.apply(target, locks, args)
            },
        })
        return state
    })
    const suffix = 'bcdefghi0123'
    try {
        await page.keyboard.insertText('A')
        await expect.poll(() => gate.evaluate(g => g.held)).toBe(true)
        await page.keyboard.type(suffix)
        await expect(editing).toHaveText('A' + suffix)
        expect(await probe.read()).toEqual({ starts: 0, commits: 0, posts: 0, accepted: 0 })
    } finally { await gate.evaluate(g => g.release()) }
    // The relay can accept both signed saves in a single POST or two.
    await expect.poll(probe.read, { timeout: 8000 }).toMatchObject({ starts: 2, commits: 2, accepted: 2 })
    await expect(editing).toBeFocused()
    await page.keyboard.press('Escape')
    await synced(page)
    await pause(page)
    expect(await probe.read()).toMatchObject({ starts: 2, commits: 2, accepted: 2 })
    await readBack(browser, code, async peer => {
        await expect(shape(peer, 'text')).toHaveAttribute('data-shape-id', id!)
        await expect(shape(peer, 'text')).toHaveText('A' + suffix)
    })
})

test('a held Redo cannot turn into Undo during a signed directory refresh', async ({ page, browser }) => {
    const code = await notebook(page)
    const box = (await canvas(page).boundingBox())!
    await publish(page, () => stroke(page, 'd', box.x + box.width / 2, box.y + 280))
    const ink = shape(page, 'draw')
    const id = await ink.getAttribute('data-shape-id')
    expect(id).toBeTruthy()
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await page.bringToFront()
        const probe = await page.evaluateHandle(() => {
            const state = { changes: 0, keys: [] as string[] }
            const post = BroadcastChannel.prototype.postMessage
            BroadcastChannel.prototype.postMessage = function (message) {
                const result = post.call(this, message)
                if (message === 'directory' && this.name.startsWith('weft-cards/')) state.changes++
                return result
            }
            window.addEventListener('keydown', e => {
                if (e.isTrusted && e.code === 'KeyZ' && (e.metaKey || e.ctrlKey))
                    state.keys.push([e.shiftKey, e.repeat].join('/'))
            }, true)
            return state
        })
        for (const refresh of [false, true]) {
            await publish(page, () => page.keyboard.press('ControlOrMeta+z'))
            await expect(ink).toHaveCount(0)
            await probe.evaluate(p => { p.keys = [] })
            await page.keyboard.down('ControlOrMeta')
            await page.keyboard.down('Shift')
            try {
                await publish(page, () => page.keyboard.down('z'))
                await expect(ink).toHaveAttribute('data-shape-id', id!)
                if (refresh) {
                    const before = await probe.evaluate(p => p.changes)
                    await createItem(peer, 'New folder elsewhere', 'folder')
                    await expect.poll(() => probe.evaluate(p => p.changes), { timeout: 10000 }).toBeGreaterThan(before)
                    await synced(page)
                }
                await frames(page)
                // Same physical Z. Releasing Shift first must not trigger the
                // adjacent Undo shortcut on an OS auto-repeat.
                await page.keyboard.up('Shift')
                await page.keyboard.down('z')
            } finally {
                await page.keyboard.up('z')
                await page.keyboard.up('ControlOrMeta')
            }
            expect(await probe.evaluate(p => p.keys)).toEqual(['true/false', 'false/true'])
            await frames(page)
            await expect(ink, refresh ? 'after directory update' : 'before directory update')
                .toHaveAttribute('data-shape-id', id!)
        }
        await button(page, 'Close').click()
        await openNotebook(page, name)
        await expect(ink).toHaveAttribute('data-shape-id', id!)
    } finally { await peer.close() }
})

test('an accelerator arrow without a keyup cannot hold the next Duplicate', async ({ page, browser }) => {
    const code = await notebook(page)
    await publish(page, () => addText(page, 'Adjacent'))
    await page.keyboard.press('v')
    await page.keyboard.press('ControlOrMeta+a')
    await publish(page, () => page.keyboard.press('ControlOrMeta+d'))
    const labels = shape(page, 'text')
    await expect(labels).toHaveCount(2)
    const left = await labels.evaluateAll(nodes => nodes.map(node => {
        const b = node.getBoundingClientRect()
        return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
    }).sort((a, b) => a.x - b.x)[0]!)
    await page.mouse.click(left.x, left.y)
    const probe = await observe(page)
    const keys = await page.evaluateHandle(() => {
        const log: string[] = []
        for (const type of ['keydown', 'keyup'] as const) window.addEventListener(type, event => {
            if (event.isTrusted && event.code === 'ArrowRight') log.push(type)
        }, true)
        return log
    })
    // macOS can omit the arrow release for Cmd+Arrow. The SDK removes
    // its key on Meta release. No later canvas input should be required.
    await page.keyboard.down('Meta')
    await page.keyboard.down('ArrowRight')
    await page.keyboard.up('Meta')
    try {
        await frames(page)
        await page.keyboard.press('ControlOrMeta+d')
        await expect(labels).toHaveCount(3)
        expect(await keys.jsonValue()).toEqual(['keydown'])
        await expect.poll(probe.read).toEqual({ starts: 1, commits: 1, posts: 1, accepted: 1 })
    } finally { await page.keyboard.up('ArrowRight') }
    const ids = (p: Page) => shape(p, 'text').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-shape-id')).sort())
    const saved = await ids(page)
    await readBack(browser, code, async peer => { expect(await ids(peer)).toEqual(saved) })
})

async function openMako(page: Page) {
    await page.setViewportSize({ width: 1280, height: 720 })
    const code = await createLibrary(page)
    const original = await readFile('fixtures/mako-p1.rm')
    await page.getByLabel('Import files').setInputFiles({
        name: name + '.rm', mimeType: 'application/octet-stream', buffer: original,
    })
    await openNotebook(page, name)
    await canvas(page).click()
    await synced(page)
    return { code, original }
}

async function debugEditor(tab: Page) {
    if (!await tab.evaluate(() => 'editor' in window)) {
        await tab.keyboard.press('ControlOrMeta+k')
        await tab.getByText('Toggle debug mode', { exact: true }).click()
        await tab.waitForFunction(() => 'editor' in window)
    }
}

test('one Mako eraser swipe retires exactly the three previewed native marks and one new stroke',
    async ({ page, browser }) => {
        const { code, original } = await openMako(page)
        const order = (bytes: Buffer) => {
            const doc = RmDocument.parse(bytes)
            const names = doc.authorTable()
            return [...doc.tree().walk()].flatMap(([id, mark]) =>
                mark.kind === 'line' ? ['shape:native-' + names.get(id.part1) + '-' + id.part2] : [])
        }
        const prior = order(original)
        expect(prior).toHaveLength(3287)
        await page.keyboard.press('d')
        await page.mouse.move(431, 509)
        await frames(page)
        await publish(page, async () => {
            await page.mouse.down()
            await page.mouse.move(453, 529, { steps: 3 })
            await page.mouse.move(475, 527, { steps: 3 })
            await page.mouse.up()
        })
        const withDraw = order(await nativePage(page))
        expect(withDraw.slice(0, -1)).toEqual(prior)
        expect(prior).not.toContain(withDraw.at(-1))
        const writer = RmDocument.parse(original).authorTable().get(1)!
        const hit = [19511, 19512, 19533].map(clock => 'shape:native-' + writer + '-' + clock)
        await debugEditor(page)
        await page.keyboard.press('e')
        await page.mouse.move(448, 501)
        await frames(page)
        await page.mouse.down()
        await page.mouse.move(448, 543, { steps: 4 })
        await frames(page)
        // Read the SDK's preview before release, independently of Weft's
        // conversion to native tombstones and the relay's accepted state.
        const preview = await page.evaluate(() => {
            type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
            const editor = (window as unknown as { editor: Editor }).editor
            return editor.getErasingShapeIds().map(id => editor.getShape(id)?.meta.rmBrush ? id : 'draw').sort()
        })
        expect(preview).toEqual(['draw', ...hit].sort())
        await publish(page, () => page.mouse.up())
        const after = await nativePage(page)
        expect(order(after)).toEqual(prior.filter(id => !hit.includes(id)))
        await readBack(browser, code, async peer => {
            expect((await nativePage(peer)).equals(after)).toBe(true)
        })
    })

test('an arrow bound inside a Mako text anchor publishes once and survives Undo, Redo and a fresh reader',
    async ({ page, browser }) => {
        const { code, original } = await openMako(page)
        const probe = await observe(page)
        // This start point binds to pen 19585 inside a 468-stroke text
        // anchor. Both viewers must place the arrow above that whole group.
        await page.keyboard.press('a')
        await page.mouse.move(652, 505)
        await frames(page)
        await publish(page, async () => {
            await page.mouse.down()
            await page.mouse.move(694, 534, { steps: 4 })
            await page.mouse.up()
        })
        const arrow = shape(page, 'arrow')
        await expect(arrow).toHaveCount(1)
        const id = await arrow.getAttribute('data-shape-id')
        await frames(page)
        expect(await probe.read()).toEqual({ starts: 1, commits: 1, posts: 1, accepted: 1 })

        // Signed replay may renumber the author's file-local slot.
        const source = RmDocument.parse(original)
        const author = source.authorTable().get(1)!
        const mark = (clock: number) => 'shape:native-' + author + '-' + clock
        const stack = (doc: RmDocument) => {
            const authors = doc.authorTable()
            const name = (id: CrdtId) => 'shape:native-' + authors.get(id.part1) + '-' + id.part2
            const tree = doc.tree()
            const pens = [...tree.walk()].flatMap(([id, item]) => item.kind === 'line' ? [name(id)] : [])
            const layer = tree.get(crdtId(0, 11))!.children.entries().map(([id]) => name(id))
            return { pens, layer }
        }
        const prior = stack(source)
        const group = source.tree().get(crdtId(1, 19325))!.children.entries()
        expect(group).toHaveLength(468)
        const at = prior.pens.indexOf(mark(group.at(-1)![0].part2)) + 1
        const gap = prior.layer.indexOf(mark(19326)) + 1
        expect(prior.layer[gap]).toBe(mark(20029)) // An empty sibling still occupies a slot.
        const inspect = async (tab: Page, present: boolean) => {
            const bytes = await nativePage(tab)
            const { pens, layer } = stack(RmDocument.parse(bytes))
            const added = present ? pens.slice(at, at + 2) : []
            expect(added).toHaveLength(present ? 2 : 0)
            expect(new Set(pens).size).toBe(pens.length)
            expect(pens).toEqual([...prior.pens.slice(0, at), ...added, ...prior.pens.slice(at)])
            expect(layer).toEqual([...prior.layer.slice(0, gap), ...added, ...prior.layer.slice(gap)])

            // Mako paints thousands of native strokes in one canvas. Read
            // the SDK's displayed stack and actual binding via its debug UI.
            await debugEditor(tab)
            const view = await tab.evaluate(() => {
                type Editor = Parameters<typeof import('../apps/web/src/lib/tldraw/ink-ownership').paperProPaint>[0]
                const editor = (window as unknown as { editor: Editor }).editor
                const shapes = editor.getCurrentPageShapesSorted().filter(s => s.meta.rmBrush || s.type === 'arrow')
                const links = shapes.filter(s => s.type === 'arrow').flatMap(s =>
                    editor.getBindingsFromShape(s, 'arrow').map(b => [b.props.terminal, b.toId]))
                return { ids: shapes.map(s => s.id), links }
            })
            expect(view.links).toEqual(present ? [['start', mark(19585)]] : [])
            expect(view.ids).toEqual([...prior.pens.slice(0, at), ...(present ? [id] : []), ...prior.pens.slice(at)])
            return bytes
        }
        await inspect(page, true)
        await publish(page, () => page.keyboard.press('ControlOrMeta+z'))
        await expect(arrow).toHaveCount(0)
        await inspect(page, false)
        await publish(page, () => page.keyboard.press('ControlOrMeta+Shift+z'))
        await expect(arrow).toHaveAttribute('data-shape-id', id!)
        const saved = await inspect(page, true)
        await readBack(browser, code, async peer => {
            await expect(shape(peer, 'arrow')).toHaveAttribute('data-shape-id', id!)
            expect((await inspect(peer, true)).equals(saved)).toBe(true)
        })
        expect(await probe.read()).toEqual({ starts: 3, commits: 3, posts: 3, accepted: 3 })
    })

test('a native deletion undone before release clears Saving without publishing an edit', async ({ page, browser }) => {
    const code = await createLibrary(page)
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLUE, thicknessScale: 1,
        startingLength: 0, timestamp: { part1: 0, part2: 0 }, moveId: null,
        points: [-120, 0, 120].map(x => ({ x, y: 520, speed: 1, direction: 2, width: 24, pressure: 128 })),
    }, { authorUuid })
    const original = Buffer.from(doc.serialize())
    await page.getByLabel('Import files').setInputFiles({
        name: name + '.rm', mimeType: 'application/octet-stream', buffer: original,
    })
    await openNotebook(page, name)
    const ink = shape(page, 'draw')
    await expect(ink).toHaveCount(1)
    const id = await ink.getAttribute('data-shape-id')
    await synced(page)
    await page.keyboard.press('v')
    await canvas(page).click({ position: { x: 440, y: 180 } })
    const probe = await observe(page)
    // Start with no selection. A nudge on a selected stroke would be a
    // real interrupted edit that the restoration must resume and publish.
    await page.keyboard.down('ArrowRight')
    try {
        await page.keyboard.press('ControlOrMeta+a')
        await page.keyboard.press('Delete')
        await expect(ink).toHaveCount(0)
        await expect(page.getByText('Saving…', { exact: true })).toBeVisible()
        await page.keyboard.press('ControlOrMeta+z')
        await expect(ink).toHaveAttribute('data-shape-id', id!)
        await frames(page)
    } finally { await page.keyboard.up('ArrowRight') }
    await synced(page)
    expect((await nativePage(page)).equals(original)).toBe(true)
    await readBack(browser, code, async peer => { expect((await nativePage(peer)).equals(original)).toBe(true) })
    expect(await probe.read()).toEqual({ starts: 0, commits: 0, posts: 0, accepted: 0 })
})

for (const button of ['middle', 'right'] as const) test('ending a ' + button + ' pan drains an edit made while panning',
    async ({ page, browser }) => {
        const code = await notebook(page)
        await publish(page, () => addText(page, 'Pan'))
        await page.keyboard.press('v')
        await page.keyboard.press('ControlOrMeta+a')
        const probe = await observe(page)
        const paper = page.getByTestId('editor-page-border')
        const origin = (await paper.boundingBox())!
        const ids = (p: Page) => shape(p, 'text').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-shape-id')).sort())
        await page.mouse.move(430, 210)
        await page.mouse.down({ button })
        try {
            await page.mouse.move(490, 240, { steps: 6 })
            await expect.poll(async () => (await paper.boundingBox())!.x - origin.x).toBeGreaterThan(20)
            await page.keyboard.press('ControlOrMeta+d')
            await expect(shape(page, 'text')).toHaveCount(2)
            await pause(page)
            expect(await probe.read()).toEqual({ starts: 0, commits: 0, posts: 0, accepted: 0 })
        } finally { await page.mouse.up({ button }) }
        await expect.poll(probe.read).toEqual({ starts: 1, commits: 1, posts: 1, accepted: 1 })
        const saved = await ids(page)
        await readBack(browser, code, async peer => { expect(await ids(peer)).toEqual(saved) })
    })

test('IME cancellation and confirmation never publish preedit glyphs or hold the following edit',
    async ({ page, browser, context, browserName }) => {
        test.skip(browserName !== 'chromium', 'Uses Chromium IME input')
        const code = await notebook(page)
        await publish(page, () => addText(page, 'Existing'))
        const label = shape(page, 'text')
        const id = await label.getAttribute('data-shape-id')
        const b = (await label.boundingBox())!
        await page.mouse.dblclick(b.x + b.width / 2, b.y + b.height / 2)
        const editing = label.locator('.ProseMirror')
        await expect(editing).toBeFocused()
        await page.keyboard.press('ControlOrMeta+a')
        await page.keyboard.press('ArrowRight')
        const events = await editing.evaluateHandle(node => {
            const log: string[] = []
            node.addEventListener('compositionupdate', e => {
                if (e.isTrusted && e instanceof CompositionEvent) log.push(e.data)
            })
            // Chromium marks compositionend untrusted on CDP confirmation.
            // Verify the preceding native update and actual final content.
            node.addEventListener('compositionend', e => {
                if (e instanceof CompositionEvent) log.push('end ' + e.data)
            })
            return log
        })
        const probe = await observe(page)
        const session = await context.newCDPSession(page)
        const preedit = (text: string) => session.send('Input.imeSetComposition', {
            text, selectionStart: text.length, selectionEnd: text.length,
        })
        try {
            await preedit('Discard')
            await expect(editing).toHaveText('ExistingDiscard')
            await pause(page)
            expect((await probe.read()).starts).toBe(0)
            await preedit('')
            await expect(editing).toHaveText('Existing')
            await pause(page)
            expect((await probe.read()).starts).toBe(0)
            await page.keyboard.press('ControlOrMeta+a')
            await preedit('Temporary')
            await expect(editing).toHaveText('Temporary')
            await pause(page)
            expect((await probe.read()).starts).toBe(0)
            await publish(page, async () => {
                await session.send('Input.insertText', { text: 'Confirmed' })
                await expect(editing).toHaveText('Confirmed')
                await page.keyboard.press('Escape')
            })
            // Cancellation delivers a final trusted empty update before
            // compositionend. Neither event may publish the discarded text.
            expect(await events.jsonValue()).toEqual(['Discard', '', 'end ', 'Temporary', 'Confirmed', 'end Confirmed'])
        } finally { await session.detach() }
        expect(await probe.read()).toEqual({ starts: 1, commits: 1, posts: 1, accepted: 1 })
        const bytes = await nativePage(page)
        await readBack(browser, code, async peer => {
            await expect(shape(peer, 'text')).toHaveText('Confirmed')
            await expect(shape(peer, 'text')).toHaveAttribute('data-shape-id', id!)
            expect((await nativePage(peer)).equals(bytes)).toBe(true)
        })
    })

test('window blur releases a lost nudge key without waiting for another edit',
    async ({ page }) => {
        await notebook(page)
        await publish(page, () => addText(page, 'Window focus'))
        // Headless pages keep independent focus even after bringToFront.
        // Move focus to a child browsing context in the same page so the
        // browser, rather than a synthetic JS event, blurs the editor window.
        const other = await page.evaluateHandle(() => {
            const frame = document.createElement('iframe')
            frame.style.cssText = 'position:fixed;bottom:0;right:0;width:1px;height:1px'
            document.body.append(frame)
            return frame
        })
        const probe = await observe(page)
        const label = shape(page, 'text')
        const left = async () => (await label.boundingBox())!.x
        await page.keyboard.press('v')
        await page.keyboard.press('ControlOrMeta+a')
        const origin = await left()
        const seen = await page.evaluateHandle(() => {
            const log: string[] = []
            window.addEventListener('blur', e => { if (e.isTrusted) log.push('blur') })
            window.addEventListener('keyup', e => { if (e.isTrusted && e.code === 'ArrowRight') log.push('up') }, true)
            return log
        })
        await page.keyboard.down('ArrowRight')
        try {
            await expect.poll(left).toBeGreaterThan(origin)
            await pause(page)
            expect((await probe.read()).starts).toBe(0)
            await other.evaluate(frame => frame.contentWindow!.focus())
            await expect.poll(() => seen.jsonValue()).toEqual(['blur'])
            await expect.poll(probe.read).toEqual({ starts: 1, commits: 1, posts: 1, accepted: 1 })
            expect(await seen.jsonValue()).toEqual(['blur'])
        } finally {
            await other.evaluate(frame => frame.remove())
            await page.keyboard.up('ArrowRight')
        }
        await synced(page)
        await frames(page)
        expect(await probe.read()).toEqual({ starts: 1, commits: 1, posts: 1, accepted: 1 })
    })
