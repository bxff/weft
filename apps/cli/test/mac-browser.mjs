// Run with the compiled revision bindings. All launches use the packaged
// assets and revision bindings. Only the temporary library survives a restart.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { chromium, webkit, expect as playwrightExpect } from '@playwright/test'
import { colorPagesPdf } from '../../../e2e/pdf-fixture.ts'
import { checkEditor } from './mac-static.mjs'
import { index } from './mac-index.ts'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildCompanion } from '../../web/scripts/package-mac.mjs'
import { checkedTiming } from '../../../packages/sync-engine/src/local-timing.ts'
import init, { desktop_differences, desktop_edit, reconcile_overlay } from '../../../device/target/revisions/weft_revisions.js'

const expect = playwrightExpect.configure({ timeout: 15_000 })
const folder = randomUUID(), doc = randomUUID(), note = randomUUID(), print = randomUUID()
const photo = randomUUID(), sheet = randomUUID()
function browserScene(mode = '') {
    return JSON.parse(execFileSync('bun', ['--no-env-file', fileURLToPath(new URL('./mac-browser-scene.ts', import.meta.url)), mode],
        { encoding: 'utf8', maxBuffer: 24_000_000 }))
}
const scene = browserScene()
const blue = randomUUID(), broken = randomUUID(), bad = randomUUID()
const files = [doc + '.metadata', doc + '.content', doc + '.pdf']
const home = await realpath(await mkdtemp(join(tmpdir(), 'weft-mac-browser-')))
const library = join(home, 'Library/Containers/com.remarkable.desktop/Data/Library/Application Support/remarkable/demo')

const safari = process.env.WEFT_MAC_BROWSER === 'webkit'
let web, startMac
const cancelledByReload = new WeakSet()
const markers = [photo, sheet, scene.name, folder, doc, note, print, blue, broken, bad, 'Sketchbook', 'Fieldwork', 'Sample%20label']

async function seed() {
    const json = (file, value) => writeFile(join(library, file), JSON.stringify(value))
    const item = (id, visibleName, parent = '', type = 'DocumentType') =>
        json(id + '.metadata', { type, visibleName, parent })
    await mkdir(join(library, broken), { recursive: true })
    await item(folder, 'Fieldwork', '', 'CollectionType')
    await item(doc, 'Sketchbook', folder)
    await item(randomUUID(), 'Sketchbook in trash', 'trash')
    // Native order puts the sparse note first. The second sheet refers to
    // the third printed page, whose center alone is green.
    await json(doc + '.content', { fileType: 'pdf', formatVersion: 2, originalPageCount: 3, cPages: { pages: [
        { id: print, idx: { value: 'bb' }, redir: { value: 2 } },
        { id: blue, idx: { value: 'cc' }, redir: { value: 1 } },
        { id: randomUUID(), idx: { value: 'ab' }, deleted: { value: 1 } },
        { id: note, idx: { value: 'aa' } },
    ] } })
    await writeFile(join(library, doc + '.pdf'), colorPagesPdf(['1 0 0', '0 0 1', '0 1 0']))
    await item(photo, 'Native photo')
    await json(photo + '.content', { fileType: 'notebook', formatVersion: 2,
        cPages: { pages: [{ id: sheet, idx: { value: 'aa' } }] } })
    await mkdir(join(library, photo, sheet), { recursive: true })
    const drawing = join(photo, sheet + '.rm'), image = join(photo, sheet, scene.name)
    await writeFile(join(library, drawing), Buffer.from(scene.base, 'base64'))
    await writeFile(join(library, image), Buffer.from(scene.png, 'base64'))
    files.push(photo + '.metadata', photo + '.content', drawing, image)
    await item(broken, 'Damaged page')
    await json(broken + '.content', { fileType: 'notebook', formatVersion: 2,
        cPages: { pages: [{ id: bad, idx: { value: 'aa' } }] } })
    await writeFile(join(library, broken, bad + '.rm'), 'incomplete drawing')
    await index(library, files)
}

async function snapshot(dir) {
    const files = new Map()
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) {
            const name = join(entry.parentPath, entry.name)
            files.set(name, await readFile(name))
        }
    }
    return files
}

async function visit(browser, readOnly, run, expected = []) {
    let session = await startMac(home, readOnly)
    const { url } = session
    const origin = new URL(url).origin
    web = session.editorOrigin
    const failures = []
    markers.push(new URL(url).hash.slice(1))
    let saves = 0
    let context
    try {
        await checkEditor(session)
        // Use Chromium's actual content bounds for the cross-origin frame.
        // Its emulated viewport includes the browser toolbar in hit testing.
        const viewport = !safari ? null : { width: 1200, height: 850 }
        context = await browser.newContext({ viewport, serviceWorkers: 'block' })
        await context.route('**/*', route => {
            const target = new URL(route.request().url())
            if (target.origin === web) {
                // WebKit routes local Blob URLs for in-memory icons and images.
                if (target.protocol === 'blob:') return route.continue()
                const request = route.request()
                const headers = request.headers()
                const values = JSON.stringify([target.href, headers])
                if (request.method() !== 'GET' || target.search || request.postData() || headers.authorization ||
                    headers.cookie || (headers.referer && new URL(headers.referer).origin !== web) ||
                    markers.some(marker => values.includes(marker)) ||
                    !/^\/(?:mac-editor$|assets\/|fonts\/|translations\/|weft_revisions_bg\.wasm$)/.test(target.pathname)) {
                    failures.push('Unexpected editor request ' + target.pathname + ' from ' + (headers.referer || '-'))
                    return route.abort()
                }
                return route.continue()
            }
            if (target.origin !== origin) {
                failures.push('External request to ' + target.origin)
                return route.abort()
            }
            if (target.pathname === '/api/send' || target.pathname === '/api/archive') {
                failures.push('Unexpected desktop action')
                return route.abort()
            }
            return route.continue()
        })
        // A test that holds a write registers a page route which runs
        // before context.route. Count each request at the browser instead.
        context.on('request', request => {
            if (/weft-local-timing|weft-mac-timings\.json|"stages":/.test(
                [request.url(), JSON.stringify(request.headers()), request.postData()].join(' ')))
                failures.push('Timing data left the browser')
            if (request.url() === origin + '/api/save') saves++
            if (request.url() === origin + '/api/copy') {
                assert.equal(run, recoverPhotoDraft)
                assert.equal(request.postDataJSON().confirm, 'copy-strokes')
                saves++
            }
        })
        context.on('response', response => {
            if (response.status() >= 400) failures.push([response.status(), new URL(response.url()).pathname])
        })
        const loaded = new Set()
        context.on('requestfinished', request => {
            if (request.method() === 'GET' && request.url().startsWith(web + '/')) loaded.add(request.url())
        })
        context.on('requestfailed', request => {
            const target = new URL(request.url())
            // The parent detaches the reloaded frame while it fetches the
            // same files again. A first load must always succeed.
            if (cancelledByReload.has(request) && loaded.has(request.url()) &&
                /abort|cancel/i.test(request.failure()?.errorText ?? '')) return
            failures.push(['failed', target.pathname, ...(target.origin === web ? [request.failure()?.errorText] : [])])
        })
        context.setDefaultTimeout(15_000)
        context.on('page', page => {
            page.on('pageerror', error => { console.error(error.message); failures.push(error.message) })
            page.on('console', message => {
                if (message.type() === 'error' && /Content Security Policy/i.test(message.text()))
                    failures.push('Blocked by Content Security Policy')
            })
        })
        const page = await context.newPage()
        // Keep the live desktop pickup and draft-write scenario running
        // through a denied diagnostics database on the host origin.
        if (run === desktopPickup) await page.addInitScript(() => {
            if (window !== parent) return
            const open = IDBFactory.prototype.open
            IDBFactory.prototype.open = function (...args) {
                if (args[0] === 'weft-local-timing') throw new DOMException('Denied', 'SecurityError')
                return open.apply(this, args)
            }
        })
        await page.goto(url)
        await expect(page).toHaveTitle('Try Weft for macOS')
        await expect(page.getByRole('button', { name: /Fieldwork/ })).toBeVisible()
        const device = page.locator('.mac-device')
        const mark = device.getByRole('img', { name: 'Weft' })
        await expect(mark).toHaveAttribute('src', '/icons/weft-192.png')
        await expect(mark).toBeVisible()
        await mark.evaluate(img => img.decode())
        assert(await device.evaluate(el => {
            const children = Array.from(el.children, item => item.getBoundingClientRect())
            const centers = children.map(rect => rect.top + rect.height / 2)
            return Math.max(...centers) - Math.min(...centers) <= 1
        }), 'The Weft mark should line up with the words around it')
        const brand = await device.evaluate(el =>
            Array.from(el.childNodes, node => node.alt ?? node.textContent).join('').trim())
        assert.equal(brand, 'Try Weft for macOS' + (readOnly ? ' · Read only' : ''))
        if (viewport) await page.setViewportSize({ width: 320, height: 700 })
        await expect(mark).toBeInViewport()
        const refresh = page.getByRole('button', { name: 'Refresh', exact: true })
        await expect(refresh).toBeInViewport()
        assert(await page.locator('.mac-head').evaluate(el => el.scrollWidth <= el.clientWidth))
        if (safari) await page.getByRole('button', { name: 'How to sync' }).focus()
        else await page.keyboard.press('Tab')
        await expect(page.getByRole('button', { name: 'How to sync' })).toBeFocused()
        await page.keyboard.press('Enter')
        const help = page.getByRole('dialog', { name: 'Sync with reMarkable' })
        await expect(help).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(help).toBeHidden()
        if (!safari) {
            await page.keyboard.press('Tab')
            await expect(refresh).toBeFocused()
        }
        if (viewport) await page.setViewportSize(viewport)
        assert(!new URL(page.url()).hash, 'The launch fragment should be cleared')
        async function restart() {
            await page.goto('about:blank')
            // A parallel launch must never send a user to the active server.
            const parallel = await startMac(home, readOnly)
            try { assert.notEqual(new URL(parallel.url).origin, origin) }
            finally { await parallel.stop() }
            await session.stop()
            session = await startMac(home, readOnly)
            web = session.editorOrigin
            assert.equal(new URL(session.url).origin, origin)
            assert.notEqual(session.url, url)
            const stale = await fetch(origin + '/api/profiles', {
                method: 'POST', body: '{}', headers: {
                    origin, authorization: 'Bearer ' + new URL(url).hash.slice(1), 'content-type': 'application/json',
                },
            })
            assert.equal(stale.status, 403)
            markers.push(new URL(session.url).hash.slice(1))
            await page.goto(session.url)
        }
        await run(page, url, restart)
        assert.deepEqual(failures, expected)
        if (run === recoverPhotoDraft) assert.equal(saves, 1)
        else assert.equal(saves > 0, !readOnly && run !== reviewLegacyDraft && run !== incompletePages)
    } finally {
        try { await context?.close() }
        finally { await session.stop() }
    }
}

