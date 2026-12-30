import { expect, type Page } from '@playwright/test'
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { once } from 'node:events'
import { zip } from '../fixtures/archive'
import { ebook } from '../fixtures/epub'
import { applyOps } from '../packages/sync-engine/src/apply-ops'
import { place } from '../apps/web/src/lib/library-link'
import { flowSeeds } from '../scripts/flow-seeds'
import { type CrdtId, crdtId, Pen, PenColor, RmDocument, uuidToBytesLE, writeBlocks } from '../packages/rm-format/src/index'
import { RM_SCALE } from '../packages/rm-ink/src/pen'
import { RefResolver } from '../packages/sync-engine/src/refs'
import { addText, button, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'
import { directoryId, notebookAppend } from './v3'
import { relayLink } from './relay-link'
import { coldReceiver } from './cold-receiver'
import { saveThroughReader } from './page-resave'

test.use({ serviceWorkers: 'block', trace: 'off', screenshot: 'off', video: 'off' })

const digest = (page: Buffer) => createHash('sha256').update(page).digest()
const timeout = 30_000

function pens(page: Buffer) {
    const doc = RmDocument.parse(page)
    const refs = new RefResolver(doc)
    return [...doc.tree().walk()].flatMap(([id, item]) => {
        if (item.kind !== 'line') return []
        const ref = refs.toRef(id)
        if (!ref) throw Error('Line without an author')
        return [{ id: ref, color: item.color, tool: item.tool, width: item.thicknessScale, points: item.points }]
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
    history: string
    library: string
    start: () => Promise<string>
    drain: (boot: number) => Promise<string[]>
    refreshes: (path?: string) => string[]
    heard: (path: string) => boolean
    exited: () => boolean
}

async function withTablet(page: Page, baseURL: string | undefined, relative: string, run: (device: Delivery) => Promise<void>, receiver?: string) {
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
        const settings = JSON.parse(data.toString())
        if (settings.sync.relay !== baseURL) throw Error('Unexpected relay in test profile')
        if (receiver) {
            if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(receiver)) throw Error('Private receiver required')
            settings.sync.relay = receiver
        }
        writeFileSync(config, receiver ? JSON.stringify(settings) : data, { mode: 0o600, flag: 'wx' })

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
        const refreshes = (path = relative) => notices.split(/(?=^signal )/m).filter(m =>
            m.includes('member=documentFinished') && m.includes(path))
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
        const library = settings.directory.library
        const history = join(root, 'history-' + library + '-' + settings.sync.replica)
        await run({ root, native, tree, history, library, start, drain, refreshes,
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
        const context = await browser.newContext({ baseURL: baseURL!, serviceWorkers: 'block' })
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

// Keep browser, relay, persistent storage, filesystem watcher and daemon in
// the timed path. Only the native editor's bus endpoint is a stand-in.
const timed = test.extend<{ link: Awaited<ReturnType<typeof relayLink>> }>({
    link: async ({ baseURL }, use) => {
        const link = await relayLink(baseURL!)
        try { await use(link) } finally { await link.close() }
    },
    page: async ({ browser, link }, use) => {
        const page = await browser.newPage({ baseURL: link.origin, serviceWorkers: 'block' })
        try { await use(page) } finally { await page.close() }
    },
})

type Link = Awaited<ReturnType<typeof relayLink>>

async function liveNotebook(page: Page, link: Link, run: (context: {
    root: string; file: string; health: string; canvas: { x: number; y: number; width: number; height: number }
    index(ink: Buffer): void; indexed(ink: Buffer): boolean; refreshes: Delivery['refreshes']; exited: Delivery['exited']
}) => Promise<void>) {
    await createLibrary(page)
    const name = 'Live timing'
    await createItem(page, name)
    await openNotebook(page, name)
    const spot = place(new URL(page.url()).hash)
    if (!spot?.scope || !spot.page || spot.kind !== 'app') throw Error('Missing page address')
    const relative = spot.id + '/' + spot.page + '.rm'
    await button(page, 'Close').click()
    await withTablet(page, link.origin, relative, async ({ root, native, tree, start, refreshes, heard, exited }) => {
        const file = join(native, relative)
        const health = await start()
        await expect.poll(() => existsSync(file) && heard(spot.id + '.content'), { timeout }).toBe(true)
        await delivered(health, 1)
        await page.goto('/library')
        await openNotebook(page, name)
        const entry = (ink: Buffer) => Buffer.concat([Buffer.from(relative + '\0\0 '), digest(ink)])
        const index = (ink: Buffer) => writeFileSync(tree, entry(ink))
        const indexed = (ink: Buffer) => readFileSync(tree).equals(entry(ink))
        index(readFileSync(file))
        const canvas = (await page.locator('.tl-canvas').boundingBox())!
        await run({ root, file, health, canvas, index, indexed, refreshes, exited })
    })
}

function penDocument(doc: RmDocument, authorUuid: string = crypto.randomUUID(), dy = 0) {
    doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLUE, timestamp: crdtId(0, 0), moveId: null,
        thicknessScale: 2, startingLength: 0,
        points: Array.from({ length: 30 }, (_, i) => ({
            x: 240 + i * 8, y: 310 + dy + i * 6, speed: 0, width: 20, direction: 0, pressure: 160,
        })),
    }, { authorUuid })
    return Buffer.from(doc.serialize())
}

timed('a fresh pen stroke reaches the receiver with a directory read still outstanding', async ({ page, link }) => {
    await liveNotebook(page, link, async ({ file, canvas, refreshes }) => {
        const directory = directoryId(page)
        const synced = page.getByText('Synced with Weft.', { exact: true })
        const stroke = async (offset: number) => {
            const x = canvas.x + canvas.width / 2, y = canvas.y + offset
            await page.mouse.move(x, y)
            await page.mouse.down()
            await page.mouse.move(x + 90, y + 30, { steps: 5 })
            await page.mouse.up()
        }
        // Establish an online, verified parent with a normal acknowledgement.
        const initial = refreshes().length
        await page.keyboard.press('d')
        await stroke(160)
        await expect.poll(() => pens(readFileSync(file)).length).toBe(1)
        await expect.poll(() => refreshes().length).toBeGreaterThan(initial)
        await expect(synced).toBeVisible()
        const count = refreshes().length
        const uploads: Record<string, string>[] = []
        page.on('request', request => {
            if (notebookAppend(request, directory)) uploads.push(request.headers())
        })
        let release!: () => void, blocked = false
        const paused = new Promise<void>(resolve => { release = resolve })
        const inventory = '**/api/encrypted/v3/' + directory + '/inventory'
        await page.route(inventory, async route => {
            blocked = true
            await paused
            await route.continue()
        })
        try {
            await page.evaluate(() => window.dispatchEvent(new Event('focus')))
            await expect.poll(() => blocked).toBe(true)
            await stroke(240)
            await expect.poll(() => pens(readFileSync(file)).length).toBe(2)
            await expect.poll(() => refreshes().length).toBeGreaterThan(count)
            expect(uploads).toHaveLength(1)
            expect(uploads[0]!['if-match']).toMatch(/^[0-9a-f]{64}$/)
            expect(uploads[0]!['x-weft-directory']).toMatch(new RegExp('^' + directory + '/[0-9a-f]{64}$'))
            await expect(synced).toBeHidden()
        } finally {
            release()
            await page.unrouteAll({ behavior: 'wait' })
        }
        await expect(synced).toBeVisible()
        expect(uploads).toHaveLength(1)
        expect(pens(await exported(page))).toEqual(pens(readFileSync(file)))
    })
})

timed('a finished native pen save reaches the browser during an unrelated burst', async ({ page, link }) => {
    await liveNotebook(page, link, async ({ root, file, index }) => {
        const edited = penDocument(RmDocument.parse(readFileSync(file)))
        const staging = file + '.working'
        writeFileSync(staging, edited)
        // A different notebook is still being copied. No completed metadata
        // or account file is needed for it to keep the global watcher busy.
        const sibling = join(root, 'xochitl', 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb.content')
        let writes = 0
        const write = () => writeFileSync(sibling, JSON.stringify({ pageCount: ++writes }))
        write()
        const copying = setInterval(write, 25)
        try {
            const start = performance.now()
            renameSync(staging, file)
            index(edited)
            const painted = '[data-weft-ink-ready] canvas[data-weft-paper-pro-ink][data-camera]'
            await page.waitForFunction(selector =>
                document.querySelectorAll('.tl-shape[data-shape-type=draw]').length === 1 &&
                document.querySelector(selector)?.checkVisibility(), painted)
            await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
            const elapsed = Math.round(performance.now() - start)
            console.log('native save during sibling writes to browser paint', elapsed, 'ms')
            expect(writes).toBeGreaterThan(1)
            expect(elapsed).toBeLessThan(500)
            const ink = page.locator(painted)
            expect(await ink.evaluate((canvas: HTMLCanvasElement) => {
                const ctx = canvas.getContext('2d')!
                const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data
                return pixels.some((value, i) => i % 4 === 3 && value > 0 && pixels[i - 1]! > pixels[i - 3]!)
            })).toBe(true)
            expect(pens(await exported(page))).toEqual(pens(edited))
            clearInterval(copying)
            // A longer scene must take over the same layer, once, with
            // the original mark and all eight subsequent marks intact.
            let grown = edited
            for (let i = 1; i <= 8; i++) grown = penDocument(RmDocument.parse(grown), crypto.randomUUID(), 120 * i)
            writeFileSync(staging, grown)
            renameSync(staging, file)
            index(grown)
            await page.waitForFunction(() => document.querySelectorAll('.tl-shape[data-shape-type=draw]').length === 9)
            await expect(ink).toHaveCount(1)
            const centers = pens(grown).map(line => line.points[15]!)
            await expect.poll(() => ink.evaluate((canvas: HTMLCanvasElement, points) => {
                const gl = canvas.getContext('webgl2')
                if (!gl) return 0
                const view = JSON.parse(canvas.dataset.camera!)
                const pixels = new Uint8Array(9 * 9 * 4)
                return points.filter(p => {
                    const x = Math.round(view.x + view.scale * p.x)
                    const y = Math.round(view.y + view.scale * p.y)
                    pixels.fill(0)
                    gl.readPixels(x - 4, canvas.height - y - 5, 9, 9, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
                    return pixels.some((v, i) => i % 4 === 3 && v > 0 && pixels[i - 1]! > pixels[i - 3]!)
                }).length
            }, centers)).toBe(9)
            expect(pens(await exported(page))).toEqual(pens(grown))
        } finally {
            clearInterval(copying)
            rmSync(sibling, { force: true })
        }
    })
})

timed('moving one stroke confirms once even when the notification overtakes its receipt', async ({ page, link }) => {
    timed.setTimeout(60_000)
    const notices: string[] = []
    await page.exposeFunction('sawNotice', (value: string) => { notices.push(value) })
    // Observe the real, authenticated stream alongside the app. No fake
    // frames or inventory responses. A silent stream must fail the test.
    await page.addInitScript(() => {
        const original = window.fetch
        window.fetch = async (...args) => {
            const response = await original(...args)
            if (response.ok && response.url.endsWith('/events')) {
                const reader = response.clone().body!.pipeThrough(new TextDecoderStream()).getReader()
                const browser = window as Window & { sawNotice(value: string): void }
                void (async () => {
                    let buffer = ''
                    while (true) {
                        const { value, done } = await reader.read()
                        if (done) return
                        const events = (buffer + value).split('\n\n')
                        buffer = events.pop()!
                        for (const event of events) {
                            const token = /^data: changed (\d+\.\d+\.[0-9a-f]{64})$/.exec(event)?.[1]
                            if (token) browser.sawNotice(token)
                        }
                    }
                })().catch(() => {}) // navigation aborts the stream
            }
            return response
        }
    })
    await liveNotebook(page, link, async ({ canvas, file, refreshes, index }) => {
        const directory = directoryId(page)
        const synced = page.getByText('Synced with Weft.', { exact: true })
        const x = canvas.x + canvas.width / 2, y = canvas.y + 230
        await page.keyboard.press('d')
        await page.mouse.move(x, y)
        await page.mouse.down()
        await page.mouse.move(x + 90, y + 30, { steps: 5 })
        const saved = page.waitForRequest(r => notebookAppend(r, directory))
        await page.mouse.up()
        const book = (await saved).url().slice(0, -'append'.length)
        const agreement = (tag?: string) => page.waitForResponse(r =>
            r.url() === book + 'agreement' && r.ok() && (!tag || r.request().postDataJSON().tag === tag))
        const initial = agreement()
        await expect.poll(() => pens(readFileSync(file)).length).toBe(1)
        await expect(synced).toBeVisible()
        await initial
        const requests: string[] = []
        page.on('request', request => {
            const path = new URL(request.url()).pathname
            if (notebookAppend(request, directory)) requests.push('append')
            if (path.endsWith('/inventory')) requests.push(path.includes(directory) ? 'directory' : 'notebook')
        })
        await page.keyboard.press('v')
        for (const [rtt, concurrent] of [[0, false], [160, false], [0, true]] as const) {
            // On the shaped link the notification arrives while the regular
            // exchange is still fetching the inventory. Include maintenance
            // and both directions on both connections, up to the comparison.
            link.shape(rtt, 5000)
            await page.keyboard.press('ControlOrMeta+a')
            const box = (await page.locator('.tl-shape[data-shape-type=draw]').boundingBox())!
            const cx = box.x + box.width / 2, cy = box.y + box.height / 2
            await page.mouse.move(cx, cy)
            await page.mouse.down()
            await page.mouse.move(cx + 18, cy + 6, { steps: 5 })
            let release!: () => void
            const pause = new Promise<void>(resolve => { release = resolve })
            let version = '', tag = ''
            await page.route(book + 'inventory', async route => {
                const response = await route.fetch()
                const view = await response.json()
                tag = view.tag
                version = [view.generation, response.headers()['x-weft-revision'], tag].join('.')
                await pause
                await route.fulfill({ response })
            }, { times: 1 })
            const before = pens(readFileSync(file))[0]!.points[0]!
            const count = refreshes().length
            requests.length = 0
            notices.length = 0
            const sent = link.sentBytes(), received = link.receivedBytes()
            try {
                await page.mouse.up()
                await expect.poll(() => notices.includes(version)).toBe(true)
                await expect.poll(() => refreshes().length).toBe(count + 1)
                if (concurrent) {
                    const extra = penDocument(RmDocument.parse(readFileSync(file)))
                    writeFileSync(file + '.pen', extra)
                    renameSync(file + '.pen', file)
                    index(extra)
                    await expect.poll(() => notices.some(value => value !== version)).toBe(true)
                }
            } finally { release() }
            const checked = agreement(concurrent ? undefined : tag)
            if (concurrent) await expect(page.locator('.tl-shape[data-shape-type=draw]')).toHaveCount(2)
            await expect(synced).toBeVisible()
            await (await checked).finished()
            const up = link.sentBytes() - sent, down = link.receivedBytes() - received
            console.log('short move', rtt, 'ms RTT, HTTP bytes up/down', up, down, requests)
            expect(requests.filter(r => r === 'append')).toHaveLength(1)
            if (!concurrent) {
                expect(requests.filter(r => r === 'directory')).toHaveLength(1)
                expect(requests.filter(r => r === 'notebook')).toHaveLength(1)
                // Includes the device status heartbeat when it overlaps.
                expect(up + down).toBeLessThan(20 * 1024)
            } else {
                expect(requests.filter(r => r === 'notebook').length).toBeGreaterThanOrEqual(2)
            }
            const after = pens(readFileSync(file))
            expect(after).toHaveLength(concurrent ? 2 : 1)
            expect(after.some(line => line.points[0]!.x > before.x)).toBe(true)
            expect(pens(await exported(page))).toEqual(after)
        }
    })
})

timed('live latency from pen up to native reload and from tablet save to browser paint', async ({ page, link }) => {
    timed.setTimeout(100_000)
    await liveNotebook(page, link, async ({ root, file, health, canvas, index, indexed, refreshes, exited }) => {
        const x = canvas.x + canvas.width / 2
        await page.keyboard.press('d')
        const draw = async (stroke: number) => {
            const y = canvas.y + 100 + 65 * stroke
            await page.mouse.move(x, y)
            await page.mouse.down()
            await page.mouse.move(x + 90, y + 30, { steps: 5 })
            const start = performance.now()
            await page.mouse.up()
            return start
        }
        const reload = async (count: number, strokes: number, start: number) => {
            let written: number | undefined
            while (refreshes().length === count) {
                if (exited() || performance.now() - start > 15_000) throw Error('No refresh after stroke ' + strokes)
                if (!written && pens(readFileSync(file)).length === strokes) written = performance.now() - start
                await new Promise(resolve => setTimeout(resolve, 4))
            }
            const ms = Math.round(performance.now() - start)
            console.log('stroke', strokes, 'file by', Math.round(written ?? ms), 'ms, reload by', ms, 'ms')
            expect(refreshes()).toHaveLength(count + 1)
            expect(pens(readFileSync(file))).toHaveLength(strokes)
            return ms
        }
        const results: number[] = []
        for (const stroke of [1, 2, 3]) {
            if (stroke === 2)
                link.shape(Number(process.env.WEFT_TEST_RTT_MS ?? 20), Number(process.env.WEFT_TEST_KBPS ?? 5000))
            const count = refreshes().length
            results.push(await reload(count, stroke, await draw(stroke)))
        }
        // The global receipt counter includes enrollment, plus these three edits.
        await delivered(health, 4)
        // Force the native author before the browser author. Once confirmed,
        // native references are remapped to the canonical author slots.
        const edited = penDocument(RmDocument.parse(readFileSync(file)), '00000000-0000-4000-8000-000000000001')
        const canonical = expectedInstall(edited, edited, false)
        expect(canonical.equals(edited)).toBe(false)
        writeFileSync(join(root, 'pen'), edited)
        const saved = performance.now()
        renameSync(join(root, 'pen'), file)
        index(edited)
        await page.waitForFunction(() => document.querySelectorAll('.tl-shape[data-shape-type=draw]').length === 4)
        await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
        const incoming = Math.round(performance.now() - saved)
        console.log('native save to browser paint', incoming, 'ms')
        const rendered = await exported(page)
        expect(pens(rendered)).toEqual(pens(edited))
        expect(rendered.equals(canonical)).toBe(true)
        // Browser paint can precede the native author's slot remap. Match
        // that receipt to its own bytes before measuring the offline edit.
        await delivered(health, 5)
        await expect.poll(() => refreshes().length, { timeout }).toBe(4)
        expect(readFileSync(file).equals(canonical)).toBe(true)
        expect(indexed(canonical)).toBe(true)

        // Sever both directions with a save outstanding. Recovery is measured
        // separately from connected latency. No reload, remount or manual sync.
        const before = refreshes().length
        link.disconnect()
        await page.keyboard.press('d')
        await draw(5)
        await page.waitForTimeout(500)
        expect(pens(readFileSync(file))).toHaveLength(4)
        link.reconnect()
        const recovered = await reload(before, 5, performance.now())
        await delivered(health, 6)
        expect(pens(await exported(page))).toEqual(pens(readFileSync(file)))
        expect(recovered).toBeLessThan(5000)
        for (const ms of [...results, incoming]) expect(ms).toBeLessThan(500)
    })
})

async function preparePaste(page: Page, mouse = false) {
    const args = ['--no-env-file', 'apps/web/bench/paste-selection.ts']
    if (mouse) args.push('--mouse')
    const html = execFileSync(join(homedir(), '.bun/bin/bun'), args,
        { encoding: 'utf8', maxBuffer: 2 << 20 })
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.bringToFront()
    await page.evaluate(value => navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([value], { type: 'text/html' }),
        'text/plain': new Blob(['Ink'], { type: 'text/plain' }),
    })]), html)
}

async function dragDrawing(page: Page, resize: boolean, dx: number, dy: number) {
    await page.keyboard.press('v')
    await page.keyboard.press('ControlOrMeta+a')
    // DOM order is unrelated to paint order. Drag from a central stroke
    // for a move, or use the lower right handle for a resize.
    const { x, y } = await page.locator('.tl-shape[data-shape-type="draw"]').evaluateAll((nodes, resize) => {
        const boxes = nodes.map(node => node.getBoundingClientRect())
        const right = Math.max(...boxes.map(b => b.right))
        const bottom = Math.max(...boxes.map(b => b.bottom))
        if (resize) return { x: right, y: bottom }
        const cx = (Math.min(...boxes.map(b => b.left)) + right) / 2
        const cy = (Math.min(...boxes.map(b => b.top)) + bottom) / 2
        return boxes.map(b => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 }))
            .reduce((a, b) => Math.hypot(a.x - cx, a.y - cy) < Math.hypot(b.x - cx, b.y - cy) ? a : b)
    }, resize)
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y + dy, { steps: 4 })
}

