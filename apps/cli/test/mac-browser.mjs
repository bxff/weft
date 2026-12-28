// Run after the web build. All launches use the packaged server, browser
// assets and revision bindings. Only the temporary library survives a restart.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit, expect as playwrightExpect } from '@playwright/test'
import { colorPagesPdf } from '../../../e2e/pdf-fixture.ts'
import { editorSite } from './mac-static.mjs'
import { index } from './mac-index.ts'
import { pathToFileURL } from 'node:url'
import { buildCompanion } from '../../web/scripts/package-mac.mjs'
import init, { desktop_edit, reconcile_overlay } from '../../../device/target/revisions/weft_revisions.js'

const expect = playwrightExpect.configure({ timeout: 15_000 })
const folder = randomUUID(), doc = randomUUID(), note = randomUUID(), print = randomUUID()
const blue = randomUUID(), broken = randomUUID(), bad = randomUUID()
const files = [doc + '.metadata', doc + '.content', doc + '.pdf']
const home = await realpath(await mkdtemp(join(tmpdir(), 'weft-mac-browser-')))
const library = join(home, 'Library/Containers/com.remarkable.desktop/Data/Library/Application Support/remarkable/demo')

const safari = process.env.WEFT_MAC_BROWSER === 'webkit'
let web, site, startMac
const cancelledByReload = new WeakSet()
const markers = [folder, doc, note, print, blue, broken, bad, 'Sketchbook', 'Fieldwork', 'Sample%20label']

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
    const failures = []
    markers.push(new URL(url).hash.slice(1))
    let saves = 0
    let context
    try {
        // Use Chromium's actual content bounds for the cross-site frame.
        // Its emulated viewport includes the browser toolbar in hit testing.
        const viewport = !safari ? null : { width: 1200, height: 850 }
        context = await browser.newContext({ viewport, serviceWorkers: run === offline ? 'allow' : 'block' })
        await context.route('**/*', route => {
            const target = new URL(route.request().url())
            if (target.origin === web) return route.continue()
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
            if (request.url() === origin + '/api/save') saves++
        })
        context.on('response', response => {
            if (run === offline && new URL(response.url()).origin === web && response.status() === 503) return
            if (response.status() >= 400) failures.push([response.status(), new URL(response.url()).pathname])
        })
        context.on('requestfailed', request => {
            const target = new URL(request.url())
            // Reloading the embedded document deliberately detaches that
            // exact frame, cancelling its new navigation and stylesheet loads.
            if (cancelledByReload.has(request) && /abort|cancel/i.test(request.failure()?.errorText ?? '')) return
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
        assert.equal(saves > 0, !readOnly)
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
        if (url.origin === web && (url.pathname === '/mac-editor' || request.resourceType() === 'stylesheet'))
            cancelledByReload.add(request)
    }
    page.on('request', track)
    try {
        await page.locator('iframe[title="Weft page editor"]').evaluate(element => {
            element.src = element.src
        })
        await expect(page.getByText('Editor disconnected.', { exact: false })).toBeVisible({ timeout: 4_000 })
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

async function printed(page, id, color) {
    await expect(picker(page)).toHaveValue(id)
    await expect(canvas(page)).toBeVisible()
    const underlay = editor(page).getByTestId('pdf-underlay')
    await expect(underlay).toBeVisible()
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
    await expect(page.getByRole('dialog')).toContainText('Check sync')
    await button(page, 'Cancel').click()
    await button(page, 'Back to library').click()
    await button(page, 'Back to parent folder').click()
    await button(page, /Damaged page/).click()
    await expect(page.getByRole('alert')).toHaveText(/\S/)
    await expect(editor(page).locator('.tl-canvas')).toHaveCount(0)
    await button(page, 'Back to library').click()
    await expect(button(page, /Fieldwork/)).toBeVisible()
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
    await button(page, 'Back to library').click()
    await expect(button(page, /Sketchbook/)).toBeVisible()
}

async function download(page, name) {
    const [file] = await Promise.all([page.waitForEvent('download'), button(page, name).click()])
    assert.match(file.suggestedFilename(), /\.rm$/)
    return (await readFile(await file.path())).toString('base64')
}

// Disconnect only the website after priming the editor. The local server
// still needs to read the PDF and commit the new drawing.
async function offline(page, _url, restart) {
    await openBook(page)
    await expect(canvas(page)).toBeVisible()
    const active = () => canvas(page).evaluate(() => !!navigator.serviceWorker?.controller)
    await expect.poll(active).toBe(true)
    await expect(label(page)).toHaveText('Sample label')
    site.offline(true)
    try {
        // WebKit partitions the editor cache by the localhost origin.
        // Restart the actual server while the editor site is unreachable.
        await restart()
        await openBook(page)
        await expect(label(page)).toHaveText('Sample label')
        await editor(page).getByTestId('tools.draw').click()
        const [saved] = await Promise.all([page.waitForResponse('**/api/save'), stroke(page, 525)])
        assert.equal(saved.status(), 200)
        await button(page, 'Next page').click()
        await printed(page, print, [0, 1, 0])
        await picker(page).selectOption(note)
        await expect(label(page)).toHaveText('Sample label')
        assert(site.missed > 0, 'The website was never disconnected')
        const bytes = saved.request().postDataJSON().ink
        assert.equal(await download(page, 'Download draft'), bytes)
        // Reloading only the embedded document destroys its private port.
        // The parent must disable handoff, then reopen the local draft.
        await reloadEditor(page)
        await expect(button(page, 'Send page')).toBeDisabled()
        await button(page, 'Refresh page').click()
        await expect(label(page)).toHaveText('Sample label')
        await expect(button(page, 'Send page')).toBeEnabled()
        assert.equal(await download(page, 'Download draft'), bytes)
    } finally {
        site.offline(false)
    }
}

// A reload can destroy the editor's MessagePort between pen-up and the
// local write. Block the request before the server sees a single byte.
async function interrupted(page) {
    await openBook(page)
    await expect(label(page)).toHaveText('Sample label')
    for (const reject of [false, true]) {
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
    await button(peer, 'Reload saved page').click()
    await button(peer, 'Cancel').click()
    await button(peer, 'Reload saved page').click()
    await button(peer, 'Discard my changes').click()
    await expect(button(peer, 'Download unsaved drawing')).toHaveCount(0)
    await expect(button(peer, 'Send page')).toBeEnabled()
    await expect(label(peer)).toHaveText('Sample label')
    await expect(column(peer)).toHaveText('Sample column')
    assert(await download(peer, 'Download draft') === saved.ink, 'Reload missed the other tab’s draft')
    await peer.close()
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
    await expect(picker(page)).toHaveValue(note)
    await button(page, 'Next page').click()
    await printed(page, print, [0, 1, 0])
    await button(page, 'Previous page').click()
    await expect(page.getByRole('alert')).toContainText(/download/i)
    await expect(picker(page)).toHaveValue(note)
    await index(library, files)
    await button(page, 'Refresh page').click()
    await expect(canvas(page)).toBeVisible()
    await expect(picker(page)).toHaveValue(note)
    await expect(label(page)).toHaveText('Sample label')
    await button(page, 'Back to library').click()

    // Hold the PDF request until Back has returned to the library. The
    // application must cancel it before the test resumes the transfer.
    await button(page, /Sketchbook/).click()
    await expect(canvas(page)).toBeVisible()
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

let browser
try {
    site = await editorSite(markers)
    web = site.origin
    const directory = await buildCompanion(home, web)
    startMac = (await import(pathToFileURL(join(directory, 'mac.mjs')).href)).startMac
    await seed()
    const original = await snapshot(library)
    browser = safari ? await webkit.launch() : await chromium.launch({
        channel: 'chromium', args: ['--enable-unsafe-swiftshader', '--window-size=1200,937'],
    })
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
    await visit(browser, false, offline)
    await visit(browser, false, interrupted, [['failed', '/api/save']])
    await visit(browser, false, recoverSave, [['failed', '/api/save'], [409, '/api/save']])
    assert.deepEqual(await snapshot(library), original)
    await visit(browser, true, recoverPages, [[409, '/api/document'], [409, '/api/page'], [409, '/api/page'], ['failed', '/api/asset']])
    await visit(browser, true, changedAccount)
    assert(site.requests > 0, 'The editor must load from the static website')
    console.log('Mac companion browser test passed')
} finally {
    try { await browser?.close(); await site?.close() }
    finally { await rm(home, { recursive: true, force: true }) }
}