const button = (page, name) => page.getByRole('button', { name })
const picker = page => page.getByRole('combobox', { name: 'Page' })
const editor = page => page.frameLocator('.mac-canvas:not([inert]) iframe[title="Weft page editor"]')
const canvas = page => editor(page).locator('.tl-canvas')
const column = page => editor(page).locator('[data-shape-type="device-text"]')
const label = page => editor(page).locator('[data-shape-type="text"]')

async function reloadEditor(page) {
    // Track only the requests started by this forced reload. Across a
    // process swap Chromium can report a new Frame for the same element.
    function track(request) {
        const url = new URL(request.url())
        if (url.origin !== web || url.protocol !== 'http:' || request.method() !== 'GET') return
        if (url.pathname === '/mac-editor' || ['script', 'stylesheet', 'font', 'image'].includes(request.resourceType()))
            cancelledByReload.add(request)
    }
    page.on('request', track)
    try {
        await page.locator('iframe[title="Weft page editor"]').evaluate(element => {
            element.src = element.src
        })
        await expect(page.getByText('Editor disconnected.', { exact: false })).toBeVisible({ timeout: 4_000 })
        await expect(page.locator('iframe[title="Weft page editor"]')).toHaveCount(0)
    } finally {
        page.off('request', track)
    }
}

async function stroke(page, y = 310) {
    await page.mouse.move(520, y)
    await page.mouse.down()
    await page.mouse.move(630, y + 55, { steps: 10 })
    await page.mouse.up()
}

async function openBook(page) {
    await button(page, /Fieldwork/).click()
    await expect(page.getByRole('heading', { name: 'Fieldwork' })).toBeVisible()
    await button(page, /Sketchbook/).click()
}

async function localTimings(page) {
    await button(page, 'Timings').click()
    const dialog = page.getByRole('dialog', { name: 'Local timings' })
    await expect(dialog.getByRole('status')).toBeVisible()
    return dialog
}

async function timingRows(page) {
    const dialog = await localTimings(page)
    const [file] = await Promise.all([page.waitForEvent('download'), button(dialog, 'Download JSON').click()])
    assert.equal(file.suggestedFilename(), 'weft-mac-timings.json')
    const raw = await readFile(await file.path(), 'utf8')
    assert(![...markers, 'Sample column', 'Sample label'].some(marker => raw.includes(marker)))
    const saved = JSON.parse(raw)
    assert.deepEqual(saved, { version: 1, unit: 'ms', rows: saved.rows.map(checkedTiming) })
    await button(dialog, 'Done').click()
    return saved.rows
}

async function printed(page, id, color) {
    await expect(picker(page)).toHaveValue(id)
    await expect(canvas(page)).toBeVisible()
    const underlay = editor(page).getByTestId('pdf-underlay')
    await expect(underlay).toBeVisible()
    await checkPatternFills(page)
    const rgb = await underlay.evaluate(async image => {
        await image.decode()
        const ctx = new OffscreenCanvas(1, 1).getContext('2d')
        ctx.drawImage(image, image.naturalWidth / 2, image.naturalHeight / 2, 1, 1, 0, 0, 1, 1)
        return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3)
    })
    assert(rgb.every((value, i) => Math.abs(value - color[i] * 255) < 15), 'Wrong printed sheet')
}

async function edit(page) {
    await openBook(page)
    await expect(canvas(page)).toBeVisible()
    await expect(picker(page)).toHaveValue(note)
    await expect(picker(page).locator('option')).toHaveText(['1 of 3', '2 of 3', '3 of 3'])
    await expect(editor(page).getByTestId('pdf-underlay')).toHaveCount(0)
    await checkPatternFills(page)
    await editor(page).getByTestId('tools.draw').click()
    await stroke(page)
    await editor(page).getByTestId('tools.text').click()
    await canvas(page).click({ position: { x: 450, y: 410 } })
    await expect(editor(page).locator('.ProseMirror:focus')).toBeVisible()
    await page.keyboard.type('Sample label')
    await page.keyboard.press('Escape')
    await editor(page).getByTestId('tools.device-text').click()
    await expect(column(page).locator('.ProseMirror')).toBeFocused()
    await page.keyboard.type('Sample column')

    // Navigate directly out of the active text edit to exercise the save barrier.
    await button(page, 'Next page').click()
    await printed(page, print, [0, 1, 0])
    await picker(page).selectOption(note)
    await expect(label(page)).toHaveText('Sample label')
    await expect(column(page)).toHaveText('Sample column')
    await expect(button(page, 'Send page')).toBeEnabled()
    await button(page, 'Refresh page').click({ trial: true })
    await button(page, 'Send page').click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('Check sync')
    const manage = dialog.getByRole('checkbox', { name: /Quit reMarkable/ })
    await expect(manage).toBeChecked()
    await manage.uncheck()
    await expect(dialog).toContainText('⌘Q')
    await expect(dialog.getByRole('button', { name: 'Send page' })).toBeVisible()
    await checkPatternFills(page)
    await button(page, 'Cancel').click()
    await button(page, 'Back to library').click()
    await button(page, 'Back to parent folder').click()
    await button(page, /Damaged page/).click()
    await expect(page.getByRole('alert')).toHaveText(/\S/)
    await expect(editor(page).locator('.tl-canvas')).toHaveCount(0)
    await button(page, 'Back to library').click()
    await expect(button(page, /Fieldwork/)).toBeVisible()
    const rows = await timingRows(page)
    assert(rows.some(row => row.kind === 'macOpen' && row.result === 'ready' &&
        row.stages.at(-1)[0] === 'openEditor' && row.stages.some(([name]) => name === 'preparePage')))
    assert(rows.some(row => row.kind === 'macOpen' && row.result === 'failed'))
    assert(rows.some(row => row.result === 'saved' && row.stages.at(-1)[0] === 'rebind' &&
        row.stages.some(([name]) => name === 'writeDraft')))
    assert(!rows.some(row => row.kind === 'macSend'), 'Cancelling the confirmation cannot count as sending')
}