timed('recovering a lost paste receipt does not pin its physical attachment', async ({ page, link }) => {
    timed.skip(process.env.WEFT_TEST_COMPACT_MOVES !== '1', 'Requires a compatible writer and receiver')
    await liveNotebook(page, link, async ({ file, health, canvas }) => {
        const directory = directoryId(page)
        const uploads: string[] = []
        let lost = false
        page.on('request', r => {
            if (r.method() === 'PUT' && r.url().includes('/objects/')) uploads.push(r.url())
        })
        await page.route('**/append', async route => {
            if (lost || !notebookAppend(route.request(), directory)) return route.continue()
            // Let the real relay accept the paste. Drop just its response.
            const response = await route.fetch()
            expect(response.ok()).toBe(true)
            lost = true
            await route.abort('connectionreset')
        })
        await preparePaste(page)
        await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2)
        await page.keyboard.press('ControlOrMeta+v')
        const synced = page.getByText('Synced with Weft.', { exact: true })
        await delivered(health, 2)
        await expect(synced).toBeVisible({ timeout: 30_000 })
        expect(lost).toBe(true)
        expect(uploads).toHaveLength(1)
        // The inventory proves the logical save but a different copy may
        // have been re-encrypted since. Stage once, then reuse on ACK.
        for (const i of [0, 1]) {
            await dragDrawing(page, false, 12, 6)
            await page.mouse.up()
            await delivered(health, 3 + i)
            await expect(synced).toBeVisible()
            expect(uploads).toEqual([uploads[0], uploads[0]])
            expect(pens(await exported(page))).toEqual(pens(readFileSync(file)))
        }
    })
})

