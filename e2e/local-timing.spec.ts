import { expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { checkedTiming, type LocalTiming } from '../packages/sync-engine/src/local-timing'
import { addText, button, canvas, createItem, createLibrary, openNotebook, test } from './notebook'
import { directoryId, notebookAppend } from './v3'

test.use({ serviceWorkers: 'block', trace: 'off', screenshot: 'off', video: 'off' })

test('a real edit has private, inspectable timings that can be paused, downloaded and cleared', async ({ page }) => {
    const title = 'PrivateTimingNotebook', content = 'PrivateTimingMessage'
    let leaked = false
    page.on('request', request => {
        if (!request.url().startsWith('http')) return
        const address = new URL(request.url())
        const data = [address.pathname, address.search, JSON.stringify(request.headers()), request.postData()].join(' ')
        if (/weft-local-timing|weft-timings\.json|"stages":|PrivateTimingMessage|PrivateTimingNotebook/.test(data)) leaked = true
    })
    await createLibrary(page)
    await createItem(page, title)
    await openNotebook(page, title)
    await addText(page, content)
    await button(page, 'Close').click()
    await page.getByRole('link', { name: 'Settings' }).click()
    const history = page.locator('#timings')
    const open = () => history.getByText('View timings', { exact: true }).click()
    await open()
    await button(page, 'Pause recording').click()
    await expect(button(page, 'Resume recording')).toBeVisible()
    const edit = history.locator('details details').filter({ hasText: 'Saved' }).first()
    await edit.locator('summary').click()
    await expect(edit.getByText('Rebind', { exact: true })).toBeVisible()
    await expect(edit.locator('time')).toBeVisible()
    const saving = page.waitForEvent('download')
    await button(page, 'Download JSON').click()
    const download = await saving
    expect(download.suggestedFilename()).toBe('weft-timings.json')
    const raw = await readFile(await download.path(), 'utf8')
    expect(raw.includes(title) || raw.includes(content)).toBe(false)
    const saved = JSON.parse(raw) as { rows: LocalTiming[] }
    expect(saved).toEqual({ version: 1, unit: 'ms', rows: saved.rows })
    const { rows } = saved
    expect(rows.some(row => row.result === 'saved' && row.stages.some(([stage]) => stage === 'rebind'))).toBe(true)
    expect(rows).toEqual(rows.map(checkedTiming))
    await page.reload()
    await open()
    await expect(button(page, 'Resume recording')).toBeVisible()
    page.once('dialog', dialog => dialog.accept())
    await button(page, 'Clear history').click()
    await expect(history.getByText('No timings recorded yet.')).toBeVisible()
    await button(page, 'Resume recording').click()
    await expect(button(page, 'Pause recording')).toBeVisible()
    expect(leaked).toBe(false)
})

test('denied timing storage leaves signed edits available after a reload', async ({ page }) => {
    await page.addInitScript(() => {
        const open = IDBFactory.prototype.open
        IDBFactory.prototype.open = function (this: IDBFactory, ...args: Parameters<typeof open>) {
            if (args[0] === 'weft-local-timing') throw new DOMException('Denied', 'SecurityError')
            return open.apply(this, args)
        }
    })
    await createLibrary(page)
    await createItem(page, 'Storage control')
    await openNotebook(page, 'Storage control')
    await addText(page, 'Survives reload')
    await button(page, 'Close').click()
    await expect(button(page, 'Storage control')).toBeVisible()
    await page.reload()
    await openNotebook(page, 'Storage control')
    await expect(page.locator('.tl-shape[data-shape-type=text]').filter({ hasText: 'Survives reload' })).toHaveCount(1)
    await button(page, 'Close').click()
    await page.getByRole('link', { name: 'Settings', exact: true }).click()
    await page.getByText('View timings', { exact: true }).click()
    await expect(page.locator('#timings')).toContainText('Local timing history is unavailable.')
})

async function savedRows(page: Page) {
    await button(page, 'Close').click()
    await page.getByRole('link', { name: 'Settings', exact: true }).click()
    await page.getByText('View timings', { exact: true }).click()
    const file = page.waitForEvent('download')
    await button(page, 'Download JSON').click()
    const { rows } = JSON.parse(await readFile(await (await file).path(), 'utf8')) as { rows: LocalTiming[] }
    expect(rows).toEqual(rows.map(checkedTiming))
    return rows.filter(row => row.result === 'saved').reverse()
}

async function signed(page: Page, edit: () => Promise<unknown>) {
    const directory = directoryId(page)
    const [reply] = await Promise.all([page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok()), edit()])
    expect(reply.request().postDataJSON().saves).toHaveLength(1)
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
}