async function reopen(page) {
    await page.getByLabel('Search library').fill('sketchbook')
    await expect(button(page, /Sketchbook/)).toHaveCount(1)
    await button(page, /Sketchbook/).click()
    await expect(canvas(page)).toBeVisible()
    await expect(column(page)).toHaveText('Sample column')
    await expect(label(page)).toHaveText('Sample label')
    await expect(page.locator('.mac-badge')).toHaveText('Read only')
    await expect(editor(page).getByTestId('tools.draw')).toHaveCount(0)
    await expect(button(page, 'Send page')).toHaveCount(0)
    await canvas(page).click({ position: { x: 500, y: 250 } })
    await page.keyboard.press('d')
    await stroke(page)
    await checkPatternFills(page)
    await button(page, 'Back to library').click()
    await expect(button(page, /Sketchbook/)).toBeVisible()
    const rows = await timingRows(page)
    assert(rows.length && rows.every(row => row.kind === 'macOpen'), 'Read-only views cannot report draft writes')
}

async function download(page, name) {
    const [file] = await Promise.all([page.waitForEvent('download'), button(page, name).click()])
    assert.match(file.suggestedFilename(), /\.rm$/)
    return (await readFile(await file.path())).toString('base64')
}

// Reproduce the demo from the local CLI. Move the notebook, select a pen,
// and append to the desktop page before the new index has reached disk.
// Keep writing into the pending Mac draft, then load both edits together.
async function desktopPickup(page, _url, restart) {
    const timings = await localTimings(page)
    await expect(timings).toContainText('Timing history is unavailable.')
    await button(timings, 'Done').click()
    const path = join(library, photo, sheet + '.rm')
    const content = join(library, photo + '.content'), meta = join(library, photo + '.metadata')
    const layout = JSON.parse(await readFile(content, 'utf8'))
    const old = new Date(Date.now() - 87 * 86400000)
    for (const file of [content, meta]) await utimes(file, old, old)
    await index(library, files)
    layout.extraMetadata = { LastPen: 'Ballpointv2' }
    layout.tags = [{ name: 'Demo', timestamp: 100 }]
    const bytes = Buffer.from(scene.remote, 'base64')
    await writeFile(meta, JSON.stringify({ ...JSON.parse(await readFile(meta, 'utf8')), parent: folder }))
    await writeFile(content, JSON.stringify(layout))
    // Returning from reMarkable should refresh the active library without
    // requiring a button press, even though the new page index is pending.
    await expect(button(page, /Native photo/)).toBeVisible()
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(button(page, /Native photo/)).toHaveCount(0)
    const open = async () => {
        await button(page, /Fieldwork/).click()
        await button(page, /Native photo/).click()
        await expect(label(page)).toHaveText('I')
        await expect(editor(page).getByTestId('tools.draw')).toBeVisible()
        await expect(editor(page).locator('[data-shape-type="image"] img').first()).toBeVisible()
        await expect(page.getByText('Two copies')).toHaveCount(0)
    }
    await open()
    // The drawing and its photo are still exactly the original. Filing
    // and tool changes alone must not block a send or imply delivery.
    await expect(button(page, 'Send page')).toBeEnabled()
    await expect(page.getByText('Draft on this Mac', { exact: true })).toBeVisible()
    await expect(page.getByText(/Weft can’t verify this page/)).toHaveCount(0)
    await writeFile(path, bytes)
    await button(page, 'Refresh page').click()
    await expect(label(page)).toHaveText('I')
    await expect(button(page, 'Send page')).toBeDisabled()
    await expect(page.getByText(/Weft can’t verify this page/)).toBeVisible()
    await editor(page).getByTestId('tools.draw').click()
    const [saved] = await Promise.all([page.waitForResponse('**/api/save'), stroke(page, 540)])
    assert.equal(saved.status(), 200)
    const pending = Buffer.from(saved.request().postDataJSON().ink, 'base64')
    assert.deepEqual(await readFile(path), bytes)
    await index(library, files)
    await restart()
    await open()
    await expect(button(page, 'Send page')).toBeEnabled()
    const joined = Buffer.from(await download(page, 'Download draft'), 'base64')
    assert.deepEqual(Array.from(desktop_differences(joined, pending)), [1, 0])
    assert.deepEqual(Array.from(desktop_differences(joined, bytes)), [39, 0])
    assert(desktop_edit(bytes, joined))
    assert.deepEqual(await readFile(path), bytes)
}

// A legacy draft from before the companion stored a page ancestor.
// Copying is a local edit on the reviewed paper, never an automatic send.
const recoveredPage = join(home, 'Library/Application Support/Weft/Mac',
    createHash('sha256').update(library).digest('hex'), photo, sheet)