timed('a directory race and offline moves reuse the confirmed drawing', async ({ page, link }) => {
    timed.skip(process.env.WEFT_TEST_COMPACT_MOVES !== '1', 'Requires a compatible writer and receiver')
    timed.setTimeout(90_000)
    await liveNotebook(page, link, async ({ file, health, canvas, refreshes }) => {
        const directory = directoryId(page)
        const sizes: number[] = []
        const statuses: number[] = []
        const uploads: string[] = []
        page.on('request', r => {
            if (r.method() === 'PUT' && r.url().includes('/objects/')) uploads.push(r.url())
        })
        page.on('response', r => {
            if (!notebookAppend(r.request(), directory)) return
            statuses.push(r.status())
            if (r.ok()) sizes.push(r.request().postDataJSON().saves.length)
        })
        await preparePaste(page)
        await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2)
        await page.keyboard.press('ControlOrMeta+v')
        await delivered(health, 2)
        const synced = page.getByText('Synced with Weft.', { exact: true })
        await expect(synced).toBeVisible()
        // Undo may allocate fresh native IDs. Preserve every point and
        // brush attribute independently of how those IDs are assigned.
        const marks = (bytes: Buffer) => pens(bytes).map(({ id: _id, ...mark }) => mark)
        const history = [marks(readFileSync(file))]
        // The first resize races a directory update. Exercise the real
        // conditional check, then allow a normal pull and retry.
        let changed = false
        await page.route('**/append', route => {
            const r = route.request(), headers = r.headers()
            if (!changed && notebookAppend(r, directory) && headers['x-weft-directory']) {
                headers['x-weft-directory'] = directory + '/' + '0'.repeat(64)
                changed = true
                return route.continue({ headers })
            }
            return route.continue()
        })
        await dragDrawing(page, true, -60, -34)
        await page.mouse.up()
        await delivered(health, 3)
        await expect(synced).toBeVisible()
        expect(statuses).toEqual([200, 409, 200])
        expect(uploads).toHaveLength(1)
        history.push(marks(readFileSync(file)))
        await page.context().setOffline(true)
        for (let i = 0; i < 2; i++) {
            await dragDrawing(page, false, 12, 6)
            await page.mouse.up()
            await expect(page.getByText('Saved in this browser.', { exact: true })).toBeVisible()
            const local = marks(await exported(page))
            expect(local[0]!.points[0]!.x).toBeGreaterThan(history.at(-1)![0]!.points[0]!.x)
            history.push(local)
        }
        expect(refreshes()).toHaveLength(2)
        await page.context().setOffline(false)
        await delivered(health, 4)
        await expect(synced).toBeVisible()
        expect(sizes).toEqual([1, 1, 2])
        expect(uploads).toHaveLength(1)
        const final = pens(readFileSync(file))
        expect(final).toHaveLength(748)
        expect(pens(await exported(page))).toEqual(final)
        expect(marks(readFileSync(file))).toEqual(history.at(-1))

        // A normal append can fail if a store lost a confirmed object.
        // Simulate the relay response until the same object is staged
        // again. Only the real relay may accept the re-submitted save.
        let refused: string | undefined
        let committed: string | undefined
        await page.route('**/append', route => {
            const request = route.request()
            if (!notebookAppend(request, directory)) return route.continue()
            const [save] = request.postDataJSON().saves
            if (uploads.length === 1) {
                if (!request.headers()['if-match']) refused = save.commitment
                return route.fulfill({ status: 409, json: { error: 'Unavailable encrypted object' } })
            }
            committed = save.commitment
            return route.continue()
        })
        await dragDrawing(page, false, -12, -6)
        await page.mouse.up()
        await delivered(health, 5)
        await expect(synced).toBeVisible()
        expect(refused).toBeTruthy()
        expect(committed).toEqual(refused)
        expect(uploads).toEqual([uploads[0], uploads[0]])
        expect(sizes).toEqual([1, 1, 2, 1])
        expect(pens(await exported(page))).toEqual(pens(readFileSync(file)))
        for (const [i, expected] of history.reverse().entries()) {
            await page.keyboard.press('ControlOrMeta+z')
            await delivered(health, 6 + i)
            await expect(synced).toBeVisible()
            expect(marks(await exported(page))).toEqual(expected)
            expect(marks(readFileSync(file))).toEqual(expected)
        }
    })
})

