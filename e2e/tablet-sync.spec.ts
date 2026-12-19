import { tabletFixture } from './v3'
import { expect } from '@playwright/test'
import { button, createItem, createLibrary, test } from './notebook'

test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off', hasTouch: true })

test('the tablet report opens above Library tools without flashing the Free explanation', async ({ page, baseURL }) => {
    await createLibrary(page)
    await createItem(page, 'Journal')
    const tablet = await tabletFixture(page, baseURL!)
    const stdout = await tablet('status')
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const [awake, onlyCopies] = stdout.trim().split('\n')
    let secondTablet = false, report: string | undefined
    const online = crypto.randomUUID()
    let holder: string | undefined = online
    const waiting = { device: crypto.randomUUID(), ageMs: null, sealed: null }
    await page.route('**/api/encrypted/**', async route => {
        const req = route.request()
        const url = new URL(req.url())
        if (url.pathname.endsWith('/events')) return route.continue()
        if (url.pathname.endsWith('/status')) await gate
        if (url.pathname.endsWith('/window')) {
            const { scopes } = req.postDataJSON()
            return route.fulfill({ json: { free: true, limit: 1024 ** 3, paused: false, capacity: false,
                ...(scopes.length && holder && { holders: { [scopes[0]]: holder } }),
                status: scopes.length ? [[scopes[0], 'tablet']] : [] }, headers: { 'x-weft-window': '1' } })
        }
        const response = await route.fetch()
        if (url.pathname.endsWith('/status')) {
            const actual = { ...(await response.json())[0], device: online }
            const other = report ? { device: waiting.device, ageMs: 1000, sealed: report } : waiting
            return route.fulfill({ response, json: secondTablet ? [other, actual] : [actual] })
        }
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
    await expect(panel).toContainText(/Local copies to sync\s*16/)
    const help = panel.getByRole('button', { name: /Local copies to sync/ })
    const explanation = panel.getByText(/in reMarkable’s folder on your tablet/)
    await help.press('Enter')
    await expect(explanation).toBeVisible()
    await help.press('Enter')
    await expect(explanation).toBeHidden()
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
    await expect(panel).toContainText(/Local copies to sync\s*16/)
    await page.context().setOffline(false)
    await expect(trigger).toBeVisible()
    await button(page, 'Trash').click()
    await expect(button(page, 'Old')).toBeVisible()

    secondTablet = true
    await page.goto('/library')
    const multi = button(page, '2 tablets')
    const devices = panel.locator('summary')
    const checkAlignment = async (open: boolean) => {
        const positions = await panel.evaluate(node => {
            const center = (el: Element) => {
                const { x, y, width, height } = el.getBoundingClientRect()
                return { x: x + width / 2, y: y + height / 2 }
            }
            const close = center(node.querySelector('button')!)
            const devices = Array.from(node.querySelectorAll('summary'), summary => {
                const [ring, name, state, arrow] = Array.from(summary.children, center)
                return { ring, name, state, arrow }
            })
            return { close, devices }
        })
        for (const { ring, name, state, arrow } of positions.devices) {
            expect(arrow!.x).toBeCloseTo(positions.close.x, 0)
            for (const el of [ring, state, arrow]) expect(el!.y).toBeCloseTo(name!.y, 0)
        }
        if (open) {
            const name = (await devices.nth(1).locator('.device-name').boundingBox())!
            const state = (await devices.nth(1).locator('.device-state').boundingBox())!
            const info = (await panel.locator('.breakdown').nth(1).boundingBox())!
            expect(info.x).toBeCloseTo(name.x, 0)
            expect(info.x + info.width).toBeCloseTo(state.x + state.width, 0)
        }
    }
    await expect(multi).toBeVisible()
    await expect(page.locator('[data-tablet-sync] > button')).toHaveCount(1)
    for (const [index, width] of widths.entries()) {
        expect(await layout(width)).toEqual(before[index])
        const label = (await multi.boundingBox())!
        if (width >= 640) {
            const bar = (await tools.boundingBox())!
            expect(label.y + label.height / 2).toBeCloseTo(bar.y + bar.height / 2, 0)
        }
        await multi.tap()
        await expect(devices.first()).toContainText(/Tablet 1\s*Waiting/)
        await expect(devices.nth(1)).toContainText(/Tablet 2\s*Online/)
        await expect(devices.nth(1)).toContainText('242 synced · 16 local copies to sync')
        await expect(panel.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '242')
        await expect(devices.nth(1).getByText('1 tablet-only file')).toBeVisible()
        await expect(devices.first()).not.toContainText('tablet-only')
        await expect(panel.getByRole('progressbar')).toHaveAttribute('aria-valuemax', '243')
        await expect(free).toHaveCount(1)
        await expect(panel).toBeInViewport({ ratio: 1 })
        if (width < 640) {
            const sheet = (await panel.boundingBox())!
            expect(sheet.y + sheet.height).toBeCloseTo(720, 0)
            expect(sheet.y).toBeGreaterThan((await tools.boundingBox())!.y + 48)
        }
        await checkAlignment(false)
        await devices.nth(1).tap()
        await expect(panel.getByText('Last report')).toBeVisible()
        await expect(panel).toContainText(/Local copies to sync\s*16/)
        await expect(panel.locator('.breakdown').nth(1)).toContainText(/Tablet only\s*1/)
        await expect(devices.nth(1).getByText('1 tablet-only file')).toBeHidden()
        await checkAlignment(true)
        await help.tap()
        await expect(explanation).toBeVisible()
        await help.tap()
        await expect(explanation).toBeHidden()
        await devices.nth(1).tap()
        await button(page, 'Close tablet sync').tap()
        await expect(panel).toBeHidden()
    }
    await multi.hover()
    await expect(panel).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()

    holder = waiting.device
    await page.reload()
    await multi.tap()
    await expect(devices.first().getByText('1 tablet-only file')).toBeVisible()
    await expect(devices.nth(1)).not.toContainText('tablet-only')
    report = awake
    await page.reload()
    await multi.tap()
    await expect(devices.first()).toContainText(/Tablet 1\s*Awake/)
    await devices.first().press('Enter')
    await devices.nth(1).press('Enter')
    await expect(panel.locator('time').filter({ visible: true })).toHaveCount(2)
    const rings = panel.getByRole('progressbar')
    await expect(rings.first()).toHaveAttribute('aria-valuemax', '13')
    await expect(rings.nth(1)).toHaveAttribute('aria-valuemax', '242')
    await expect(panel.locator('.breakdown').first()).toContainText(/Tablet only\s*1/)
    await expect(panel.locator('.breakdown').nth(1)).not.toContainText('Tablet only')
    await page.context().setOffline(true)
    await expect(button(page, 'Browser offline')).toBeVisible()
    await expect(panel).toBeVisible()
    await expect(panel).not.toContainText(/online|awake/i)
    await expect(panel.locator('time')).toHaveCount(2)
    await page.context().setOffline(false)
    await devices.first().press('Escape')
    await expect(multi).toBeFocused()
    await expect(panel).toBeHidden()
    report = onlyCopies
    for (holder of [crypto.randomUUID(), 'not-a-device-id', undefined]) {
        await page.reload()
        await multi.tap()
        await expect(devices.first()).toContainText('1 local copy to sync')
        await expect(rings.first()).not.toHaveAttribute('aria-valuemax')
        await expect(rings.first()).toHaveAttribute('aria-valuetext', /1 local copy to sync/)
        await expect(panel).toContainText(/Tablet only · Device unknown\s*1/)
        await expect(panel.locator('details').getByText(/tablet[- ]only/i)).toHaveCount(0)
    }
})