async function recoverPhotoDraft(page, _url, restart) {
    const dir = recoveredPage
    async function visibleEdit() {
        const text = label(page)
        await expect(text).toHaveText('Hello')
        await checkPatternFills(page)
        // A culled shape has a DOM node too. The actual glyphs must be on
        // screen and outside the floating toolbars without a pan or zoom.
        await expect.poll(() => text.evaluate(shape => {
            const range = document.createRange()
            range.selectNodeContents(shape)
            const bounds = range.getBoundingClientRect()
            const x = bounds.left + bounds.width / 2, y = bounds.top + bounds.height / 2
            const hit = document.elementFromPoint(x, y)
            return bounds.width > 1 && bounds.height > 1 && bounds.y >= 0 && bounds.bottom <= innerHeight &&
                !!hit && !hit.closest('button, [role="toolbar"], .tlui-toolbar')
        })).toBe(true)
    }
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'draft.json')
    const legacy = Buffer.from(JSON.stringify({ base: 'f'.repeat(64), ink: scene.revised.next, overlay: scene.revised.overlay }))
    await writeFile(path, legacy)
    await button(page, /Native photo/).click()
    await expect(page.getByText('Unsent Mac draft')).toBeVisible()
    await visibleEdit()
    await expect(page.getByText(/16 strokes only in the draft/)).toBeVisible()
    await expect(page.getByText(/View the desktop copy to combine the drawings/)).toBeVisible()
    await expect(button(page, 'Copy draft strokes')).toHaveCount(0)
    await button(page, 'View desktop copy').click()
    await expect(label(page)).toHaveCount(0)
    // The desktop comparison opens at the same location far below
    // the photo. Fit all to inspect the top of the page as well.
    await canvas(page).click({ position: { x: 250, y: 160 } })
    await page.keyboard.press('Shift+1')
    await expect(editor(page).locator('[data-shape-type="image"] img').first()).toBeVisible()
    await checkPatternFills(page)
    await button(page, 'View Mac draft').click()
    await visibleEdit()
    await button(page, 'View desktop copy').click()
    await button(page, 'Copy draft strokes').click()
    await expect(page.getByRole('dialog')).toContainText('copy 16 strokes')
    await checkPatternFills(page)
    await button(page, 'Cancel').click()
    assert.deepEqual(await readFile(path), legacy)
    await button(page, 'Copy draft strokes').click()
    await button(page, 'Create local draft').click()
    await expect(button(page, 'Send page')).toBeEnabled()
    await visibleEdit()
    await restart()
    await button(page, /Native photo/).click()
    await visibleEdit()
    await expect(editor(page).getByTestId('tools.draw')).toBeVisible()
    assert.equal(await download(page, 'Download draft'), scene.revised.next)
    assert.deepEqual(await readFile(join(library, photo, sheet + '.rm')), Buffer.from(scene.base, 'base64'))
    assert([...(await snapshot(dir)).values()].some(data => data.equals(legacy)))

    const desktop = Buffer.from(scene.base, 'base64')
    const revived = Buffer.from(scene.revised.next, 'base64')
    // Confirm through the browser. Model only the OS exchange in this
    // scratch library. A page test must never control the real desktop.
    const archive = randomUUID(), name = join(photo, sheet + '.rm')
    await page.route('**/api/send', async route => {
        const request = route.request().postDataJSON()
        const hash = data => createHash('sha256').update(data).digest('hex')
        assert.equal(request.confirm, 'send-and-open')
        assert.equal(request.doc, photo)
        assert.equal(request.page, sheet)
        assert.equal(request.version, hash(await readFile(path)))
        await mkdir(join(dir, archive))
        await rename(join(library, name), join(dir, archive, 'exchange.rm'))
        await writeFile(join(library, name), revived)
        await writeFile(join(dir, 'handoff.json'), JSON.stringify({
            version: request.version, previous: hash(desktop), outcome: 'installed', archive,
        }))
        await route.fulfill({ json: { opened: true } })
    }, { times: 1 })
    if (!safari) await page.clock.install()
    let pickups = 0
    const count = req => { if (req.url().endsWith('/api/pickup')) pickups++ }
    if (!safari) page.on('request', count)
    await button(page, 'Send page').click()
    await button(page.getByRole('dialog'), 'Send and open reMarkable').click()
    await expect(page.getByText('Waiting for reMarkable', { exact: true })).toBeVisible()
    await expect(page.getByText(/Page sent to the desktop library/)).toBeVisible()
    await expect(button(page, 'Refresh page')).toBeEnabled()
    await checkPatternFills(page)
    await editor(page).getByTestId('tools.draw').click()
    const frame = await page.locator('iframe[title="Weft page editor"]').elementHandle()
    const seen = page.getByText('Seen by reMarkable', { exact: true })
    if (!safari) {
        // Exhaust the bounded retries before the desktop finishes Check sync.
        while (pickups < 7) {
            const reply = page.waitForResponse('**/api/pickup')
            await page.clock.fastForward(21_000)
            await (await reply).finished()
            await page.evaluate(() => new Promise(requestAnimationFrame))
        }
        assert(await frame.evaluate(el => document.activeElement === el))
        // A frame cannot grant itself a new retry budget by sending focus hints.
        await (await frame.contentFrame()).evaluate(() => {
            window.dispatchEvent(new Event('blur'))
            window.dispatchEvent(new Event('focus'))
        })
        await page.clock.fastForward(21_000)
        await page.evaluate(() => new Promise(requestAnimationFrame))
        // Playwright normally keeps every tab focused, including the background one.
        const tab = await page.context().newCDPSession(page)
        await tab.send('Emulation.setFocusEmulationEnabled', { enabled: false })
        const other = await page.context().newPage()
        try {
            const peer = await page.context().newCDPSession(other)
            await peer.send('Emulation.setFocusEmulationEnabled', { enabled: false })
            await other.bringToFront()
            await page.waitForFunction(() => !document.hasFocus())
            assert.equal(pickups, 7)
            await index(library, files)
            await page.bringToFront()
            await expect(seen).toBeVisible({ timeout: 4000 })
            await other.bringToFront()
            await page.waitForFunction(() => !document.hasFocus())
            await page.bringToFront()
            await page.waitForFunction(() => document.hasFocus())
            await page.clock.fastForward(21_000)
            assert.equal(pickups, 8)
        } finally {
            page.off('request', count)
            await other.close()
            await tab.detach()
        }
    } else await index(library, files)
    await expect(seen).toBeVisible()
    assert(await frame.evaluate(el => el.isConnected), 'Receiving a receipt must not remount an editable canvas')
    await expect(label(page)).toHaveText('Hello')

    // A page that reMarkable is still writing must stay read-only.
    const tree = await index(library, files)
    tree.writeUInt32BE(2, tree.indexOf(name) + name.length + 44)
    await writeFile(join(library, '.tree'), tree)
    await button(page, 'Refresh page').click()
    await expect(page.getByText('Updating in reMarkable', { exact: true })).toBeVisible()
    await expect(button(page, 'Send page')).toHaveCount(0)
    await expect(page.getByText('Two copies')).toHaveCount(0)

    // Let the first index check hit a real desktop lock. The draft must
    // stay visible and the next check must pick up the unlocked page.
    await expect(button(page, 'Refresh page')).toBeEnabled()
    await checkPatternFills(page)
    const lock = join(library, photo + '.lock')
    const busy = page.waitForResponse(response => response.url().endsWith('/api/page') && response.status() === 409)
    await writeFile(lock, '', { flag: 'wx' })
    try {
        const response = await busy
        assert.match((await response.json()).error, /busy/)
        await expect(page.getByText('Updating in reMarkable', { exact: true })).toBeVisible()
        await expect(label(page)).toHaveText('Hello')
        await expect(editor(page).getByTestId('tools.draw')).toHaveCount(0)
        await expect(button(page, 'Send page')).toHaveCount(0)
    } finally { await unlink(lock) }
    await index(library, files)
    await expect(page.getByText('Seen by reMarkable', { exact: true })).toBeVisible()
    await expect(label(page)).toHaveText('Hello')
    await expect(editor(page).getByTestId('tools.draw')).toBeVisible()
    assert.deepEqual(await readFile(join(library, name)), revived)
    await rename(join(dir, archive, 'exchange.rm'), join(library, name))
    await index(library, files)
    await button(page, 'Back to library').click()
    const sends = (await timingRows(page)).filter(row => row.kind === 'macSend')
    assert.deepEqual(sends.map(row => row.result), ['waiting'], 'Launching the desktop app cannot prove pickup')
    assert.deepEqual(sends[0].stages.map(([stage]) => stage), ['localQueue', 'sendDraft', 'refresh'])
}

// The first page this browser opens has native ink and a photo plus a
// previously saved label. The editor receives the page but cannot read
// the local library, access the parent document or call its API.
async function photoDraft(page, url, restart) {
    const { origin, hash } = new URL(url)
    async function call(action, body = {}) {
        const response = await fetch(origin + '/api/' + action, {
            method: 'POST', body: JSON.stringify(body),
            headers: { origin, authorization: 'Bearer ' + hash.slice(1), 'content-type': 'application/json' },
        })
        assert.equal(response.status, 200)
        return response.json()
    }
    const address = { doc: photo, page: sheet, profile: (await call('profiles')).ids[0] }
    const { base, version, state } = await call('page', address)
    assert.equal(state, 'original')
    await call('save', { ...address, base, version, ink: scene.next, overlay: scene.overlay })
    // Hold the file until the placement mounts. The SDK debounces changes
    // to an existing image by 32 ticks, even if it was just a placeholder.
    let placeholder
    await page.route(origin + '/api/asset', async route => {
        const frame = page.frameLocator('.mac-canvas iframe')
        placeholder = await frame.locator('[data-shape-type="image"]').evaluate(shape =>
            !!shape.querySelector('.tl-image-container'))
        await route.continue()
    }, { times: 1 })
    async function open() {
        await button(page, /Native photo/).click()
        await expect(label(page)).toHaveText('I')
        await expect(editor(page).getByTestId('editor-root')).toHaveCSS('position', 'absolute')
        await expect.poll(() => editor(page).locator('[data-shape-type="image"] img').first().evaluate(async image => {
            await image.decode()
            const ctx = new OffscreenCanvas(1, 1).getContext('2d')
            ctx.drawImage(image, 0, 0, 1, 1)
            return [...ctx.getImageData(0, 0, 1, 1).data]
        })).toEqual([255, 0, 0, 255])
        assert.equal(await canvas(page).evaluate(() => {
            try { return window.parent.document.title } catch (e) { return e.name }
        }), 'SecurityError')
    }
    await open()
    assert.equal(placeholder, false, 'The first SDK image should be the real photo')
    assert.equal(await download(page, 'Download draft'), scene.next)
    await editor(page).getByTestId('tools.draw').click()
    const [saved] = await Promise.all([page.waitForResponse('**/api/save'), stroke(page)])
    assert.equal(saved.status(), 200)
    const { ink } = saved.request().postDataJSON()
    assert.notEqual(ink, scene.next)
    assert(desktop_edit(Buffer.from(scene.next, 'base64'), Buffer.from(ink, 'base64')))
    await restart()
    await open()
    assert.equal(await download(page, 'Download draft'), ink)
    await expect(button(page, 'Send page')).toBeEnabled()
}