timed('irregular mouse paths survive two resizes and two translations on the native receiver', async ({ page, link }) => {
    timed.setTimeout(120_000)
    await liveNotebook(page, link, async ({ file, health, canvas, refreshes, exited }) => {
        await preparePaste(page, true)
        link.shape(Number(process.env.WEFT_TEST_RTT_MS ?? 0), Number(process.env.WEFT_TEST_KBPS ?? Infinity))
        const uploads: number[] = []
        const saves: number[] = []
        const directory = directoryId(page)
        page.on('request', r => {
            if (notebookAppend(r, directory)) saves.push(r.postDataBuffer()!.length)
            if (r.method() === 'PUT' && new URL(r.url()).pathname.includes('/objects/'))
                uploads.push(r.postDataBuffer()!.length)
        })
        await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2)
        const timings: number[] = []
        let previous = 0
        for (let i = 0; i < 5; i++) {
            const resize = i === 1 || i === 3
            if (i) await dragDrawing(page, resize, resize ? -56 : 18, resize ? -31 : 6)
            const at = performance.now()
            if (i) await page.mouse.up()
            else await page.keyboard.press('ControlOrMeta+v')
            while (refreshes().length === i) {
                if (exited() || performance.now() - at > timeout) throw Error('No native delivery for gesture ' + i)
                await new Promise(resolve => setTimeout(resolve, 5))
            }
            timings.push(Math.round(performance.now() - at))
            const got = pens(readFileSync(file))
            expect(got).toHaveLength(748)
            // A handle miss can turn a resize into a translation. Check the
            // native result independently before comparing the whole drawing.
            const x = got.map(line => line.points[0]!.x)
            const width = Math.max(...x) - Math.min(...x)
            if (resize) expect(width).toBeLessThan(previous - 10)
            else if (i) expect(Math.abs(width - previous)).toBeLessThan(0.03)
            previous = width
            await delivered(health, i + 2)
            expect(refreshes()).toHaveLength(i + 1)
            expect(pens(await exported(page))).toEqual(got)
        }
        console.log('resize and move ms', timings, 'append bytes', saves, 'object bytes', uploads)
        expect(saves).toHaveLength(5)
        if (process.env.WEFT_TEST_COMPACT_MOVES === '1') {
            expect(uploads).toHaveLength(1)
            expect(uploads[0]).toBeLessThan(180_000)
            for (const n of saves) expect(n).toBeLessThan(4_500)
        }
    })
})

