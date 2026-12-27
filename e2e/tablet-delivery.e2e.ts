import { expect, type Page } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { zip } from '../fixtures/archive'
import { ebook } from '../fixtures/epub'
import { applyOps } from '../packages/sync-engine/src/apply-ops'
import { place } from '../apps/web/src/lib/library-link'
import { flowSeeds } from '../scripts/flow-seeds'
import { type CrdtId, crdtId, crdtIdKey, Pen, PenColor, RmDocument, uuidToBytesLE, writeBlocks } from '../packages/rm-format/src/index'
import { RefResolver } from '../packages/sync-engine/src/refs'
import { addText, button, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'
import { notebookAppend } from './v3'
import { saveThroughReader } from './page-resave'
import { freshEditor, openEditor, syncEditor, type Debug, type ShapeId } from './projection'

test.use({ serviceWorkers: 'block', trace: 'off', screenshot: 'off', video: 'off' })

const digest = (page: Buffer) => createHash('sha256').update(page).digest()
const timeout = 30_000

function pens(page: Buffer) {
    const doc = RmDocument.parse(page, { strictFraming: true })
    const refs = new RefResolver(doc)
    const colors = new Map(doc.blocks.flatMap(block => block.type === 'sceneLineItem'
        ? [[crdtIdKey(block.itemId), Buffer.from(block.extraValueData).toString('hex')] as const] : []))
    return [...doc.tree().walk()].flatMap(([id, item]) => {
        if (item.kind !== 'line') return []
        const ref = refs.toRef(id)
        if (!ref) throw Error('Line without an author')
        return [{ id: ref, color: item.color, tag: colors.get(crdtIdKey(id)), tool: item.tool,
            width: item.thicknessScale, points: item.points }]
    })
}

// Independent prediction for this one-layer, unlinked-pen fixture. Do not
// derive the expected reload count from what the companion happened to write.
function expectedInstall(source: Buffer, edited: Buffer, resaved: boolean) {
    const doc = RmDocument.parse(source, { strictFraming: true })
    const [table, , info] = doc.blocks
    if (table?.type !== 'authorIds' || info?.type !== 'pageInfo') throw Error('Unexpected pen fixture')
    if (resaved) {
        const saved = RmDocument.parse(edited, { strictFraming: true })
        const [dictionary, , , scene] = saved.blocks
        if (dictionary?.type !== 'authorIds') throw Error('Missing author table')
        if (process.env.WEFT_TEST_PAGE_READER !== undefined) {
            // 3.29.1-1831 upgrades this table and adds a default SceneInfo.
            // Pin the entire record, including the opaque fields at the end.
            if (scene?.type !== 'sceneInfo') throw Error('Reader omitted SceneInfo')
            expect(digest(Buffer.from(writeBlocks([scene]))).toString('hex'))
                .toBe('fd9f8a37d9ef4bd226f1d8c5ae9379e4ac52222f41c9e979ea4eb491446ddf1a')
            doc.blocks.splice(3, 0, scene)
            table.version = { min: 1, current: 1 }
        }
        // A reader may reorder dictionary rows. Each slot must still name the
        // same author here. Weft remaps those slots at the next step.
        expect(dictionary.authors).toEqual(table.authors)
        info.loadsCount++
        const original = table.authors
        table.authors = dictionary.authors
        expect(Buffer.from(doc.serialize())).toEqual(edited)
        table.authors = original
        info.loadsCount--
    }
    // Weft sorts by UUID in native byte order and retains the previously
    // signed load count. Replay every changed reference against that order.
    const authors = [...table.authors.values()].sort((a, b) => Buffer.compare(uuidToBytesLE(a), uuidToBytesLE(b)))
    const previous = table.authors
    const slot = (id: CrdtId) => {
        if (!id.part1) return id
        const n = authors.indexOf(previous.get(id.part1)!)
        if (n < 0) throw Error('Unknown fixture author')
        return crdtId(n + 1, id.part2)
    }
    table.authors = new Map(authors.map((uuid, i) => [i + 1, uuid]))
    for (const block of doc.blocks) {
        if (block.type === 'migrationInfo') block.migrationId = slot(block.migrationId)
        if (block.type !== 'sceneLineItem') continue
        block.itemId = slot(block.itemId)
        block.leftId = slot(block.leftId)
        block.rightId = slot(block.rightId)
        if (block.line) block.line.timestamp = slot(block.line.timestamp)
    }
    return Buffer.from(doc.serialize())
}

async function exported(page: Page) {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    const download = page.waitForEvent('download')
    await page.getByText('Download .rm (reMarkable)').click()
    return readFileSync(await (await download).path())
}

async function stop(child?: ChildProcess) {
    if (child?.pid && child.exitCode == null && child.signalCode == null) {
        const stopped = once(child, 'exit')
        child.kill()
        await stopped
    }
}

function fixture(seed: number) {
    const order = seed % 2 ? 'last' : 'first'
    const resaved = !!(seed & 2)
    const authorUuid = order === 'first' ? '00000000-0000-4000-8000-000000000001' : 'ffffffff-ffff-4fff-bfff-ffffffffffff'
    const mode = resaved ? 'resaved' : 'original'
    const title = `browser label to tablet and native pen to two readers, pen author sorts ${order}, ${mode}, seed ${seed}`
    return { seed, order, resaved, authorUuid, title }
}

// A confirmed notebook can stay idle after a matching /changes response.
// Require a successful book check either way. A silent or offline process
// must not pass just because it emitted no extra editor reloads.
async function cleanRestart(health: string) {
    await expect.poll(async () => {
        const state = await (await fetch(health)).json()
        return {
            captured: state.syncTimings.capture.count > 0,
            checked: state.bookChecks > 0,
            pending: state.historyPending,
            paired: state.pairedPending,
            mismatches: state.indexMismatches,
            merge: state.mergePending ?? 0,
            paused: state.uploadPaused ?? false,
        }
    }, { timeout }).toEqual({
        captured: true, checked: true, pending: 0, paired: 0, mismatches: 0, merge: 0, paused: false,
    })
}

// A D-Bus notification precedes the final disk checks and durable receipt.
// Crash tests stop inside that gap. A clean restart must wait for the commit.
async function delivered(health: string, count = 1) {
    await expect.poll(async () => (await (await fetch(health)).json()).reloadReceipts,
        { timeout }).toBeGreaterThanOrEqual(count)
}

type Delivery = {
    root: string
    native: string
    tree: string
    start: () => Promise<string>
    drain: (boot: number) => Promise<string[]>
    refreshes: () => string[]
    heard: (path: string) => boolean
    exited: () => boolean
}

async function withTablet(page: Page, baseURL: string | undefined, relative: string, run: (device: Delivery) => Promise<void>) {
    if (!baseURL || !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseURL)) throw Error('Private relay required')
    const root = mkdtempSync(join(tmpdir(), 'weft-delivery-'))
    const native = join(root, 'xochitl')
    const config = join(root, 'tablet.json')
    const tree = join(native, '.tree')
    const daemon = resolve(process.env.WEFT_RMSYNCD ?? 'device/target/release/rmsyncd')
    const stock = resolve('device/rmsyncd/tests/current.xml')
    mkdirSync(native)
    let bus: ChildProcess | undefined, monitor: ChildProcess | undefined, companion: ChildProcess | undefined
    try {
        await page.getByRole('link', { name: 'Settings' }).click()
        await button(page, 'Add tablet').click()
        const profile = page.waitForEvent('download')
        await button(page, 'Save tablet profile').click()
        const data = readFileSync(await (await profile).path())
        if (JSON.parse(data.toString()).sync.relay !== baseURL) throw Error('Unexpected relay in test profile')
        writeFileSync(config, data, { mode: 0o600, flag: 'wx' })

        bus = spawn('dbus-daemon', ['--session', '--nofork', '--print-address=1', '--address=unix:tmpdir=/tmp'])
        const address = String((await once(bus.stdout!, 'data'))[0]).trim()
        if (!address.startsWith('unix:')) throw Error('Expected an isolated D-Bus address')
        let notices = ''
        monitor = spawn('dbus-monitor', ['--address', address,
            "type='signal',path='/Synchronizer',interface='no.remarkable.sync.Synchronizer',member='documentFinished'",
            "type='signal',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='no.remarkable.sync'"])
        monitor.stdout!.on('data', chunk => { notices += chunk })
        await expect.poll(() => notices.includes('NameAcquired')).toBe(true)
        // D-Bus delivers a sender's messages in order. The service name is
        // released on exit, after its last refresh. Drain through that signal
        // before checking for a spurious refresh or a duplicate on retry.
        const refreshes = () => notices.split(/(?=^signal )/m).filter(m =>
            m.includes('member=documentFinished') && m.includes(relative))
        const drain = async (boot: number) => {
            await stop(companion)
            await expect.poll(() => [...notices.matchAll(
                /member=NameOwnerChanged\s+string "no\.remarkable\.sync"\s+string ":[^"]+"\s+string ""/g,
            )].length, { timeout }).toBe(boot)
            return refreshes()
        }
        const start = async () => {
            let log = ''
            companion = spawn(daemon, ['--port', '0', '--sync-timings', '--xochitl-dir', native, '--cloud-config', config,
                '--stock-sync-binary', stock], { env: { DBUS_SYSTEM_BUS_ADDRESS: address }, stdio: ['ignore', 'ignore', 'pipe'] })
            companion.stderr!.on('data', data => { log += data })
            const healthEndpoint = () => log.match(/rmsyncd health on (http:\/\/127\.0\.0\.1:\d+) /)?.[1]
            await expect.poll(healthEndpoint, { timeout }).toBeTruthy()
            return healthEndpoint() + '/api/health'
        }
        await run({ root, native, tree, start, drain, refreshes,
            heard: path => notices.includes(path), exited: () => companion?.exitCode != null })
    } finally {
        await stop(companion)
        await stop(monitor)
        await stop(bus)
        rmSync(root, { force: true, recursive: true })
    }
}