// The editor opens in a fresh browser with no previous downloads or
// worker. Every request outside the two loopback origins fails the test.
async function offline(page, _url, restart) {
    await openBook(page)
    await expect(label(page)).toHaveText('Sample label')
    assert.equal(await canvas(page).evaluate(() => !!navigator.serviceWorker?.controller), false)
    assert.equal(await canvas(page).evaluate(async () => typeof indexedDB.databases === 'function' &&
        (await indexedDB.databases()).some(db => db.name === 'weft-local-timing')), false)
    await checkPatternFills(page)
    await button(page, 'Back to library').click()
    const control = await localTimings(page)
    await button(control, 'Pause recording').click()
    await expect(button(control, 'Resume recording')).toBeVisible()
    page.once('dialog', dialog => dialog.accept())
    await button(control, 'Clear history').click()
    await expect(control).toContainText('No timings recorded yet.')
    await button(control, 'Done').click()
    await restart()
    await openBook(page)
    await expect(label(page)).toHaveText('Sample label')
    await checkPatternFills(page)
    await editor(page).getByTestId('tools.draw').click()
    const [saved] = await Promise.all([page.waitForResponse('**/api/save'), stroke(page, 525)])
    assert.equal(saved.status(), 200)
    await button(page, 'Next page').click()
    await printed(page, print, [0, 1, 0])
    await picker(page).selectOption(note)
    await expect(label(page)).toHaveText('Sample label')
    const bytes = saved.request().postDataJSON().ink
    assert.equal(await download(page, 'Download draft'), bytes)
    await button(page, 'Back to library').click()
    const after = await localTimings(page)
    await expect(after).toContainText('No timings recorded yet.')
    await button(after, 'Resume recording').click()
    await expect(button(after, 'Pause recording')).toBeVisible()
    await button(after, 'Done').click()
    // Kill both loopback listeners. The next editor has a new origin and
    // must reconstruct the saved drawing and its editable label from disk.
    await restart()
    await openBook(page)
    await expect(label(page)).toHaveText('Sample label')
    assert.equal(await download(page, 'Download draft'), bytes)
    // Reloading only the embedded document destroys its private port.
    // The parent must disable handoff, then reopen the local draft.
    await checkPatternFills(page)
    await reloadEditor(page)
    await expect(button(page, 'Send page')).toBeDisabled()
    // A broken local installation can serve HTML without ever starting
    // the editor. Report it promptly and keep the saved page recoverable.
    await page.route(web + '/mac-editor', route => route.fulfill({
        contentType: 'text/html', body: '<!doctype html><title>Missing script</title>',
    }), { times: 1 })
    await button(page, 'Refresh page').click()
    await expect(page.getByText(/The local editor did not open/)).toBeVisible({ timeout: 8000 })
    await expect(button(page, 'Send page')).toBeDisabled()
    assert.equal(await download(page, 'Download draft'), bytes)
    await button(page, 'Refresh page').click()
    await expect(label(page)).toHaveText('Sample label')
    await expect(button(page, 'Send page')).toBeEnabled()
    assert.equal(await download(page, 'Download draft'), bytes)
    await button(page, 'Back to library').click()
    const rows = await timingRows(page)
    assert(rows.some(row => row.kind === 'macOpen' && row.result === 'failed' && row.stages.at(-1)[0] === 'openEditor'))
    assert(rows.some(row => row.kind === 'macOpen' && row.result === 'ready'))
}

// A reload can destroy the editor's MessagePort between pen-up and the
// local write. Block the request before the server sees a single byte.
async function interrupted(page) {
    await openBook(page)
    await expect(label(page)).toHaveText('Sample label')
    for (const reject of [false, true]) {
        await checkPatternFills(page)
        const hold = Promise.withResolvers()
        await page.route('**/api/save', async route => {
            await hold.promise
            if (reject) await route.abort()
            else await route.continue()
        }, { times: 1 })
        await editor(page).getByTestId('tools.draw').click()
        let ink
        try {
            const [request] = await Promise.all([
                page.waitForRequest('**/api/save'), stroke(page, reject ? 380 : 400),
            ])
            ink = request.postDataJSON().ink
            await reloadEditor(page)
            for (const name of ['Refresh page', 'Next page', 'Back to library', 'Send page'])
                await expect(button(page, name)).toBeDisabled()
        } finally {
            hold.resolve()
        }
        if (reject) {
            await expect(button(page, 'Download unsaved drawing')).toBeVisible()
            assert.equal(await download(page, 'Download unsaved drawing'), ink)
            await expect(button(page, 'Refresh page')).toBeDisabled()
            await button(page, 'Reload saved page').click()
            await button(page, 'Discard my changes').click()
        } else {
            await button(page, 'Refresh page').click()
        }
        await expect(label(page)).toHaveText('Sample label')
        await expect(button(page, 'Send page')).toBeEnabled()
        assert.equal((await download(page, 'Download draft')) === ink, !reject)
    }
    // Never contact a desktop app. Decline only this handoff at the local endpoint.
    await page.route('**/api/send', route => route.fulfill({ status: 409, json: { error: 'Handoff declined.' } }), { times: 1 })
    await button(page, 'Send page').click()
    await button(page.getByRole('dialog'), 'Send and open reMarkable').click()
    await expect(page.getByRole('alert')).toHaveText('Handoff declined.')
    await button(page, 'Back to library').click()
    const rows = await timingRows(page)
    assert.deepEqual(rows.filter(row => row.kind === 'macSave').map(row => row.result).sort(), ['failed', 'saved'])
    assert.deepEqual(rows.filter(row => row.kind === 'macSend').map(row => row.result), ['failed'])
}

async function recoverSave(page, url) {
    await openBook(page)
    await expect(canvas(page)).toBeVisible()
    await editor(page).getByTestId('tools.draw').click()
    // Lose the reply after the real server has committed. Check what the
    // tab recovered and which parent its next edit actually uses.
    let committed
    await page.route(new URL('/api/save', url).href, async route => {
        const response = await route.fetch({ maxRedirects: 0 })
        committed = await response.json()
        await route.abort()
    }, { times: 1 })
    const [lost] = await Promise.all([
        page.waitForEvent('requestfailed', req => req.url().endsWith('/api/save')), stroke(page, 440),
    ])
    const attempted = lost.postDataJSON()
    assert(committed.version)
    await expect(button(page, 'Send page')).toBeEnabled()
    await expect(page.getByRole('alert')).toHaveCount(0)
    assert(await download(page, 'Download draft') === attempted.ink, 'Dropped reply left a stale drawing')

    // Both tabs now have the same saved parent. Only the first writer can
    // replace it. The second must still be able to recover its exact drawing.
    const peer = await page.context().newPage()
    await peer.goto(url)
    await openBook(peer)
    await expect(canvas(peer)).toBeVisible()
    await page.bringToFront()
    await editor(page).getByTestId('tools.draw').click()
    const [accepted] = await Promise.all([page.waitForResponse('**/api/save'), stroke(page, 500)])
    assert.equal(accepted.status(), 200)
    const saved = accepted.request().postDataJSON()
    assert.equal(saved.version, committed.version)
    await peer.bringToFront()
    await editor(peer).getByTestId('tools.draw').click()
    const [stale] = await Promise.all([peer.waitForResponse('**/api/save'), stroke(peer, 560)])
    assert.equal(stale.status(), 409)
    const unsaved = stale.request().postDataJSON()
    assert.equal(unsaved.version, saved.version)
    assert(unsaved.ink !== saved.ink && unsaved.ink !== attempted.ink)
    await expect(button(peer, 'Download unsaved drawing')).toBeVisible()
    await expect(button(peer, 'Send page').and(peer.locator('button:enabled'))).toHaveCount(0)
    assert(await download(peer, 'Download unsaved drawing') === unsaved.ink, 'The rejected drawing was lost')
    const [file] = await Promise.all([peer.waitForEvent('download'), button(peer, 'Download recovery file').click()])
    assert.equal(file.suggestedFilename(), note + '.weft-draft.json')
    const recovered = JSON.parse(await readFile(await file.path(), 'utf8'))
    const { profile, ...proposal } = unsaved
    assert.deepEqual(recovered, { format: 'weft-mac-recovery/1', ...proposal })
    assert.equal(JSON.parse(Buffer.from(recovered.overlay, 'base64')).shapes.some(shape => shape.kind === 'text'), true)
    await button(peer, 'Reload saved page').click()
    await button(peer, 'Cancel').click()
    await button(peer, 'Reload saved page').click()
    await button(peer, 'Discard my changes').click()
    await expect(button(peer, 'Download unsaved drawing')).toHaveCount(0)
    await expect(button(peer, 'Send page')).toBeEnabled()
    await expect(label(peer)).toHaveText('Sample label')
    await expect(column(peer)).toHaveText('Sample column')
    assert(await download(peer, 'Download draft') === saved.ink, 'Reload missed the other tab’s draft')
    await checkRecoveredLabel(peer, url, profile, recovered)
    await peer.close()
}