timed('large paste and four real moves reach the native editor with every stroke intact', async ({ page, link }) => {
    timed.setTimeout(120_000)
    await liveNotebook(page, link, async ({ file, health, canvas, refreshes, exited }) => {
        await preparePaste(page)
        link.shape(Number(process.env.WEFT_TEST_RTT_MS ?? 0), Number(process.env.WEFT_TEST_KBPS ?? Infinity))
        let bytes = 0, snapshots = 0
        const uploads: number[] = []
        const saves: number[] = []
        page.on('request', request => {
            const path = new URL(request.url()).pathname
            if (path.endsWith('/append')) {
                const size = request.postDataBuffer()?.length ?? 0
                bytes += size
                saves.push(size)
            }
            if (request.method() === 'PUT' && path.includes('/objects/')) {
                const size = request.postDataBuffer()?.length ?? 0
                snapshots += size
                uploads.push(size)
            }
        })
        const ink = page.locator('.tl-shape[data-shape-type="draw"]')
        await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2)
        const samples: number[] = []
        let original: ReturnType<typeof pens> | undefined
        const zoom = await page.locator('.tl-canvas').evaluate(el => Number(getComputedStyle(el).getPropertyValue('--tl-zoom')))
        expect(zoom).toBeGreaterThan(0)
        for (let i = 0; i < 5; i++) {
            const count = refreshes().length
            if (i) await dragDrawing(page, false, 18, 6)
            const at = performance.now()
            if (i) await page.mouse.up()
            else await page.keyboard.press('ControlOrMeta+v')
            while (refreshes().length === count) {
                if (exited() || performance.now() - at > 30_000) throw Error('No refresh for gesture ' + i)
                await new Promise(resolve => setTimeout(resolve, 5))
            }
            samples.push(Math.round(performance.now() - at))
            const lines = pens(readFileSync(file))
            expect(lines).toHaveLength(748)
            original ??= lines
            if (i) {
                // The drag uses screen pixels. Predict the native translation
                // from camera zoom and pen DPI, independently of either save.
                const dx = i * 18 / (zoom * RM_SCALE), dy = i * 6 / (zoom * RM_SCALE)
                let maxError = 0
                for (const [j, line] of lines.entries()) {
                    const first = original[j]!
                    if (line.color !== first.color || line.tool !== first.tool || line.width !== first.width ||
                        line.points.length !== first.points.length) throw Error('Pen changed at line ' + j)
                    for (const [k, point] of line.points.entries()) {
                        const base = first.points[k]!
                        if (point.width !== base.width || point.pressure !== base.pressure ||
                            point.speed !== base.speed || point.direction !== base.direction)
                            throw Error('Sample changed at ' + j + '/' + k)
                        maxError = Math.max(maxError, Math.abs(point.x - base.x - dx), Math.abs(point.y - base.y - dy))
                    }
                }
                // Native coordinates are saved as 32-bit floats.
                expect(maxError).toBeLessThan(0.01)
            }
            await delivered(health, i + 2) // enrollment, then each gesture
        }
        console.log('paste and move ms', samples, 'append bytes', bytes, 'object bytes', snapshots)
        expect(bytes).toBeGreaterThan(0)
        // On a local link there is no quiet period between these gestures.
        // A checkpoint upload here competes with the next foreground save.
        if (process.env.WEFT_TEST_COMPACT_MOVES === '1') {
            // One encrypted base for the entire run. Include JSON, author
            // and envelope signatures, base64 and all object PUT bodies.
            expect(uploads).toHaveLength(1)
            expect(snapshots).toBeGreaterThan(0)
            expect(snapshots).toBeLessThan(72_000)
            expect(saves).toHaveLength(5)
            for (const n of saves) expect(n).toBeLessThan(2_000)
            expect(bytes + snapshots).toBeLessThan(80_000)
        } else if (!process.env.WEFT_TEST_RTT_MS && !process.env.WEFT_TEST_KBPS) expect(snapshots).toBe(0)
        expect(refreshes()).toHaveLength(5)
        await expect(ink).toHaveCount(748)
        expect(pens(await exported(page))).toEqual(pens(readFileSync(file)))
        if (process.env.WEFT_TEST_STRICT_LATENCY === '1')
            for (const ms of samples) expect(ms).toBeLessThan(500)
    })
})

