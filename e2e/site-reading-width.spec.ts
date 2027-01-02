import { expect, test } from '@playwright/test'
import { home } from './home'

test.beforeEach(home)

test('benchmark bars follow the same edit through each run on desktop and phone', async ({ page }) => {
    await page.goto('/docs/sync-timing')
    await page.getByRole('link', { name: 'walkthrough below' }).click()
    await expect(page.locator(':target')).toHaveText('Where one erased stroke went')
    await page.getByText(/^1\. How did the browser know/).click()
    await expect(page.getByText(/One display check over 3,287/)).toBeVisible()
    await page.getByRole('button', { name: 'LIB p47', exact: true }).click()
    const plot = page.getByRole('region', { name: /^LIB p47 ·/ }).first()
    const clock = plot.getByRole('group', { name: 'Follow this edit' })
    await plot.getByRole('button', { name: /· Edit 7 · Move ·/ }).last().click()
    await expect(clock).toContainText('Weft removed 2 strokes and added 2 strokes')
    await expect(clock).toContainText('The relay stores the encrypted change')
    await expect(clock).toContainText('The tablet installs the page and signals the editor')
    await plot.getByRole('button', { name: /· Edit 14 · Paste PNG ·/ }).last().click()
    await expect(clock).toContainText('The page gained a picture')
    const typing = plot.getByRole('button', { name: /· Edit 15 · Type text ·/ }).last()
    await typing.click()
    await expect(clock).toContainText('The text changed')
    const history = plot.getByRole('table', { name: 'Same edit across runs' })
    await plot.getByText(/^Edit #15 · Type text across/).click()
    await expect(history).toContainText('Outbox checks 190.6 ms')
    await expect(history).toContainText('Wait for reply 201.2 ms')
    await typing.press('ArrowRight')
    await expect(plot.getByRole('button', { name: /· Edit 16 · Format text ·/, pressed: true })).toBeFocused()
    await expect(history).not.toContainText('Outbox checks 190.6 ms')
    await plot.getByText(/^Timing for every step/).click()
    const explain = plot.getByRole('checkbox', { name: 'Explain each step' })
    const save = plot.getByRole('table', { name: 'Browser save', exact: true })
    const meaning = save.getByText(/Turn changed canvas records/)
    await expect(explain).toBeChecked()
    await expect(meaning).toBeVisible()
    await explain.uncheck()
    await expect(meaning).toBeHidden()
    await expect(save.getByRole('rowheader', { name: 'Project edits' })).toBeVisible()
    await explain.check()
    await expect(plot.getByText('Long tasks after upload', { exact: true })).toBeVisible()
    for (const width of [1280, 390, 340]) {
        await page.setViewportSize({ width, height: 850 })
        await expect.poll(() => plot.evaluate(node => {
            const { left, right } = node.getBoundingClientRect()
            return Array.from(node.querySelectorAll('table')).every(table => {
                const box = table.getBoundingClientRect()
                return box.width === 0 || (box.left >= left - 1 && box.right <= right + 1)
            }) && document.documentElement.scrollWidth <= window.innerWidth
        })).toBe(true)
    }
    await page.getByRole('button', { name: 'Mako p1', exact: true }).click()
    await expect(history).not.toBeVisible()
    const mako = page.getByRole('region', { name: /^Mako p1 ·/ }).first()
    await expect(mako).toBeVisible()
    await page.getByLabel('Compare with').selectOption({ label: 'Packed samples' })
    await mako.getByRole('button', { name: /^Packed samples · Edit 13 · Erase/ }).click()
    const erase = mako.getByRole('group', { name: 'Follow this edit' })
    await expect(erase).toContainText('Project edits · 17 ms')
    await expect(erase).toContainText('57.2–112.6 ms')
    await expect(erase).toContainText('25.6 ms after the signal')
})

test('the tab title follows navigation from Docs to the rest of the site', async ({ page }) => {
    const header = page.getByRole('banner')
    await page.goto('/docs/tools')
    await expect(page).toHaveTitle('Packages and tablet tools · weft')
    await header.getByRole('link', { name: 'weft', exact: true }).click()
    await expect(page).toHaveURL(/\/$/)
    await expect(page).toHaveTitle('weft')
    await page.goBack()
    await expect(page).toHaveTitle('Packages and tablet tools · weft')
    await expect(header.getByRole('link', { name: 'Settings', exact: true })).toHaveAttribute('href', '/settings')
    await page.goto('/docs/api')
    await expect(page).toHaveURL(/\/docs\/api$/)
    await expect(page.getByRole('heading', { name: 'API', exact: true })).toBeVisible()
    await header.getByRole('link', { name: 'Setup', exact: true }).click()
    await expect(page).toHaveURL(/\/install$/)
    await expect(page).toHaveTitle('weft')
})

test('the share template uses the light paper theme even when the browser prefers dark', async ({ browser, baseURL }) => {
    const page = await browser.newPage({ baseURL, colorScheme: 'dark' })
    try {
        await page.goto('/share')
        await expect(page.getByRole('heading', { name: 'Shared notebook' })).toBeVisible()
        await expect(page.getByRole('alert')).toContainText('This link is incomplete')
        await expect(page.locator('html')).toHaveCSS('color-scheme', 'light')
        await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(255, 255, 255)')
        await expect(page.locator('body')).toHaveCSS('color', 'rgb(52, 64, 84)')
    } finally { await page.close() }
})

test('the first share paint is light without running the app', async ({ browser, baseURL }) => {
    const page = await browser.newPage({ baseURL, javaScriptEnabled: false, colorScheme: 'dark' })
    try {
        await page.goto('/share')
        await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute('content', 'light')
        await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(255, 255, 255)')
    } finally { await page.close() }
})

for (const width of [320, 390, 799, 800, 900, 1100, 1440]) {
    test(`homepage copy and artwork align with their columns at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 })
        await page.goto('/')
        const hero = page.locator('main img').first()
        await expect(hero).toBeVisible()
        await page.evaluate(() => document.fonts.ready)
        const artwork = (await hero.boundingBox())!
        expect(artwork.width).toBeCloseTo(Math.min(width, 1280) - 32, 0)
        expect(artwork.x).toBeCloseTo((width - artwork.width) / 2, 0)
        for (const paragraph of await page.locator('main > div > p').all()) {
            const copy = (await paragraph.boundingBox())!
            expect(copy.x).toBeCloseTo(artwork.x, 0)
            expect(copy.width).toBeCloseTo(artwork.width, 0)
        }
        const panels = await page.locator('#mac, #sync, #mcp, #paste').evaluateAll(nodes => nodes.map(el => {
            const stage = el.querySelector('.stage')!
            return {
                id: el.id, bounds: el.getBoundingClientRect().toJSON(), stage: stage.getBoundingClientRect().toJSON(),
                text: el.querySelector('.copy p')!.getBoundingClientRect().toJSON(),
                background: getComputedStyle(stage).backgroundImage,
            }
        }))
        expect(panels.map(p => p.id)).toEqual(['mac', 'sync', 'mcp', 'paste'])
        for (const [i, panel] of panels.entries()) {
            expect(Math.min(panel.stage.left, panel.text.left)).toBeCloseTo(artwork.x, 0)
            expect(Math.max(panel.stage.right, panel.text.right)).toBeCloseTo(artwork.x + artwork.width, 0)
            if (i) {
                const gap = panel.bounds.top - panels[i - 1]!.bounds.bottom
                expect(gap).toBeGreaterThanOrEqual(23)
                expect(gap).toBeLessThanOrEqual(41)
            }
        }
        const safari = (await page.locator('#mac img.library').boundingBox())!
        if (width < 800) {
            // The stacked Safari window is centered in its own background.
            const mac = panels[0]!.stage
            const left = safari.x - mac.left
            const right = mac.right - (safari.x + safari.width)
            expect(Math.abs(left - right)).toBeLessThan(1)
            expect(new Set(panels.map(p => p.background)).size).toBe(1)
            expect(panels[0]!.background).not.toBe('none')
            const sync = panels[1]!.stage
            expect(sync.height).toBeLessThan(sync.width * 0.58)
            const sample = (await page.locator('#paste .example').boundingBox())!
            const paste = panels[3]!.stage
            expect(sample.x).toBeGreaterThan(paste.left)
            expect(sample.x + sample.width).toBeLessThan(paste.right)
            expect(sample.y + sample.height).toBeLessThan(paste.bottom - 9)
        } else {
            // Desktop aligns Safari with both tablets, excluding transparent bezel margins.
            const device = (await page.locator('#mcp .device').boundingBox())!
            for (const [bezel, edge] of [[175, 0], [2069, 1]] as const) {
                const x = device.x + device.width * bezel / 2233
                expect(Math.abs(x - (safari.x + safari.width * edge))).toBeLessThan(1)
                const heroEdge = artwork.x + artwork.width * (edge ? 2381 : 90) / 4320
                expect(Math.abs(x - heroEdge)).toBeLessThan(1)
            }
        }
        const feature = page.locator('#mcp')
        const stage = (await feature.locator('.stage').boundingBox())!
        const prompt = (await feature.getByRole('button', { name: /Replay the drawing/ }).boundingBox())!
        const copy = (await feature.locator('.copy').boundingBox())!
        const playback = (await feature.locator('.playback').boundingBox())!
        expect(playback.x).toBeGreaterThan(stage.x + stage.width / 2)
        expect(playback.y + playback.height <= prompt.y || playback.y >= prompt.y + prompt.height).toBe(true)
        expect(stage.x).toBeCloseTo(artwork.x, 0)
        expect(prompt.x).toBeGreaterThan(stage.x)
        expect(prompt.x + prompt.width).toBeLessThanOrEqual(stage.x + stage.width)
        // The drawing switches to an overlaid prompt based on the illustration
        // width. A 799px stacked illustration is wider than the one at 800px.
        if (stage.width <= 565) expect(prompt.y).toBeGreaterThan(stage.y + stage.width * 0.55)
        else expect(prompt.y + prompt.height).toBeCloseTo(stage.y + stage.height * 0.815, 0)
        if (width < 800) expect(copy.y).toBeGreaterThanOrEqual(stage.y + stage.height)
        else expect(copy.x).toBeGreaterThanOrEqual(stage.x + stage.width - 1)
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
    })
}

for (const width of [390, 900, 1100, 1440]) {
    test(`docs and setup align without changing legal page alignment at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 })
        for (const [url, selector] of [
            ['/docs', '.wf-docs-article'],
            ['/install', 'main'],
        ]) {
            expect((await page.goto(url))?.status(), url).toBe(200)
            const content = page.locator(selector)
            await expect(content).toBeVisible()
            const column = (await content.boundingBox())!
            expect(column.width).toBeCloseTo(Math.min(width - 32, 760), 0)
            expect(column.x).toBeCloseTo((width - column.width) / 2, 0)
            expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
        }

        let legalWidth: number | undefined
        for (const url of ['/privacy', '/terms']) {
            expect((await page.goto(url))?.status(), url).toBe(200)
            const article = page.locator('.wf-docs-article')
            await expect(article).toBeVisible()
            await page.evaluate(() => document.fonts.ready)
            const articleWidth = (await article.boundingBox())!.width
            legalWidth ??= articleWidth
            expect(articleWidth).toBeCloseTo(legalWidth, 0)
        }
    })
}