// A private bus replaces the editor endpoint. The daemon, relay and web app
// are the release builds. Only the generated .rm goes to an optional reader.
for (const sample of flowSeeds(4).map(fixture)) test(sample.title, async ({ page, browser, baseURL }) => {
    const { seed, order, resaved, authorUuid } = sample
    test.setTimeout(130_000)
    const recovery = await createLibrary(page)
    const name = 'Delivery'
    await createItem(page, name)
    await openNotebook(page, name)
    await expect.poll(() => !!place(new URL(page.url()).hash)?.page).toBe(true)
    const spot = place(new URL(page.url()).hash)
    if (!spot?.scope || !spot.page || spot.kind !== 'app') throw Error('Missing page address')
    const relative = spot.id + '/' + spot.page + '.rm'
    const index = (ink: Buffer) => Buffer.concat([Buffer.from(relative + '\0\0 '), digest(ink)])
    const save = async (text: string) => {
        const saved = page.waitForResponse(r => r.ok() && notebookAppend(r.request(), spot.scope!), { timeout })
        await addText(page, text)
        const stream = new URL((await saved).url()).pathname
        await button(page, 'Sync').click()
        await expect(button(page, 'Sync')).toBeEnabled({ timeout })
        return stream
    }
    const stream = await save('First')
    const first = pens(await exported(page))
    expect(first.length).toBeGreaterThan(0)
    await button(page, 'Close').click()
    await withTablet(page, baseURL, relative, async ({ root, native, tree, start, drain, refreshes, heard, exited }) => {
        const file = join(native, relative)
        const health = await start()
        await expect.poll(() => {
            if (exited()) throw Error('The companion stopped at initial download')
            return existsSync(file) ? pens(readFileSync(file)) : []
        }, { timeout }).toEqual(first)
        await page.goto('/library')
        await openNotebook(page, name)
        await expect.poll(() => heard(spot.id + '.content'), { timeout }).toBe(true)
        const firstFile = readFileSync(file)
        // Give the tablet an entry for a different drawing, then make a real
        // edit. Files may have landed, but the editor must not reload yet.
        const unrelated = index(Buffer.from('unrelated page'))
        writeFileSync(tree, unrelated)
        const second = seed < 4 ? 'After' : 'After' + seed
        await page.keyboard.press('Escape')
        expect(await save(second)).toBe(stream)
        const labelId = async (tab: Page, text: string) => {
            const node = tab.locator('.tl-shape[data-shape-type=text]').filter({ hasText: text })
            await expect(node).toHaveCount(1, { timeout })
            const id = await node.getAttribute('data-shape-id')
            if (!id) throw Error('Expected an editable tldraw shape')
            return id
        }
        const originalId = await labelId(page, 'First')
        const secondId = await labelId(page, second)
        expect(secondId).not.toBe(originalId)
        const latest = pens(await exported(page))
        expect(latest.length).toBeGreaterThan(first.length)
        await expect.poll(() => pens(readFileSync(file)), { timeout }).toEqual(latest)
        await expect.poll(async () => (await (await fetch(health)).json()).indexMismatches, { timeout })
            .toBeGreaterThan(0)
        expect(readFileSync(tree)).toEqual(unrelated)
        expect(await drain(1)).toHaveLength(0)
        writeFileSync(tree, index(firstFile))
        const penHealth = await start()
        await expect.poll(() => heard(relative), { timeout }).toBe(true)
        await delivered(penHealth)
        const installed = readFileSync(file)
        expect(readFileSync(tree)).toEqual(index(installed))
        expect(pens(installed)).toEqual(latest)

        const doc = RmDocument.parse(installed)
        doc.appendLine({
            kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLUE, timestamp: crdtId(0, 0), moveId: null,
            thicknessScale: 2, startingLength: 0,
            points: Array.from({ length: 3 + (seed >>> 2) % 26 }, (_, i) => ({
                x: 240 + i, y: 310 + i, speed: i, width: 20, direction: 0, pressure: 128 + i,
            })),
        }, { authorUuid })
        const source = Buffer.from(doc.serialize())
        const expected = pens(source)
        const edited = resaved ? saveThroughReader(source, true) : source
        const target = expectedInstall(source, edited, resaved)
        expect(pens(edited)).toEqual(expected)
        expect(expected.length).toBe(latest.length + 1)
        writeFileSync(join(root, 'new-pen'), edited)
        renameSync(join(root, 'new-pen'), file)
        writeFileSync(tree, index(edited))
        await expect.poll(async () => pens(await exported(page)), { timeout, intervals: [500, 1000] }).toEqual(expected)
        const context = await browser.newContext({ baseURL, serviceWorkers: 'block' })
        try {
            const fresh = await context.newPage()
            await login(fresh)
            await unlock(fresh, recovery)
            await openNotebook(fresh, name)
            const labels = fresh.locator('.tl-shape[data-shape-type=text]')
            await expect.poll(async () => (await labels.allTextContents()).map(s => s.trim()).sort()).toEqual([second, 'First'])
            expect(await labelId(fresh, 'First')).toBe(originalId)
            expect(await labelId(fresh, second)).toBe(secondId)
            const canonical = await exported(fresh)
            expect(pens(canonical)).toEqual(expected)
            expect(canonical).toEqual(target)
            await expect.poll(() => digest(readFileSync(file)), { timeout }).toEqual(digest(target))
            await expect.poll(() => readFileSync(tree), { timeout }).toEqual(index(target))
            // The index is durable before the signal. Wait for both.
            const normalized = resaved || order === 'first'
            expect(!target.equals(edited)).toBe(normalized)
            const reloads = normalized ? 2 : 1
            await expect.poll(() => refreshes().length, { timeout }).toBe(reloads)
            await delivered(penHealth, reloads)
            const matched = await drain(2)
            expect(matched).toHaveLength(reloads)
            for (const signal of matched) expect(signal).toContain('"' + spot.id + '"')

            if (!resaved) return
            // Editing an existing binding after a slot change must leave the
            // other label and the tablet pen attached to the same strokes.
            const label = labels.filter({ hasText: second })
            await label.dblclick()
            await fresh.keyboard.press('ControlOrMeta+a')
            const replacement = 'Revised' + seed
            await fresh.keyboard.insertText(replacement)
            const committed = fresh.waitForResponse(r => r.ok() && r.request().method() === 'POST'
                && new URL(r.url()).pathname === stream, { timeout })
            await fresh.keyboard.press('Escape')
            await committed
            expect(await labelId(fresh, replacement)).toBe(secondId)
            const changed = await exported(fresh)
            const revised = pens(changed)
            const pen = expected.find(mark => mark.id.authorUuid === authorUuid)!
            expect(revised.filter(mark => mark.id.authorUuid === authorUuid)).toEqual([pen])
            expect(revised.slice(0, first.length)).toEqual(first)
            const labelPoints = (drawing: ReturnType<typeof pens>) => drawing.slice(first.length)
                .filter(mark => mark.id.authorUuid !== authorUuid).map(mark => mark.points)
            expect(labelPoints(revised).length).toBeGreaterThan(0)
            expect(labelPoints(revised)).not.toEqual(labelPoints(expected))
            const labelHealth = await start()
            await expect.poll(() => digest(readFileSync(file)), { timeout }).toEqual(digest(changed))
            await expect.poll(() => readFileSync(tree), { timeout }).toEqual(index(changed))
            await expect.poll(() => refreshes().length, { timeout }).toBe(reloads + 1)
            await delivered(labelHealth)
            const notifications = await drain(3)
            expect(notifications).toHaveLength(reloads + 1)
            expect(notifications.at(-1)).toContain('"' + spot.id + '"')
            await page.bringToFront()
            expect(await labelId(page, replacement)).toBe(secondId)
            expect(await exported(page)).toEqual(changed)
            await button(page, 'Close').click()
            await openNotebook(page, name)
            await expect(page.locator('.tl-shape[data-shape-type=text]')).toHaveCount(2)
            expect(await labelId(page, 'First')).toBe(originalId)
            expect(await labelId(page, replacement)).toBe(secondId)
            await expect(page.getByTestId('detached-actions')).toHaveCount(0)
            expect(await exported(page)).toEqual(changed)

            await cleanRestart(await start())
            expect(await drain(4)).toHaveLength(reloads + 1)
            expect(readFileSync(file)).toEqual(changed)
            expect(readFileSync(tree)).toEqual(index(changed))
        } finally {
            await context.close()
        }
    })
})