timed('an offline edit reaches a second browser after a slow 748-shape download',
    async ({ page, browser, link }) => {
        timed.setTimeout(120_000)
        const code = await createLibrary(page)
        const name = 'Slow reconnect'
        await createItem(page, name)
        await openNotebook(page, name)
        const directory = directoryId(page)
        const peer = await browser.newPage({ baseURL: link.origin, serviceWorkers: 'block' })
        try {
            await page.context().setOffline(true)
            await addText(page, 'Hello 24')
            await expect(page.getByText('Saved in this browser.', { exact: true })).toBeVisible()
            const local = pens(await exported(page))
            expect(local.length).toBeGreaterThan(0)
            await login(peer)
            await unlock(peer, code)
            await openNotebook(peer, name)
            await preparePaste(peer)
            const surface = (await peer.locator('.tl-canvas').boundingBox())!
            await peer.mouse.move(surface.x + surface.width / 2, surface.y + surface.height / 2)
            const saved = peer.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok())
            await peer.keyboard.press('ControlOrMeta+v')
            await saved
            await expect(peer.getByText('Synced with Weft.', { exact: true })).toBeVisible()
            const remote = pens(await exported(peer))
            expect(remote).toHaveLength(748)

            // Shape actual TCP connections, with production sync timers. The
            // browser has to pull the earlier save before it sends its own.
            await page.bringToFront()
            const kbps = Number(process.env.WEFT_RECONNECT_KBPS ?? 140)
            const start = link.receivedBytes()
            link.shape(80, kbps)
            let accepted = 0
            page.on('response', r => { if (notebookAppend(r.request(), directory) && r.ok()) accepted++ })
            const at = performance.now()
            const posted = page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok(), { timeout: 90_000 })
            await page.context().setOffline(false)
            try { await posted }
            finally {
                console.log('Reconnect', kbps, 'kbps', Math.round(performance.now() - at), 'ms,',
                    link.receivedBytes() - start, 'bytes,', accepted, 'appends')
                link.shape(0, Infinity)
            }
            await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible({ timeout: 12_000 })
            await peer.bringToFront()
            await expect(peer.locator('.tl-shape[data-shape-type=text]')).toHaveText('Hello 24', { timeout: 12_000 })
            const sort = (lines: ReturnType<typeof pens>) => lines.sort((a, b) =>
                a.id.authorUuid.localeCompare(b.id.authorUuid) || a.id.clock - b.id.clock)
            const expected = sort([...remote, ...local])
            for (const tab of [peer, page]) {
                await tab.bringToFront()
                expect(sort(pens(await exported(tab)))).toEqual(expected)
            }
            expect(accepted).toBe(1)
        } finally { await peer.close() }
    })

function nativeImport(i: number) {
    return {
        doc: crypto.randomUUID(), page: crypto.randomUUID(), name: 'Local import ' + i,
        ink: penDocument(RmDocument.empty(crypto.randomUUID()), fixture(1).authorUuid, i * 100),
    }
}

function publishImport(root: string, native: string, book: ReturnType<typeof nativeImport>) {
    const dir = join(native, book.doc)
    mkdirSync(dir)
    writeFileSync(dir + '.content', JSON.stringify({ fileType: 'notebook', formatVersion: 2,
        cPages: { pages: [{ id: book.page, idx: { value: 'aa' } }] } }))
    writeFileSync(dir + '.metadata', JSON.stringify({ type: 'DocumentType', visibleName: book.name, parent: '' }))
    writeFileSync(join(root, 'incoming'), book.ink)
    renameSync(join(root, 'incoming'), join(dir, book.page + '.rm'))
}

