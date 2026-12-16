import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { expect } from '@playwright/test'
import { button, createItem, createLibrary, test } from './notebook'

test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off', hasTouch: true })

test('the tablet report opens above Library tools without flashing the Free explanation', async ({ page, baseURL }) => {
    await createLibrary(page)
    await createItem(page, 'Journal')
    await page.getByRole('link', { name: 'Settings' }).click()
    await button(page, 'Add tablet').click()
    const save = page.waitForEvent('download')
    await button(page, 'Save tablet profile').click()
    const file = await (await save).path()
    await promisify(execFile)(homedir() + '/.bun/bin/bun', ['--no-env-file', '-e', `
        import { init, Library, MemoryStorage } from './device/revisions/client'
        import { Vault, Kind } from './device/target/revisions/weft_revisions.js'
        await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
        const [origin, file] = process.argv.slice(-2)
        const { sync, directory } = await Bun.file(file).json()
        const { token } = await (await fetch(origin + '/api/login', { method: 'POST',
            body: JSON.stringify({ password: 'browser-fixture' }) })).json()
        const key = JSON.stringify({ version: 2, relay: origin, library: directory.library,
            key: directory.key, revision: directory.from })
        const owner = await Library.recover(key, origin, async () => token, new MemoryStorage())
        await owner.add(['', 'trash'].map(parent => ({ document: crypto.randomUUID(),
            metadata: JSON.stringify({ type: 'CollectionType', parent, visibleName: parent ? 'Old' : 'Fieldwork' }) })))
        owner.close()
        const body = Vault.from_hex(directory.library, directory.key)
            .seal(Kind.TabletStatus, Uint8Array.of(3, 0, 0, 0, 242, 0, 0, 0, 16))
        const response = await fetch(origin + '/api/encrypted/' + directory.library + '/status', {
            method: 'PUT', body, headers: { 'x-device-token': sync.token } })
        if (!response.ok) throw Error('Could not send tablet status')
    `, baseURL!, file])
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/encrypted/**', async route => {
        const req = route.request()
        const url = new URL(req.url())
        if (url.pathname.endsWith('/status')) await gate
        if (url.searchParams.has('window')) {
            const { scopes } = req.postDataJSON()
            return route.fulfill({ json: { free: true, limit: 1024 ** 3, paused: false, capacity: false,
                status: scopes.length ? [[scopes[0], 'tablet']] : [] }, headers: { 'x-weft-window': '1' } })
        }
        const response = await route.fetch()
        await route.fulfill({ response, headers: { ...response.headers(), 'x-weft-window': '1' } })
    })
    await page.goto('/library')
    const held = button(page, 'Not syncing')
    await expect(held).toBeVisible()
    const free = page.getByText(/50 days/).filter({ visible: true })
    const folder = button(page, 'Fieldwork')
    const tools = page.getByRole('group', { name: 'Library tools' })
    const layout = async (width: number) => {
        await page.setViewportSize({ width, height: 720 })
        return [await tools.boundingBox(), await folder.boundingBox()]
    }
    const widths = [320, 390, 400, 401, 430, 640, 1440]
    const before = []
    for (const width of widths) before.push(await layout(width))
    try {
        await expect(free).toBeHidden({ timeout: 500 })
    } finally { release() }
    const trigger = page.getByRole('button', { name: /Tablet online/ })
    const panel = page.getByRole('group', { name: 'Tablet sync details' })
    await expect(trigger).toBeVisible()
    for (const [index, width] of widths.entries()) expect(await layout(width)).toEqual(before[index])
    await expect(tools.getByRole('button', { name: 'Trash' })).toBeVisible()
    const toolbar = (await tools.boundingBox())!
    const toggle = (await trigger.boundingBox())!
    expect(toggle.y + toggle.height / 2).toBeCloseTo(toolbar.y + toolbar.height / 2, 0)
    await trigger.hover()
    await expect(panel).toHaveCSS('background-color', 'rgb(255, 255, 255)')
    await expect(panel).toContainText(/reMarkable pending\s*16/)
    await expect(panel.getByText('Last report')).toBeVisible()
    await expect(panel.locator('time')).toHaveAttribute('datetime', /T.*Z$/)
    await expect(panel.getByRole('link', { name: 'Upgrade' })).toHaveCount(0)
    await expect(free).toBeVisible()
    await expect(panel).toContainText(/Synced with Weft\s*242/)
    await expect(panel).toContainText(/Tablet only\s*1/)
    expect((await panel.boundingBox())!.height).toBeLessThan(140)
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await page.mouse.move(0, 0)
    for (const width of [320, 390, 640, 1440]) {
        await page.setViewportSize({ width, height: 720 })
        await trigger.tap()
        await expect(panel).toBeVisible()
        const box = (await panel.boundingBox())!
        expect(box.x).toBeGreaterThanOrEqual(0)
        expect(box.x + box.width).toBeLessThanOrEqual(width)
        expect(await panel.evaluate(node => {
            const { x, y, width, height } = node.getBoundingClientRect()
            return node.contains(document.elementFromPoint(x + width / 2, y + height / 2))
        })).toBe(true)
        await trigger.tap()
        await expect(panel).toBeHidden()
    }
    await trigger.focus()
    await trigger.press('Enter')
    await expect(panel).toBeVisible()
    await page.mouse.click(2, 2)
    await expect(panel).toBeHidden()
    await page.context().setOffline(true)
    await page.getByRole('button', { name: /Browser offline/ }).tap()
    await expect(panel).toContainText(/reMarkable pending\s*16/)
    await page.context().setOffline(false)
    await expect(trigger).toBeVisible()
    await button(page, 'Trash').click()
    await expect(button(page, 'Old')).toBeVisible()
})