test('compact Docs contents expands in the reading flow and supports keyboard navigation', async ({ page }) => {
    await page.setViewportSize({ width: 650, height: 800 })
    await page.goto('/docs')
    await page.evaluate(() => document.fonts.ready)
    const article = page.locator('.wf-docs-article')
    const top = (await article.boundingBox())!.y
    const browse = page.locator('summary').filter({ hasText: 'Contents' })
    const topics = page.getByRole('navigation', { name: 'Documentation' })
    await expect(topics).toBeHidden()
    await browse.press('Enter')
    await expect(topics.getByRole('link', { name: 'Getting started' })).toHaveAttribute('aria-current', 'page')
    expect((await article.boundingBox())!.y).toBeGreaterThan(top)
    await page.keyboard.press('Escape')
    await expect(topics).toBeHidden()
    await expect(browse).toBeFocused()
    expect((await article.boundingBox())!.y).toBe(top)
    await browse.press('Enter')
    await topics.getByRole('link', { name: 'Library and PDFs' }).press('Enter')
    await expect(page).toHaveURL(/\/docs\/library$/)
    await expect(topics).toBeHidden()
})

test('the self-hosting guide links to published upgrade, backup and tablet instructions', async ({ page }) => {
    await page.goto('/docs/self-hosting')
    const guide = page.locator('.wf-docs-article')
    const topics = page.getByRole('navigation', { name: 'Documentation' })
    await expect(topics.getByRole('link', { name: 'Self-hosting', exact: true })).toHaveCount(1)
    await expect(topics.locator('a[href="/docs/self-hosting-operations"]')).toHaveCount(0)
    const destinations = [
        ['manual upgrade', '/docs/self-hosting-operations#upgrade-a-same-origin-compose-installation', 'Upgrade a same-origin Compose installation'],
        ['enable automatic updates', '/docs/self-hosting-operations#opt-in-to-compatible-self-host-updates', 'Opt in to compatible self-host updates'],
        ['backups and restore', '/docs/self-hosting-operations#back-up-and-restore-the-relay', 'Back up and restore the relay'],
        ['Build the tablet companion', '/docs/self-hosting#build-the-tablet-companion', 'Build the tablet companion'],
    ] as const
    for (const [label, url, heading] of destinations) {
        await guide.getByRole('link', { name: label, exact: true }).click()
        await expect(page).toHaveURL(url)
        await expect(guide.getByRole('heading', { name: heading, exact: true })).toBeVisible()
        if (url.startsWith('/docs/self-hosting-operations')) {
            await expect(guide.getByRole('heading', { name: 'Server maintenance' })).toBeVisible()
            await expect(topics.getByRole('link', { name: 'Self-hosting', exact: true })).toHaveClass(/is-active/)
        }
        await page.goBack()
    }
    await page.goto('/docs/tools#install-a-verified-tablet-release')
    await expect(guide.getByRole('heading', { name: 'Install a verified tablet release' })).toBeVisible()
})