test('fresh and queued native pen saves pass two stalled initial registrations', async ({ page, baseURL }) => {
    test.setTimeout(80_000)
    await createLibrary(page)
    const initial = [0, 1, 2].map(nativeImport)
    const fresh = nativeImport(3)
    const blocked = new Set<string>()
    let directory: string
    const link = await coldReceiver(baseURL!, new Set(), scope => {
        if (scope === directory) return false
        if (blocked.size < 2) blocked.add(scope)
        return blocked.has(scope)
    })
    try {
        await withTablet(page, baseURL, fresh.doc + '.content', async ({ root, native, history, library, start }) => {
            directory = library
            for (const book of initial) publishImport(root, native, book)
            const health = await start()
            await expect.poll(() => link.waiting.size, { timeout: 8000 }).toBe(2)
            await expect.poll(async () => (await (await fetch(health)).json()).historyPending).toBe(0)
            await page.goto('/library')
            const verify = async (book: typeof fresh) => {
                await openNotebook(page, book.name)
                await expect(page.locator('.tl-shape[data-shape-type=draw]')).toHaveCount(pens(book.ink).length, { timeout })
                expect(pens(await exported(page))).toEqual(pens(book.ink))
                expect(readFileSync(join(native, book.doc, book.page + '.rm'))).toEqual(book.ink)
                await button(page, 'Close').click()
            }
            publishImport(root, native, fresh)
            await expect(button(page, fresh.name)).toBeVisible({ timeout: 8000 })
            await verify(fresh)
            for (const book of initial) await expect(button(page, book.name)).toHaveCount(0)

            // Opaque stream IDs reveal no document order. Edit all three
            // in turn. The queued book must appear. A held book's journal
            // must grow without cancelling its request. Read only lengths.
            const bytes = () => [...blocked].reduce((n, id) => n + statSync(join(history, id, 'saves.v3')).size, 0)
            let promoted = 0
            for (const book of initial) {
                const before = bytes()
                book.ink = penDocument(RmDocument.parse(book.ink), fixture(1).authorUuid, 450)
                writeFileSync(join(root, 'pen'), book.ink)
                renameSync(join(root, 'pen'), join(native, book.doc, book.page + '.rm'))
                await expect.poll(async () => bytes() > before || await button(page, book.name).isVisible(),
                    { timeout: 8000 }).toBe(true)
                if (bytes() > before) continue
                await verify(book)
                promoted++
            }
            expect(promoted).toBe(1)
            expect(link.waiting).toEqual(blocked)
            expect(link.held).toHaveLength(2)
            link.release()
            for (const book of initial) {
                await expect(button(page, book.name)).toBeVisible({ timeout })
                await verify(book)
            }
        }, link.origin)
    } finally { await link.close() }
})