test('a .rmdoc photo and its native placement reach the tablet together and survive a restart', async ({ page, baseURL }) => {
    await createLibrary(page)
    const id = crypto.randomUUID(), sheet = crypto.randomUUID(), assetUuid = crypto.randomUUID()
    const authorUuid = crypto.randomUUID(), filename = assetUuid + '.png'
    const original = RmDocument.empty(authorUuid)
    applyOps(original, { shapes: [] }, [{
        type: 'insert-image', assetUuid, filename,
        vertices: [-100, 50, 0, 0, 100, 50, 1, 0, 100, 250, 1, 1, -100, 250, 0, 1],
    }], { authorUuid })
    const ink = saveThroughReader(original.serialize())
    const png = readFileSync('fixtures/test-photo.png')
    const book = zip([
        [id + '.metadata', JSON.stringify({ type: 'DocumentType' })],
        [id + '.content', JSON.stringify({ formatVersion: 1, pages: [sheet] })],
        [id + '/' + sheet + '.rm', ink],
        [id + '/' + sheet + '/' + filename, png],
    ])
    await page.getByLabel('Import files').setInputFiles({ name: 'Picture.rmdoc', buffer: book, mimeType: 'application/zip' })
    await openNotebook(page, 'Picture')
    await expect(page.locator('[data-shape-type=image]')).toHaveCount(1)
    const spot = place(new URL(page.url()).hash)
    if (!spot?.page || spot.kind !== 'app') throw Error('Missing page address')
    expect(spot.id).not.toBe(id)
    expect(spot.page).not.toBe(sheet)
    const relative = spot.id + '/' + spot.page
    await button(page, 'Close').click()
    await withTablet(page, baseURL, relative + '.rm', async ({ native, start, drain, heard }) => {
        const firstHealth = await start()
        await expect.poll(() => heard(spot.id + '.content'), { timeout }).toBe(true)
        const check = () => {
            expect(readFileSync(join(native, relative + '.rm'))).toEqual(ink)
            expect(readFileSync(join(native, relative, filename))).toEqual(png)
            expect(existsSync(join(native, id))).toBe(false)
        }
        check()
        await delivered(firstHealth)
        const count = (await drain(1)).length
        await cleanRestart(await start())
        expect(await drain(2)).toHaveLength(count)
        check()
    })
})