for (const width of [320, 790, 791, 1440]) {
    test(`pricing fits and follows reading order at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 })
        await page.goto('/')
        const pricing = page.getByRole('region', { name: 'Pricing' })
        const cards = pricing.getByRole('article')
        await expect(cards.getByRole('heading')).toHaveText(['Weft', 'Weft+', 'Organizations'])
        await expect(pricing.getByText('Start free. Upgrade anytime in Settings.')).toBeVisible()
        await expect(pricing.getByRole('link', { name: 'Start free' })).toHaveAttribute('href', '/install')
        const plus = cards.nth(1)
        await expect(plus).toContainText('US$5.99')
        await expect(plus).toContainText('US$59.99 per year')
        await expect(plus.getByRole('link')).toHaveCount(0)
        const first = (await cards.first().boundingBox())!
        const second = (await cards.nth(1).boundingBox())!
        if (width <= 790) {
            expect(second.x).toBe(first.x)
            expect(second.y).toBeGreaterThan(first.y)
            expect(second.y).toBeLessThan(first.y + first.height)
        } else {
            expect(second.width).toBeCloseTo(first.width, 0)
            expect(second.height).toBeCloseTo(first.height, 0)
            expect(second.x).toBeLessThan(first.x + first.width)
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
    })
}

for (const { width, javaScriptEnabled, paths } of [
    { width: 320, javaScriptEnabled: false, paths: ['/docs', '/privacy', '/terms', '/blog', '/blog/fuzzing-weft-against-xochitl'] },
    { width: 1440, javaScriptEnabled: true, paths: ['/', '/docs', '/privacy', '/blog', '/blog/how-weft-talks-to-xochitl'] },
]) {
    test(`the X logo links to Weft at ${width}px`, async ({ browser, baseURL }) => {
        const page = await browser.newPage({ baseURL, javaScriptEnabled, viewport: { width, height: 800 },
            colorScheme: javaScriptEnabled ? 'dark' : 'light' })
        try {
            for (const path of paths) {
                await page.goto(path)
                const footer = page.locator('footer.wf-bottombar')
                const link = footer.getByRole('link', { name: 'Weft on X' })
                await expect(link).toHaveAttribute('href', 'https://x.com/weftpage')
                const mark = link.locator('svg[aria-hidden=true]')
                await expect(mark).toBeVisible()
                await expect(mark).toHaveAttribute('viewBox', '0 0 1200 1227')
                const privacy = footer.getByRole('link', { name: 'Privacy', exact: true })
                await expect(mark).toHaveCSS('fill', await privacy.evaluate(node => getComputedStyle(node).color))
                expect((await mark.boundingBox())!.width).toBeLessThan(
                    await privacy.evaluate(node => parseFloat(getComputedStyle(node).fontSize))
                )
                expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(24)
                await expect(link).toHaveText('')
                expect(await footer.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
            }
        } finally { await page.close() }
    })
}

test('Settings replaces Access in the site header on small screens', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 })
    for (const path of ['/', '/install', '/docs', '/privacy', '/terms', '/login']) {
        await page.goto(path)
        const header = page.locator('header.wf-topbar')
        await expect(header.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings')
        await expect(header.getByRole('link', { name: 'Access' })).toHaveCount(0)
        expect(await header.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    }
})

test('the sync guide keeps each diagram readable on a phone and desktop', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    for (const width of [320, 390, 1440]) {
        await page.setViewportSize({ width, height: 820 })
        await page.goto('/docs/sync')
        await expect(page.getByRole('heading', { name: 'How sync works', level: 1 })).toBeVisible()
        await page.evaluate(() => document.fonts.ready)
        const figures = page.locator('.wf-docs-article .wf-figure svg')
        await expect(figures).toHaveCount(16)
        const disclosures = page.locator('.wf-docs-article details')
        await expect(disclosures).toHaveCount(4)
        for (const disclosure of await disclosures.all()) {
            await expect(disclosure).not.toHaveAttribute('open')
            await disclosure.locator('summary').click()
        }
        await expect(figures.last()).toBeVisible()
        for (const figure of await figures.all()) {
            await expect(figure).toHaveAccessibleName((await figure.locator('title').textContent())!)
            await expect(figure).toHaveAccessibleDescription((await figure.locator('desc').textContent())!)
        }
        const issues = await figures.evaluateAll(items => {
            const problems: string[] = []
            for (const figure of items) {
                const { left, top, right, bottom } = figure.getBoundingClientRect()
                const name = figure.querySelector('title')?.textContent ?? ''
                if (!name || !figure.querySelector('desc')?.textContent) problems.push('missing description')
                if (figure.getAnimations({ subtree: true }).length) problems.push('motion in ' + name)
                const labels = Array.from(figure.querySelectorAll('text'), t => t.getBoundingClientRect())
                labels.forEach((r, i) => {
                    if (r.width < 1 || r.height < 10 || r.left < left - 1 || r.right > right + 1 ||
                            r.top < top - 1 || r.bottom > bottom + 1)
                        problems.push(name + ' clips label ' + i)
                    if (labels.slice(i + 1).some(s =>
                        r.left < s.right && r.right > s.left && r.top < s.bottom && r.bottom > s.top))
                        problems.push(name + ' overlapping labels')
                })
            }
            return problems
        })
        expect(issues).toEqual([])
        await expect(page.getByRole('img', { name: 'A new key for the same save' })).toBeVisible()
        await expect(page.getByRole('img', { name: 'Delivery numbers and History order' })).toBeVisible()
        await expect(page.locator('.wf-docs-article details pre')).toContainText('"want"')
        await expect(page.locator('.wf-docs-article img')).toHaveCount(0)
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    }
})

test('only the visible diagram animates, for at most five seconds', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.setViewportSize({ width: 1280, height: 760 })
    await page.goto('/docs/sync')
    const snapshots = page.getByRole('img', { name: /Logarithmic spacing/ })
    const active = () => snapshots.evaluate(e => e.getAnimations({ subtree: true }).map(animation =>
        Number(animation.effect?.getComputedTiming().endTime)))
    await expect(page.locator('.wf-figure.in-view').first()).toBeVisible()
    expect(await active()).toEqual([])
    const overview = page.getByRole('img', { name: 'Two edits through the encrypted relay' })
    await expect(overview).toBeVisible()
    await expect(overview.locator('.wf-send-tablet')).toHaveText('T8')
    await expect(overview.locator('.wf-send-browser')).toHaveText('B6')
    expect(await page.locator('.wf-figure svg').evaluateAll(items =>
        items.filter(svg => svg !== items[0]).flatMap(svg => svg.getAnimations({ subtree: true })))).toHaveLength(0)
    await snapshots.scrollIntoViewIfNeeded()
    await expect.poll(async () => (await active()).length).toBeGreaterThan(0)
    expect((await active()).every(ms => ms > 0 && ms < 5000)).toBe(true)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await expect.poll(active).toEqual([])
})