for (const mixed of [false, true]) test(mixed
    ? 'a new notebook syncs both ways during stalled registrations and cold reads'
    : 'a new notebook survives unrelated cold reads, a missing native photo and restart', async ({ page, browser, baseURL }) => {
    test.setTimeout(100_000)
    const code = await createLibrary(page)
    const browserStreams = new Set<string>()
    async function create(name: string) {
        const post = page.waitForRequest('**/api/encrypted/v3/commit')
        await createItem(page, name)
        const items = (await post).postDataJSON().items as { stream: string, tag: string | null }[]
        for (const item of items) browserStreams.add(item.stream)
        return items.find(item => item.tag === null)!.stream
    }
    const cold = new Set<string>()
    const documents: string[] = []
    for (let i = 0; i < (mixed ? 2 : 7); i++) {
        const name = 'Cold ' + i
        cold.add(await create(name))
        const href = await button(page, name).getAttribute('href')
        const card = place(new URL(href!, page.url()).hash)
        if (card?.kind !== 'app') throw Error('Expected notebook address')
        documents.push(card.id)
    }
    // Two downloads plus two *valid* local registrations can exhaust all
    // four transfers. Either side may start first. A book missing a photo
    // fails validation before its upload and cannot exercise this case.
    const imports = (mixed ? [0, 1] : [0]).map(nativeImport)
    const link = await coldReceiver(baseURL!, cold, scope => mixed && !browserStreams.has(scope))
    const a = crypto.randomUUID(), sheet = crypto.randomUUID()
    const placed = crypto.randomUUID(), delayed = crypto.randomUUID()
    const source = RmDocument.empty(crypto.randomUUID())
    for (const [i, assetUuid] of [placed, delayed].entries()) {
        const x = i * 290
        applyOps(source, { shapes: [] }, [{
            type: 'insert-image', assetUuid, filename: assetUuid + '.png',
            vertices: [x, 50, 0, 0, x + 220, 50, 1, 0, x + 220, 250, 1, 1, x, 250, 0, 1],
        }], { authorUuid: crypto.randomUUID() })
    }
    const ink = penDocument(source)
    const png = readFileSync('fixtures/test-photo.png')
    try {
        await withTablet(page, baseURL, a + '.content', async ({ root, native, tree, start, drain, refreshes }) => {
            if (mixed) for (const book of imports) publishImport(root, native, book)
            const directory = join(native, a, sheet)
            const original = join(directory, placed + '.png')
            const missing = join(directory, delayed + '.png')
            mkdirSync(directory, { recursive: true })
            writeFileSync(join(native, a + '.metadata'), JSON.stringify({ type: 'DocumentType', visibleName: 'Late photo', parent: '' }))
            writeFileSync(join(native, a + '.content'), JSON.stringify({ fileType: 'notebook', formatVersion: 2, cPages: { pages: [{ id: sheet, idx: { value: 'aa' } }] } }))
            writeFileSync(directory + '.rm', ink)
            writeFileSync(original, png)
            const intact = () => {
                expect(readFileSync(directory + '.rm')).toEqual(ink)
                expect(readFileSync(original)).toEqual(png)
            }
            const health = await start()
            const pending = async () => (await (await fetch(health)).json()).registrationPending
            await expect.poll(pending, { timeout: 8000 }).toBe(1)
            await expect.poll(() => link.waiting.size, { timeout: 8000 }).toBeGreaterThanOrEqual(3)
            const blocked = new Set(link.waiting)
            if (mixed) {
                expect([...blocked].some(id => cold.has(id))).toBe(true)
                expect([...blocked].some(id => !browserStreams.has(id))).toBe(true)
            }
            await page.goto('/library')
            const { syncTimings: baseline, reloadReceipts } = await (await fetch(health)).json()
            const startAt = performance.now()
            const stream = await create('Foreground')
            await openNotebook(page, 'Foreground')
            const spot = place(new URL(page.url()).hash)
            if (!spot?.page || spot.kind !== 'app') throw Error('Missing page address')
            const path = spot.id + '/' + spot.page + '.rm'
            const file = join(native, path)
            const canvas = (await page.locator('.tl-canvas').boundingBox())!
            await page.keyboard.press('d')
            const x = canvas.x + canvas.width / 2, y = canvas.y + 160
            await page.mouse.move(x, y)
            await page.mouse.down()
            await page.mouse.move(x + 80, y + 60, { steps: 7 })
            await page.mouse.move(x + 120, y - 10, { steps: 4 })
            const appended = page.waitForResponse(r => r.ok() && r.url().endsWith('/' + stream + '/append'))
            const before = refreshes(path).length
            const at = performance.now()
            await page.mouse.up()
            await appended
            const received = performance.now()
            const written = () => existsSync(file) && pens(readFileSync(file)).length === 1
            let installed = 0
            try {
                await expect.poll(() => {
                    if (!written()) return false
                    installed ||= performance.now()
                    return refreshes(path).length > before
                }, { timeout: 6000, intervals: [5, 10, 20] }).toBe(true)
            } finally {
                const reads = link.reads.filter(s => s.scope === stream)
                console.log('receiver cold', link.waiting.size, 'new to first request ms', reads[0] ? Math.round(reads[0].start - startAt) : 'waiting',
                    'stroke to append', Math.round(received - at), 'to file', installed ? Math.round(installed - at) : 'waiting',
                    'reload notice', installed && refreshes(path).length > before ? Math.round(performance.now() - at) : 'waiting',
                    'receiver reads', reads.map(r => [r.op, Math.round(r.start - at), r.end && Math.round(r.end - at)]))
            }
            // Only this book can reload while the others are held. Count the
            // initial blank restore as well as its separate ink notification.
            expect(refreshes(spot.id + '.metadata')).not.toHaveLength(0)
            await delivered(health, reloadReceipts + refreshes(spot.id).length)
            expect(link.waiting.size).toBe(3)
            const timing = (await (await fetch(health)).json()).syncTimings
            const stages = ['liveQueue', 'exchange', 'replay', 'install', 'dbus']
            console.log('receiver stage totals during new book (us)', Object.fromEntries(stages.map(stage =>
                [stage, timing[stage].totalUs - baseline[stage].totalUs])))
            expect(timing.liveQueue.count).toBeGreaterThan(baseline.liveQueue.count)
            expect(await pending()).toBe(1)
            expect(existsSync(missing)).toBe(false)
            intact()
            const browserInk = pens(await exported(page))
            expect(browserInk).toHaveLength(1)
            expect(pens(readFileSync(file))).toEqual(browserInk)
            // A lower author UUID moves the native pen into a new slot.
            // Browser paint can precede the confirmed page and index rewrite.
            const edited = penDocument(RmDocument.parse(readFileSync(file)), fixture(mixed ? 1 : 0).authorUuid)
            const target = expectedInstall(edited, edited, false)
            expect(!target.equals(edited)).toBe(!mixed)
            const index = (bytes: Buffer) => Buffer.concat([Buffer.from(path + '\0\0 '), digest(bytes)])
            const firstBoot = refreshes(spot.id).length + Number(!mixed)
            const all = pens(edited)
            expect(all).toHaveLength(2)
            writeFileSync(join(root, 'pen'), edited)
            renameSync(join(root, 'pen'), file)
            writeFileSync(tree, index(edited))
            await expect(page.locator('.tl-shape[data-shape-type=draw]')).toHaveCount(2, { timeout })
            const exportedPen = await exported(page)
            expect(pens(exportedPen)).toEqual(all)
            expect(exportedPen).toEqual(target)
            // Only Foreground can reload while the other books are held.
            await expect.poll(() => refreshes(spot.id).length, { timeout }).toBe(firstBoot)
            await delivered(health, reloadReceipts + firstBoot)
            expect(readFileSync(file)).toEqual(target)
            expect(readFileSync(tree).includes(index(target))).toBe(true)
            expect(await pending()).toBe(1)
            intact()
            expect(link.waiting.size).toBe(3)
            if (!mixed) {
                // A new pen save on the running tablet needs its first
                // publication even if all three cold reads are still held.
                await button(page, 'Close').click()
                const active = imports[0]!
                await expect(button(page, 'Foreground')).toBeVisible()
                await expect(button(page, active.name)).toHaveCount(0)
                publishImport(root, native, active)
                await expect(button(page, active.name)).toBeVisible({ timeout: 8000 })
                await openNotebook(page, active.name)
                expect(pens(await exported(page))).toEqual(pens(active.ink))
            }
            // Cancelling, cycling or exceeding the transfer budget cannot
            // count as serving the active book alongside the original work.
            expect(link.waiting).toEqual(blocked)
            expect(link.held).toHaveLength(3)
            link.release()
            writeFileSync(missing, png)
            await expect.poll(pending, { timeout }).toBeUndefined()
            await expect.poll(() => documents.every(doc => existsSync(join(native, doc + '.content'))), { timeout }).toBe(true)
            if (mixed) {
                await button(page, 'Close').click()
                for (const incoming of imports) await expect(button(page, incoming.name)).toBeVisible({ timeout })
            }
            await drain(1)
            expect(refreshes(spot.id)).toHaveLength(firstBoot)
            await cleanRestart(await start())
            await drain(2)
            expect(refreshes(spot.id)).toHaveLength(firstBoot)
            expect(documents.every(doc => existsSync(join(native, doc + '.content')))).toBe(true)
            intact()
            expect(readFileSync(missing)).toEqual(png)
            expect(pens(readFileSync(file))).toEqual(all)
            expect(readFileSync(file)).toEqual(target)
            expect(readFileSync(tree).includes(index(target))).toBe(true)
            const other = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
            try {
                await login(other)
                await unlock(other, code)
                await openNotebook(other, 'Foreground')
                await expect(other.locator('.tl-shape[data-shape-type=draw]')).toHaveCount(2)
                expect(pens(await exported(other))).toEqual(all)
                await button(other, 'Close').click()
                await openNotebook(other, 'Late photo')
                await expect(other.locator('.tl-shape[data-shape-type=image]')).toHaveCount(2)
                expect(pens(await exported(other))).toEqual(pens(ink))
                for (const incoming of imports) {
                    await button(other, 'Close').click()
                    await openNotebook(other, incoming.name)
                    expect(pens(await exported(other))).toEqual(pens(incoming.ink))
                    expect(readFileSync(join(native, incoming.doc, incoming.page + '.rm'))).toEqual(incoming.ink)
                }
            } finally { await other.close() }
        }, link.origin)
    } finally { await link.close() }
})