// Exercise the export against the identical original in this disposable
// account. Preserve the winning draft exactly, including its generation.
async function checkRecoveredLabel(page, url, profile, recovered) {
    const dir = join(home, 'Library/Application Support/Weft/Mac')
    const path = join(dir, (await readdir(dir, { recursive: true })).find(name => name.endsWith(join(doc, note, 'draft.json'))))
    const winner = await readFile(path)
    const { origin, hash } = new URL(url)
    const address = { profile, doc: recovered.doc, page: recovered.page }
    async function call(action, body) {
        const response = await fetch(origin + '/api/' + action, {
            method: 'POST', body: JSON.stringify({ ...address, ...body }),
            headers: { origin, authorization: 'Bearer ' + hash.slice(1), 'content-type': 'application/json' },
        })
        assert.equal(response.status, 200)
        return response.json()
    }
    try {
        await rename(path, path + '.winner')
        const original = await call('page')
        assert.equal(original.base, recovered.base)
        assert.equal(original.version, '')
        await call('save', { base: recovered.base, version: '', ink: recovered.ink, overlay: recovered.overlay })
        const reloaded = page.waitForResponse('**/api/page')
        await button(page, 'Refresh page').click()
        await reloaded
        await expect(label(page)).toHaveText('Sample label')
        assert.equal(await download(page, 'Download draft'), recovered.ink)
        await editor(page).getByTestId('tools.select').click()
        const box = await label(page).boundingBox()
        await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2)
        await expect(editor(page).locator('.ProseMirror:focus')).toBeVisible()
        await page.keyboard.press('ControlOrMeta+a')
        const saved = page.waitForResponse('**/api/save')
        await page.keyboard.type('Recovered label')
        await page.keyboard.press('Escape')
        assert.equal((await saved).status(), 200)
        await button(page, 'Refresh page').click()
        await expect(label(page)).toHaveText('Recovered label')
        const restored = await call('page')
        assert.notEqual(restored.overlay, recovered.overlay)
        assert.match(Buffer.from(restored.overlay, 'base64').toString(), /Recovered label/)
    } finally {
        await rename(path + '.winner', path)
        assert.deepEqual(await readFile(path), winner)
    }
}

// A label or status can paint before the editor finishes generating
// its hatch fills. Decode the local Blob images before replacing the
// frame so a real image failure still fails the test.
async function checkPatternFills(page) {
    const count = await editor(page).getByTestId('ready-pattern-fill-defs').evaluate(async group => {
        const tiles = Array.from(group.querySelectorAll('pattern image'))
        await Promise.all(tiles.map(image => image.decode()))
        return tiles.length
    })
    assert(count > 0, 'The editor should render its pattern tiles')
}

// A desktop preview can mount without its photo or PDF. It can also
// become stale while the user considers the confirmation dialog.
async function reviewDesktop(page, asset, warning) {
    const keep = button(page, 'Keep desktop copy')
    await page.route('**/api/asset', route => route.abort(), { times: 1 })
    await button(page, 'View desktop copy').click()
    await expect(page.getByRole('alert')).toContainText(warning)
    await expect(button(page, 'Refresh page')).toBeEnabled()
    await expect(keep).toBeDisabled()
    await checkPatternFills(page)
    await button(page, 'View Mac draft').click()
    await expect(label(page)).toBeVisible()
    await checkPatternFills(page)
    await button(page, 'View desktop copy').click()
    await expect(keep).toBeEnabled()
    await checkPatternFills(page)
    await keep.click()
    if (asset.endsWith('.pdf')) await expect(page.getByRole('dialog')).toContainText('no native drawing')
    const parked = join(home, randomUUID())
    await rename(asset, parked)
    try {
        const url = new URL('/api/archive', page.url()).href
        await page.route(url, route => route.continue(), { times: 1 })
        const [response] = await Promise.all([page.waitForResponse(url), button(page, 'Archive draft').click()])
        assert.equal(response.status(), 409)
        await expect(page.getByRole('alert')).toContainText('refresh', { ignoreCase: true })
        await expect(keep).toBeDisabled()
        await button(page, 'View Mac draft').click()
        await expect(label(page)).toBeVisible()
        await checkPatternFills(page)
    } finally { await rename(parked, asset) }
}

// Exercise the shape actually produced by the previous CLI, with no
// retained ancestor. A later PDF remapping cannot become its background.
async function reviewLegacyDraft(page, _url, restart) {
    const dir = join(home, 'Library/Application Support/Weft/Mac')
    const path = join(dir, (await readdir(dir, { recursive: true })).find(name => name.endsWith(join(doc, note, 'draft.json'))))
    const prior = await readFile(path)
    const content = join(library, doc + '.content'), original = await readFile(content)
    const pdf = join(library, doc + '.pdf')
    const file = await stat(pdf, { bigint: true })
    const stamp = [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs, file.nlink].join(':')
    const hash = data => createHash('sha256').update(data).digest('hex')
    const base = hash(JSON.stringify([library, doc, note, hash(await readFile(join(library, doc + '.metadata'))),
        hash(original), stamp, null, null, hash(await readFile(pdf))]))
    const { ink, overlay, id } = JSON.parse(prior)
    await writeFile(path, JSON.stringify({ base, ink, overlay, id }))
    const next = JSON.parse(original)
    next.cPages.pages.find(item => item.id === note).redir = { value: 1 }
    await writeFile(content, JSON.stringify(next))
    await index(library, files)
    const before = await snapshot(home)
    try {
        async function local() {
            await expect(page.getByText('Unsent Mac draft')).toBeVisible()
            await expect(page.getByText(/older draft has no saved original/)).toBeVisible()
            await expect(page.getByText(/only in the draft/)).toBeVisible()
            await expect(label(page)).toHaveText('Sample label')
            await expect(column(page)).toHaveText('Sample column')
            await expect(editor(page).getByTestId('pdf-underlay')).toHaveCount(0)
            await expect(editor(page).getByTestId('tools.draw')).toHaveCount(0)
            await expect(button(page, 'Send page')).toHaveCount(0)
            await expect(button(page, 'Keep desktop copy')).toHaveCount(0)
            await checkPatternFills(page)
        }
        await openBook(page)
        await local()
        await reviewDesktop(page, pdf, 'PDF background')
        await local()
        await button(page, 'View desktop copy').click()
        await printed(page, note, [0, 0, 1])
        await expect(label(page)).toHaveCount(0)
        await expect(button(page, 'Keep desktop copy')).toBeEnabled()
        await button(page, 'View Mac draft').click()
        await local()
        await restart()
        await openBook(page)
        await local()
        assert.deepEqual(await snapshot(home), before, 'Previewing either copy must preserve both')
        const drawing = join(doc, note + '.rm')
        await mkdir(join(library, doc), { recursive: true })
        await writeFile(join(library, drawing), Buffer.from(ink, 'base64'), { flag: 'wx' })
        await index(library, [...files, drawing])
        await unlink(join(library, drawing))
        await button(page, 'Refresh page').click()
        await expect(page.getByText(/desktop page is unavailable/)).toBeVisible()
        await expect(label(page)).toHaveText('Sample label')
        await expect(button(page, 'View desktop copy')).toHaveCount(0)
        await expect(button(page, 'Send page')).toHaveCount(0)
        await expect(editor(page).getByTestId('tools.draw')).toHaveCount(0)
        assert.equal(await download(page, 'Download draft'), ink)
        await checkPatternFills(page)
        await index(library, files)
        await button(page, 'Refresh page').click()
        await local()
        assert.deepEqual(await readFile(path), Buffer.from(JSON.stringify({ base, ink, overlay, id })))
    } finally {
        await writeFile(content, original)
        await writeFile(path, prior)
        await index(library, files)
    }
}