test('the tablet receives the original EPUB, the browser paper and ink addressed to its second sheet', async ({ page, baseURL }) => {
    await createLibrary(page)
    const source = ebook({ picture: readFileSync('fixtures/test-photo.png') })
    await page.getByLabel('Import files').setInputFiles({ name: 'Crossing.epub', buffer: source, mimeType: 'application/epub+zip' })
    await openNotebook(page, 'Crossing')
    await button(page, 'Next page').click()
    await expect(button(page, 'Page 2')).toBeVisible()
    await expect(page.getByTestId('pdf-underlay')).toBeVisible()
    const spot = place(new URL(page.url()).hash)
    if (!spot?.scope || !spot.page || spot.kind !== 'app') throw Error('Missing page address')
    const saved = page.waitForResponse(r => r.ok() && notebookAppend(r.request(), spot.scope!), { timeout })
    await addText(page, 'We crossed here')
    await saved
    const pen = pens(await exported(page))
    expect(pen.length).toBeGreaterThan(0)
    await button(page, 'Close').click()
    const relative = spot.id + '/' + spot.page + '.rm'
    await withTablet(page, baseURL, relative, async ({ native, start, drain, heard }) => {
        const firstHealth = await start()
        const path = join(native, spot.id)
        await expect.poll(() => heard(spot.id + '.content'), { timeout }).toBe(true)
        await expect.poll(() => existsSync(join(native, relative)), { timeout }).toBe(true)
        const paper = readFileSync(path + '.pdf')
        expect(paper.toString('latin1').match(/\/Type\s*\/Page\b/g)).toHaveLength(2)
        const check = () => {
            const content = JSON.parse(readFileSync(path + '.content', 'utf8'))
            expect(content.fileType).toBe('epub')
            expect(content.cPages.pages.find((p: { id: string }) => p.id === spot.page)?.redir.value).toBe(1)
            expect(readFileSync(path + '.pdf')).toEqual(paper)
            expect(readFileSync(path + '.epub')).toEqual(source)
            expect(pens(readFileSync(join(native, relative)))).toEqual(pen)
        }
        check()
        await delivered(firstHealth)
        const notices = await drain(1)
        await cleanRestart(await start())
        expect(await drain(2)).toHaveLength(notices.length)
        check()
    })
})

