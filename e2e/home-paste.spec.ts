import { expect, test } from '@playwright/test'
import { home } from './home'

test.beforeEach(home)

test.use({ serviceWorkers: 'block' })

test('the homepage and the paste guide give the reader the same two lines to copy', async ({ page }) => {
    await page.goto('/#paste')
    const feature = page.getByRole('region', { name: 'Paste and edit diagrams' })
    await feature.locator('code').click()
    const source = 'flowchart LR\nIdea --> Draft --> Publish'
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(source)
    await feature.getByRole('link', { name: /What you can paste/ }).click()
    await expect(page).toHaveURL(/\/docs\/editing#paste-on-the-canvas$/)
    const section = page.getByRole('heading', { name: 'Paste on the canvas' })
    await expect(section).toBeInViewport()
    await expect(page.locator('main h2').filter({ hasText: /paste/i })).toHaveCount(1)
    await expect(page.locator('main #paste-from-tldraw')).toHaveCount(1)
    const files = page.locator('main li').filter({ hasText: 'reMarkable files' })
    await expect(files).toContainText('.rm')
    await expect(files).toContainText('.rmdoc')
    await expect(files).toContainText('complete notebook for photos')
    expect(await page.locator('main pre code').first().innerText()).toBe(source)
})

test('the paste example keeps both arrows attached during a drag and keyboard edits', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/#paste')
    const feature = page.getByRole('region', { name: 'Paste and edit diagrams' })
    const draft = feature.getByRole('button', { name: 'Move Draft' })
    const replay = feature.getByRole('button', { name: 'Paste example' })
    const hint = feature.getByText('Drag “Draft”')
    await expect(hint).toBeVisible()
    const initial = (await draft.boundingBox())!
    const x = initial.x + initial.width / 2
    const y = initial.y + initial.height / 2
    const endpoints = () => feature.evaluate(region =>
        Array.from(region.querySelectorAll('g[marker-end] > path'), (path, i) => {
            const line = path as SVGPathElement
            const end = line.getPointAtLength(i ? 0 : line.getTotalLength())
            return Math.round(end.matrixTransform(line.getScreenCTM()!).y)
        }))
    const aligned = async () => {
        const box = (await draft.boundingBox())!
        const center = Math.round(box.y + box.height / 2)
        expect(await endpoints()).toEqual([center, center])
    }
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 12, y + 62, { steps: 5 })
    await aligned()
    await page.mouse.up()
    await expect(hint).toBeHidden()
    const dropped = (await draft.boundingBox())!
    expect(dropped.y - initial.y).toBeCloseTo(62, 0)
    await draft.press('ArrowUp')
    expect((await draft.boundingBox())!.y).toBeLessThan(dropped.y)
    await aligned()
    await replay.click()
    await expect(hint).toBeVisible()
    expect((await draft.boundingBox())!.y).toBeCloseTo(initial.y, 0)
    await aligned()
})

test.describe('mobile paste demo', () => {
    test.use({ hasTouch: true })

    test('the paste example fits a phone and works by tapping the box', async ({ page }) => {
        await page.setViewportSize({ width: 320, height: 700 })
        await page.emulateMedia({ reducedMotion: 'reduce' })
        await page.goto('/#paste')
        const draft = page.getByRole('button', { name: 'Move Draft' })
        const before = (await draft.boundingBox())!
        await draft.tap()
        const after = (await draft.boundingBox())!
        const replay = (await page.getByRole('button', { name: 'Paste example' }).boundingBox())!
        const code = (await page.locator('#paste code').boundingBox())!
        expect(after.y).toBeGreaterThan(before.y)
        expect(after.y + after.height).toBeLessThan(code.y)
        expect(code.x).toBeGreaterThan(0)
        expect(code.x + code.width).toBeLessThan(replay.x)
        expect(replay.x + replay.width).toBeLessThan(320)
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
    })
})