test('trusted body Paste and Cut include real clipboard waits and keyboard and menu replay keep their kind',
    async ({ page, context, browserName }) => {
        test.skip(browserName !== 'chromium', 'Uses trusted clipboard reads and writes')
        await context.grantPermissions(['clipboard-read', 'clipboard-write'])
        await createLibrary(page)
        await createItem(page, 'Timing coverage')
        await openNotebook(page, 'Timing coverage')
        await canvas(page).click()
        const label = page.locator('.tl-shape:not(.tl-shape-background)[data-shape-type=text]')
        await page.evaluate(() => navigator.clipboard.writeText('Hello 24'))
        const gate = await page.evaluateHandle(() => {
            let release!: () => void
            const state = { started: [] as string[], blocked: '', release: () => release() }
            const block = (kind: string) => new Promise<void>(resolve => {
                release = resolve
                state.blocked = kind
            })
            for (const type of ['paste', 'cut', 'keydown'] as const) window.addEventListener(type, e => {
                if (!e.isTrusted) return
                if (e instanceof KeyboardEvent) {
                    if (e.target !== document.body || !(e.ctrlKey || e.metaKey)) return
                    if (e.code === 'KeyV' || e.code === 'KeyX') state.started.push(e.code)
                    if (e.code === 'KeyZ') state.started.push(e.shiftKey ? 'redo' : 'undo')
                } else state.started.push(type)
            }, true)
            const read = navigator.clipboard.read.bind(navigator.clipboard)
            const write = navigator.clipboard.write.bind(navigator.clipboard)
            navigator.clipboard.read = async () => {
                const items = await read()
                await block('paste')
                return items
            }
            navigator.clipboard.write = async items => {
                await write(items)
                await block('cut')
            }
            return state
        })
        // The SDK accepts commands via document.body, even with the DOM
        // focus outside its container. Keep the same logical editor focused.
        const body = () => page.evaluate(() => {
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
            if (document.activeElement !== document.body) throw Error('Expected body focus')
        })
        const waits: { start: number; release: number }[] = []
        for (const kind of ['paste', 'cut'] as const) {
            if (kind === 'cut') await page.keyboard.press('ControlOrMeta+a')
            await body()
            await signed(page, async () => {
                await page.keyboard.press(kind === 'paste' ? 'ControlOrMeta+v' : 'ControlOrMeta+x')
                await expect.poll(() => gate.evaluate(g => g.blocked)).toBe(kind)
                // The time window lies strictly inside the asynchronous
                // clipboard wait, before the SDK can place or delete anything.
                const start = await page.evaluate(() => Date.now())
                await expect(label).toHaveCount(kind === 'paste' ? 0 : 1)
                await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() =>
                    requestAnimationFrame(() => resolve()))))
                const release = await gate.evaluate(g => { g.release(); return Date.now() })
                expect(release).toBeGreaterThan(start)
                waits.push({ start, release })
            })
            if (kind === 'paste') await expect(label).toHaveText('Hello 24')
            else await expect(label).toHaveCount(0)
        }
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('Hello 24')
        for (const action of ['undo', 'redo'] as const) {
            await body()
            await signed(page, () => page.keyboard.press(action === 'undo' ? 'ControlOrMeta+z' : 'ControlOrMeta+Shift+z'))
            await expect(label).toHaveCount(action === 'undo' ? 1 : 0)
        }
        // Chromium routes the ensuing clipboard event to the selection,
        // which can differ from the element that got the actual shortcut.
        expect(await gate.evaluate(g => g.started)).toEqual(['KeyV', 'paste', 'KeyX', 'cut', 'undo', 'redo'])
        // Empty selection, hence Delete cannot donate its timestamp or label.
        await page.keyboard.press('Delete')
        for (const action of ['Undo', 'Redo']) {
            await page.getByTestId('main-menu.button').click()
            await page.getByRole('menuitem', { name: 'Edit', exact: true }).hover()
            await signed(page, () => page.getByRole('menuitem', { name: new RegExp('^' + action + '\\b') }).click())
            await expect(label).toHaveCount(action === 'Undo' ? 1 : 0)
        }
        const rows = await savedRows(page)
        expect(rows.map(r => r.kind)).toEqual(['paste', 'cut', 'undo', 'redo', 'undo', 'redo'])
        for (const [i, wait] of waits.entries()) {
            const row = rows[i]!
            expect(row.at).toBeLessThanOrEqual(wait.start)
            expect(row.stages[0]![0]).toBe('input')
            expect(row.stages[0]![1]).toBeGreaterThanOrEqual(wait.release - wait.start - 1)
        }
    })

test('a no-op in one editor cannot label typing in the next editor', async ({ page }) => {
    await createLibrary(page)
    await createItem(page, 'First canvas')
    await createItem(page, 'Second canvas')
    await openNotebook(page, 'First canvas')
    await canvas(page).click()
    await page.keyboard.press('Delete')
    await button(page, 'Close').click()
    await openNotebook(page, 'Second canvas')
    await addText(page, 'Before')
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    const label = page.locator('.tl-shape:not(.tl-shape-background)[data-shape-type=text]')
    const id = await label.getAttribute('data-shape-id')
    const b = (await label.boundingBox())!
    await page.mouse.dblclick(b.x + b.width / 2, b.y + b.height / 2)
    await expect(label.locator('.ProseMirror')).toBeFocused()
    await page.keyboard.press('ControlOrMeta+a')
    const input = await page.evaluateHandle(() => {
        const events: number[] = []
        window.addEventListener('beforeinput', e => {
            if (e.isTrusted && e instanceof InputEvent && e.inputType === 'insertText') events.push(Date.now())
        }, true)
        return events
    })
    // An acknowledged upload can still say "Saved in this browser" while
    // the focused editor defers the incoming handoff. Require the actual
    // signed append before Escape, then let the status catch up.
    const directory = directoryId(page)
    const [reply] = await Promise.all([
        page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok()),
        page.keyboard.insertText('After'),
    ])
    expect(reply.request().postDataJSON().saves).toHaveLength(1)
    await expect(label.locator('.ProseMirror')).toBeFocused()
    // While focused, tldraw has a read-only rendition and the editor.
    await expect(label.locator('.ProseMirror')).toHaveText('After')
    const events = await input.jsonValue()
    expect(events).toHaveLength(1)
    await page.keyboard.press('Escape')
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    const rows = (await savedRows(page)).filter(row => row.at >= events[0]!)
    expect(rows.map(row => row.kind)).toEqual(['text'])
    expect(rows[0]!.stages[0]![0]).toBe('input')
    await page.goto('/library')
    await openNotebook(page, 'Second canvas')
    await expect(label).toHaveAttribute('data-shape-id', id!)
    await expect(label).toHaveText('After')
})