async function recoverPages(page, url) {
    // A receipt for an absent .rm means that sheet hasn't downloaded.
    const path = join(doc, note + '.rm')
    await mkdir(join(library, doc), { recursive: true })
    await writeFile(join(library, path), 'missing ink')
    await index(library, [...files, path])
    await unlink(join(library, path))
    // A busy document has no initial selection. Refresh must open page one
    // once the lock clears, even if its ink still needs to download.
    const lock = join(library, doc + '.lock')
    await writeFile(lock, '')
    await openBook(page)
    await expect(page.getByRole('alert')).toContainText('busy or unavailable')
    await unlink(lock)
    await button(page, 'Refresh page').click()
    await expect(page.getByRole('alert')).toContainText(/download/i)
    await expect(label(page)).toHaveText('Sample label')
    await expect(picker(page)).toHaveValue(note)
    await checkPatternFills(page)
    await button(page, 'Next page').click()
    await printed(page, print, [0, 1, 0])
    await button(page, 'Previous page').click()
    await expect(page.getByRole('alert')).toContainText(/download/i)
    await expect(label(page)).toHaveText('Sample label')
    await expect(picker(page)).toHaveValue(note)
    await checkPatternFills(page)
    await index(library, files)
    await button(page, 'Refresh page').click()
    await expect(canvas(page)).toBeVisible()
    await expect(picker(page)).toHaveValue(note)
    await checkPatternFills(page)
    await expect(label(page)).toHaveText('Sample label')
    await button(page, 'Back to library').click()

    // Hold the PDF request until Back has returned to the library. The
    // application must cancel it before the test resumes the transfer.
    await button(page, /Sketchbook/).click()
    await expect(canvas(page)).toBeVisible()
    await checkPatternFills(page)
    const asset = new URL('/api/asset', url).href
    const gate = Promise.withResolvers()
    await page.route(asset, async route => { await gate.promise; await route.continue() }, { times: 1 })
    let pending
    try {
        const [request] = await Promise.all([page.waitForRequest(asset), button(page, 'Next page').click()])
        pending = request
        await button(page, 'Back to library').click()
        await expect(button(page, /Sketchbook/)).toBeVisible()
    } finally { gate.resolve() }
    await expect.poll(() => pending.failure()?.errorText).toMatch(/ABORTED|cancelled/)

    let reads = 0
    page.on('request', req => { if (req.url() === asset && req.postDataJSON().name === 'pdf') reads++ })
    await button(page, /Sketchbook/).click()
    await expect(canvas(page)).toBeVisible()
    await checkPatternFills(page)
    await button(page, 'Next page').click()
    await printed(page, print, [0, 1, 0])
    await button(page, 'Next page').click()
    await printed(page, blue, [0, 0, 1])
    assert.equal(reads, 1, 'Page turns must share the verified PDF')
    // Keep every page ID, the file size and the mapping. Only the PDF changes.
    await writeFile(join(library, doc + '.pdf'), colorPagesPdf(['0 0 1', '1 0 0', '0 1 0']))
    await index(library, files)
    await button(page, 'Refresh page').click()
    await printed(page, blue, [1, 0, 0])
    assert.equal(reads, 2, 'A replaced PDF must not reuse the previous background')
    const layout = join(library, doc + '.content')
    const content = JSON.parse(await readFile(layout, 'utf8'))
    content.cPages.pages = content.cPages.pages.filter(entry => entry.id !== blue)
    await writeFile(layout, JSON.stringify(content))
    await index(library, files)
    for (let attempt = 0; attempt < 2; attempt++) {
        await button(page, 'Refresh page').click()
        await expect(page.getByRole('alert')).toContainText('no longer in the document')
        await expect(picker(page)).toHaveValue('')
        await expect(canvas(page)).toHaveCount(0)
    }
    await picker(page).selectOption(print)
    await printed(page, print, [0, 1, 0])
}