test('a patterned target and its bound arrow reach the companion before and after a fresh browser edit', async ({ page, browser, baseURL }) => {
    test.setTimeout(200_000)
    const key = await createLibrary(page)
    const name = 'Native paint'
    await createItem(page, name)
    await openEditor(page, name)
    const spot = place(new URL(page.url()).hash)
    if (spot?.kind !== 'app' || !spot.page || !spot.scope) throw Error('Missing notebook page')
    const relative = spot.id + '/' + spot.page + '.rm'
    const committed = (p: Page) => p.waitForResponse(r => r.ok() && notebookAppend(r.request(), spot.scope!), { timeout })
    const created = committed(page)
    const ids = await page.evaluate(() => {
        const { editor } = window as unknown as Debug
        editor.createShape({ type: 'geo', x: -125, y: 114, rotation: 0.17,
            props: { geo: 'arrow-left', w: 112, h: 72, color: 'orange', flipX: true, dash: 'solid', fill: 'pattern' } })
        editor.createShape({ type: 'arrow', x: -15, y: 154,
            props: { color: 'light-violet', dash: 'dashed', size: 'xl', arrowheadEnd: 'diamond',
                bend: -36, start: { x: 0, y: 0 }, end: { x: 139, y: 57 } } })
        const shapes = editor.getCurrentPageShapes()
        const arrow = shapes.find(s => s.type === 'arrow')!
        const geo = shapes.find(s => s.type === 'geo')!
        editor.createBinding({ type: 'arrow', fromId: arrow.id, toId: geo.id,
            props: { terminal: 'start', normalizedAnchor: { x: 1, y: 0.5 }, isExact: false, isPrecise: true, snap: 'none' } })
        return { arrow: String(arrow.id), geo: String(geo.id) }
    })
    const first = await exported(page)
    await created
    await syncEditor(page)
    const marks = pens(first)
    expect(marks.length).toBeGreaterThan(100)
    expect(marks.some(m => m.tag === '84011969e1ff')).toBe(true)
    expect(marks.some(m => m.tag === '8401f485e0ff' && m.width > 2)).toBe(true)
    expect(marks.every(m => m.color === PenColor.HIGHLIGHT && m.tool === Pen.FINELINER_2 && m.tag?.length === 12)).toBe(true)
    await button(page, 'Close').click()
    await withTablet(page, baseURL, relative, async ({ native, tree, start, drain, heard }) => {
        const path = join(native, relative)
        const health = await start()
        await expect.poll(() => heard(spot.id + '.content'), { timeout }).toBe(true)
        await delivered(health)
        expect(readFileSync(path)).toEqual(first)
        const initial = (await drain(1)).length
        const index = (file: Buffer) => Buffer.concat([Buffer.from(relative + '\0\0 '), digest(file)])
        writeFileSync(tree, index(first))
        let changed = first
        await freshEditor(browser, key, name, async other => {
            expect(await exported(other)).toEqual(first)
            const saved = committed(other)
            await other.evaluate(({ arrow, geo }) => {
                const { editor } = window as unknown as Debug
                const target = editor.getShape(geo as ShapeId)
                const [link] = editor.getBindingsFromShape(arrow as ShapeId, 'arrow')
                if (target?.type !== 'geo' || target.props.color !== 'orange' || !target.props.flipX ||
                    link?.toId !== target.id) throw Error('Target, style or binding lost')
                editor.updateShape({ type: 'geo', id: target.id, x: -190, rotation: -0.15,
                    props: { color: 'blue', w: 144, fill: 'solid' } })
            }, ids)
            changed = await exported(other)
            await saved
        })
        await freshEditor(browser, key, name, async other => {
            expect(await exported(other)).toEqual(changed)
            const bound = await other.evaluate(({ arrow, geo }) => {
                const { editor } = window as unknown as Debug
                const target = editor.getShape(geo as ShapeId)
                return target?.type === 'geo' && target.props.color === 'blue' && target.props.flipX &&
                    target.props.w === 144 && editor.getBindingsFromShape(arrow as ShapeId, 'arrow')[0]?.toId === geo
            }, ids)
            expect(bound).toBe(true)
        })
        const next = pens(changed)
        expect(next.some(m => m.tag === '8401e96544ff')).toBe(true)
        expect(next.some(m => m.tag === '84011969e1ff')).toBe(false)
        const arrowPoints = (items: typeof next) => items.filter(m => m.tag === '8401f485e0ff').map(m => m.points)
        expect(arrowPoints(next).length).toBeGreaterThan(1)
        expect(arrowPoints(next)).not.toEqual(arrowPoints(marks))
        const latest = await start()
        await expect.poll(() => digest(readFileSync(path)), { timeout }).toEqual(digest(changed))
        await delivered(latest)
        expect(readFileSync(tree)).toEqual(index(changed))
        expect(await drain(2)).toHaveLength(initial + 1)
        await cleanRestart(await start())
        expect(await drain(3)).toHaveLength(initial + 1)
        expect(readFileSync(path)).toEqual(changed)
    })
})
