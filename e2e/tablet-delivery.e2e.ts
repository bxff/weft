import { expect, type Page } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { place } from '../apps/web/src/lib/library-link'
import { crdtId, Pen, PenColor, RmDocument } from '../packages/rm-format/src/index'
import { RefResolver } from '../packages/sync-engine/src/refs'
import { addText, button, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'
import { notebookAppend } from './v3'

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

// The profile and notebooks only exist on this test's private loopback relay.
// A private bus replaces the editor endpoint. The daemon, relay and web app
// are the release builds. No firmware, real profile or system bus is used.
// These authors sort before and after the browser's authors. The first
// insertion can renumber earlier slots, even though the same pens are live.
for (const [order, authorUuid] of [
    ['first', '00000000-0000-4000-8000-000000000001'],
    ['last', 'ffffffff-ffff-4fff-bfff-ffffffffffff'],
] as const) test(`browser label to tablet and native pen to two readers, pen author sorts ${order}`, async ({ page, browser, baseURL }) => {
    test.setTimeout(130_000)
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
        const recovery = await createLibrary(page)
        const name = 'Delivery'
        await createItem(page, name)
        await openNotebook(page, name)
        await expect.poll(() => !!place(new URL(page.url()).hash)?.page).toBe(true)
        const spot = place(new URL(page.url()).hash)
        if (!spot?.scope || !spot.page || spot.kind !== 'app') throw Error('Missing page address')
        const relative = spot.id + '/' + spot.page + '.rm'
        const file = join(native, relative)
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
        const health = await start()
        await expect.poll(() => {
            if (companion?.exitCode != null) throw Error('The companion stopped at initial download')
            return existsSync(file) ? pens(readFileSync(file)) : []
        }, { timeout }).toEqual(first)
        await page.goto('/library')
        await openNotebook(page, name)
        await expect.poll(() => notices.includes(spot.id + '.content'), { timeout }).toBe(true)
        const firstFile = readFileSync(file)
        // Give the tablet an entry for a different drawing, then make a real
        // edit. Files may have landed, but the editor must not reload yet.
        const unrelated = index(Buffer.from('unrelated page'))
        writeFileSync(tree, unrelated)
        const second = 'After'
        await page.keyboard.press('Escape')
        expect(await save(second)).toBe(stream)
        const latest = pens(await exported(page))
        expect(latest.length).toBeGreaterThan(first.length)
        await expect.poll(() => pens(readFileSync(file)), { timeout }).toEqual(latest)
        await expect.poll(async () => (await (await fetch(health)).json()).indexMismatches, { timeout })
            .toBeGreaterThan(0)
        expect(readFileSync(tree)).toEqual(unrelated)
        expect(await drain(1)).toHaveLength(0)
        writeFileSync(tree, index(firstFile))
        await start()
        await expect.poll(() => notices.includes(relative), { timeout }).toBe(true)
        const installed = readFileSync(file)
        expect(readFileSync(tree)).toEqual(index(installed))
        expect(pens(installed)).toEqual(latest)

        const doc = RmDocument.parse(installed)
        doc.appendLine({
            kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLUE, timestamp: crdtId(0, 0), moveId: null,
            thicknessScale: 2, startingLength: 0,
            points: [0, 1, 2].map(i => ({ x: 240 + i, y: 310 + i, speed: 0, width: 20, direction: 0, pressure: 128 })),
        }, { authorUuid })
        const edited = Buffer.from(doc.serialize())
        const expected = pens(edited)
        expect(expected.length).toBe(latest.length + 1)
        writeFileSync(join(root, 'new-pen'), edited)
        renameSync(join(root, 'new-pen'), file)
        writeFileSync(tree, index(edited))
        await expect.poll(async () => pens(await exported(page)), { timeout, intervals: [500, 1000] }).toEqual(expected)
        let canonical: Buffer
        const context = await browser.newContext({ baseURL, serviceWorkers: 'block' })
        try {
            const fresh = await context.newPage()
            await login(fresh)
            await unlock(fresh, recovery)
            await openNotebook(fresh, name)
            const labels = fresh.locator('.tl-shape[data-shape-type=text]')
            await expect.poll(async () => (await labels.allTextContents()).map(s => s.trim()).sort()).toEqual(['After', 'First'])
            canonical = await exported(fresh)
            expect(pens(canonical)).toEqual(expected)
        } finally {
            await context.close()
        }
        // The second edit was made locally. Only a different physical
        // encoding needs another install and reload on this tablet.
        await expect.poll(() => digest(readFileSync(file)), { timeout }).toEqual(digest(canonical))
        await expect.poll(() => readFileSync(tree), { timeout }).toEqual(index(canonical))
        const normalized = !canonical.equals(edited)
        expect(normalized).toBe(order === 'first')
        // The index is durable *before* the daemon emits its signal.
        // Stopping at the index write would manufacture a crash here.
        const reloads = normalized ? 2 : 1
        await expect.poll(() => refreshes().length, { timeout }).toBe(reloads)
        const matched = await drain(2)
        expect(matched).toHaveLength(reloads)
        for (const signal of matched) expect(signal).toContain('"' + spot.id + '"')
    } finally {
        await stop(companion)
        await stop(monitor)
        await stop(bus)
        rmSync(root, { force: true, recursive: true })
    }
})