// Real authenticated saves, an independently indexed desktop pen and a
// dropped local asset. The parent must not mistake a mounted shell for a
// complete review. Even a rejected SDK batch still has an exact download.
async function incompletePages(page, url) {
    const { origin, hash } = new URL(url)
    async function call(action, body = {}, expected = 200) {
        const response = await fetch(origin + '/api/' + action, {
            method: 'POST', body: JSON.stringify(body),
            headers: { origin, authorization: 'Bearer ' + hash.slice(1), 'content-type': 'application/json' },
        })
        assert.equal(response.status, expected)
        return response.json()
    }
    const profile = (await call('profiles')).ids[0]
    for (const mode of ['photo', 'pdf', 'capacity']) {
        const id = randomUUID(), sheet = randomUUID(), name = 'Incomplete ' + mode
        const data = browserScene(mode)
        const drawing = join(id, sheet + '.rm')
        await mkdir(join(library, id, sheet), { recursive: true })
        await writeFile(join(library, id + '.metadata'), JSON.stringify({ parent: '', type: 'DocumentType', visibleName: name }))
        const pdf = mode === 'pdf'
        await writeFile(join(library, id + '.content'), JSON.stringify({
            fileType: pdf ? 'pdf' : 'notebook', formatVersion: 2, ...pdf && { originalPageCount: 1 },
            cPages: { pages: [{ id: sheet, idx: { value: 'aa' }, ...pdf && { redir: { value: 0 } } }] },
        }))
        await writeFile(join(library, drawing), Buffer.from(data.base, 'base64'))
        files.push(id + '.metadata', id + '.content', drawing)
        if (mode === 'photo') {
            const image = join(id, sheet, data.name)
            await writeFile(join(library, image), Buffer.from(data.png, 'base64'))
            files.push(image)
        } else if (pdf) {
            await writeFile(join(library, id + '.pdf'), colorPagesPdf(['0 0 1']))
            files.push(id + '.pdf')
        }
        await index(library, files)
        const address = { profile, doc: id, page: sheet }
        const { base, version } = await call('page', address)
        await call('save', { ...address, base, version, ink: data.next, overlay: data.overlay })
        if (mode === 'photo') {
            await writeFile(join(library, drawing), Buffer.from(data.remote, 'base64'))
            await index(library, files)
        }
        const view = await call('page', address)
        assert.equal(view.state, 'draft')
        assert.equal(view.indexed, true)
        assert.equal(!!view.merged, mode === 'photo')
        const dir = join(home, 'Library/Application Support/Weft/Mac')
        const path = join(dir, (await readdir(dir, { recursive: true })).find(file => file.endsWith(join(id, sheet, 'draft.json'))))
        const stored = await readFile(path)
        await button(page, 'Refresh').click()
        if (mode === 'capacity') await button(page, name).click()
        else {
            const gate = Promise.withResolvers()
            await page.route('**/api/asset', async route => { await gate.promise; await route.abort() }, { times: 1 })
            try {
                await Promise.all([page.waitForRequest('**/api/asset'), button(page, name).click()])
                await expect(button(page, 'Send page')).toBeDisabled()
                await expect(page.locator('.mac-canvas')).toHaveAttribute('inert', '')
            } finally { gate.resolve() }
        }
        await expect(button(page, 'Refresh page')).toBeEnabled()
        await expect(page.getByRole('alert')).toContainText(pdf ? 'PDF background' : 'full page')
        await expect(button(page, 'Send page')).toBeDisabled()
        if (pdf) {
            await expect(label(page)).toHaveText('I')
            await expect(editor(page).getByTestId('tools.draw')).toHaveCount(0)
            await checkPatternFills(page)
        } else await expect(page.locator('.mac-canvas iframe')).toHaveCount(0)
        assert.equal(await download(page, 'Download draft'), view.ink)
        if (mode !== 'capacity') {
            await button(page, 'Refresh page').click()
            await expect(label(page)).toHaveText('I')
            await expect(button(page, 'Send page')).toBeEnabled()
            await expect(editor(page).getByTestId('tools.draw')).toBeVisible()
            await checkPatternFills(page)
        }
        await button(page, 'Back to library').click()
        await expect(button(page, name)).toBeVisible()
        assert.deepEqual(await readFile(path), stored)
        if (mode === 'capacity') {
            await writeFile(join(library, drawing), Buffer.from(data.remote, 'base64'))
            await index(library, files)
            const joined = await call('page', address)
            assert(joined.merged && joined.indexed && joined.ink !== view.ink)
            await button(page, name).click()
            await expect(page.getByRole('alert')).toContainText('too many marks')
            await expect(button(page, 'Send page')).toBeDisabled()
            await expect(page.locator('.mac-canvas iframe')).toHaveCount(0)
            assert.equal(await download(page, 'Download draft'), joined.ink)
            await button(page, 'Back to library').click()
            await expect(button(page, name)).toBeVisible()
            assert.deepEqual(await readFile(path), stored)
        }
        if (mode !== 'pdf') {
            const { ink, overlay, id: draftId } = JSON.parse(stored)
            const legacy = JSON.stringify({ ink, overlay, id: draftId, base: 'f'.repeat(64) })
            await writeFile(path, legacy)
            const loads = []
            const track = request => { if (request.url() === origin + '/api/asset') loads.push(request) }
            page.on('request', track)
            await button(page, name).click()
            await expect(page.getByText('Unsent Mac draft')).toBeVisible()
            await expect(button(page, 'Refresh page')).toBeEnabled()
            await expect(button(page, 'Send page')).toHaveCount(0)
            if (mode === 'capacity') {
                await expect(page.getByRole('alert')).toContainText('too many marks')
                await expect(page.locator('.mac-canvas iframe')).toHaveCount(0)
            } else {
                // This unbound older draft still has its own native ink
                // and label. Never fetch today's photo as its original.
                await expect(page.getByText(/Unverified photos/)).toBeVisible()
                await expect(label(page)).toHaveText('I')
                await expect(editor(page).getByTestId('tools.draw')).toHaveCount(0)
                await expect(page.getByRole('alert')).toHaveCount(0)
                await checkPatternFills(page)
            }
            page.off('request', track)
            assert.equal(loads.length, 0)
            assert.equal(await download(page, 'Download draft'), ink)
            if (mode === 'photo') await reviewDesktop(page, join(library, id, sheet, data.name), 'load an image')
            if (mode === 'capacity') {
                await button(page, 'View desktop copy').click()
                await expect(page.getByText('Desktop copy', { exact: true })).toBeVisible()
                await expect(page.getByRole('alert')).toContainText('too many marks')
                await expect(button(page, 'Keep desktop copy')).toBeDisabled()
                assert.equal(await download(page, 'Download drawing'), data.remote)
            }
            assert.equal(await readFile(path, 'utf8'), legacy)
            if (mode === 'photo') {
                // Restoring the verified photo permits a fresh review.
                // The explicit choice still keeps the exact editable file.
                await button(page, 'View desktop copy').click()
                const reviewed = await call('page', address)
                for (const confirm of [undefined, 'send-page', 'archive-draft']) {
                    await call('copy', { ...address, version: reviewed.version, base: reviewed.base, confirm }, 409)
                    assert.equal(await readFile(path, 'utf8'), legacy)
                }
                for (const confirm of [undefined, 'send-page', 'copy-strokes']) {
                    await call('archive', { ...address, version: reviewed.version, base: reviewed.base, confirm }, 409)
                    assert.equal(await readFile(path, 'utf8'), legacy)
                }
                await button(page, 'Keep desktop copy').click()
                await checkPatternFills(page)
                await page.route(origin + '/api/archive', route => route.continue(), { times: 1 })
                await button(page, 'Archive draft').click()
                await expect(page.getByRole('status')).toHaveText('On this Mac')
                await checkPatternFills(page)
                const saved = await snapshot(dirname(path))
                assert(!saved.has(path))
                assert([...saved.values()].some(bytes => bytes.equals(Buffer.from(legacy))))
            }
            await button(page, 'Back to library').click()
            await expect(button(page, name)).toBeVisible()
        }
    }
}

async function changedAccount(page) {
    const other = join(library, '..', 'another')
    await mkdir(other)
    await writeFile(join(other, randomUUID() + '.metadata'), JSON.stringify({
        type: 'DocumentType', visibleName: 'Other account', parent: '',
    }))
    await button(page, 'Refresh').click()
    const menu = page.getByRole('combobox', { name: 'Library on this Mac' })
    await expect(menu).toBeVisible()
    await expect(page.getByRole('button', { name: /Fieldwork/ })).toBeVisible()
    await rename(library, join(home, 'former'))
    for (let attempt = 0; attempt < 2; attempt++) {
        await button(page, 'Refresh').click()
        await expect(menu).toHaveValue('')
        await expect(menu).toBeEnabled()
        await expect(page.getByRole('button', { name: /Other account/ })).toHaveCount(0)
    }
    await menu.selectOption({ index: 1 })
    await expect(page.getByRole('button', { name: /Other account/ })).toBeVisible()
}

const launch = () => safari ? webkit.launch() : chromium.launch({
    channel: 'chromium', args: ['--enable-unsafe-swiftshader', '--window-size=1200,937'],
})
let browser
try {
    const directory = await buildCompanion(home)
    startMac = (await import(pathToFileURL(join(directory, 'mac.mjs')).href)).startMac
    await seed()
    const original = await snapshot(library)
    browser = await launch()
    await visit(browser, false, edit)
    assert.deepEqual(await snapshot(library), original, 'Editing must leave the desktop files untouched')
    const saved = await snapshot(home)
    const drafts = [...saved].filter(([path]) => path.endsWith(join(doc, note, 'draft.json')))
    assert.equal(drafts.length, 1)
    const { ink, overlay } = JSON.parse(drafts[0][1])
    assert.match(Buffer.from(ink, 'base64').toString('ascii', 0, 43), /^reMarkable \.lines file, version=6/)
    // Check exactly what Send page will receive after editing in the
    // browser, including both a native text column and a projected label.
    await init({ module_or_path: await readFile(join(directory, 'weft_revisions_bg.wasm')) })
    const bytes = Buffer.from(ink, 'base64'), bindings = Buffer.from(overlay, 'base64')
    assert(desktop_edit(new Uint8Array(), bytes), 'The desktop handoff rejected the saved drawing')
    assert.deepEqual(Buffer.from(reconcile_overlay(bytes, bytes, bindings) ?? []), bindings)
    const { shapes } = JSON.parse(bindings)
    assert.deepEqual(shapes.map(shape => shape.kind).sort(), ['draw-native', 'text'])
    await visit(browser, true, reopen)
    assert.deepEqual(await snapshot(home), saved, 'Read-only navigation must not change drafts or desktop files')
    await browser.close()
    browser = await launch()
    await visit(browser, false, recoverPhotoDraft, [[409, '/api/page']])
    // The two scenarios share a read-only source but start with different
    // edits. Leave the entire recovery folder intact outside the next run.
    await rename(recoveredPage, join(home, 'recovered'))
    await visit(browser, false, photoDraft)
    await visit(browser, false, offline)
    await visit(browser, false, interrupted, [['failed', '/api/save'], [409, '/api/send']])
    await visit(browser, false, recoverSave, [['failed', '/api/save'], [409, '/api/save']])
    assert.deepEqual(await snapshot(library), original)
    await visit(browser, false, reviewLegacyDraft, [['failed', '/api/asset'], [409, '/api/archive']])
    await visit(browser, true, recoverPages, [[409, '/api/document'], ['failed', '/api/asset']])
    await visit(browser, false, incompletePages, [
        ['failed', '/api/asset'], ['failed', '/api/asset'], [409, '/api/archive'], ['failed', '/api/asset'],
    ])
    await visit(browser, false, desktopPickup)
    await visit(browser, true, changedAccount)
    console.log('Mac companion browser test passed')
} finally {
    try { await browser?.close() }
    finally { await rm(home, { recursive: true, force: true }) }
}
