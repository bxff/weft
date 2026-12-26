import { expect } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { ebook } from '../fixtures/epub'
import { commit } from './v3'
import { addText, button, createLibrary, login, openNotebook, test, unlock } from './notebook'

test.use({ serviceWorkers: 'block', trace: 'off', screenshot: 'off', video: 'off' })
const file = (name: string, buffer: Buffer) => ({ name, buffer, mimeType: 'application/epub+zip' })

test('EPUB imports keep the original and the same ink coordinates on a fresh browser', async ({ page, browser }) => {
    const code = await createLibrary(page)
    const book = ebook({ picture: await readFile('fixtures/test-photo.png') })
    let layouts = 0, commits = 0
    page.on('worker', worker => { if (worker.url().includes('epub.worker')) layouts++ })
    await page.route(commit, async route => {
        if ((await route.fetch()).ok()) commits++
        return route.abort()
    })
    await page.getByLabel('Import files').setInputFiles(file('River.EPUB', book))
    await expect(button(page, 'Retry import')).toBeVisible()
    expect(commits).toBe(1)
    await page.unroute(commit)
    await button(page, 'Retry import').click()
    await expect(button(page, 'River')).toBeEnabled()
    expect(layouts).toBe(1)
    await expect(page.locator('.wf-library-card')).toHaveCount(1)
    await button(page, 'Actions for River').click()
    const saved = page.waitForEvent('download')
    await page.getByRole('menuitem', { name: 'Download original EPUB' }).click()
    expect(await readFile(await (await saved).path())).toEqual(book)
    await openNotebook(page, 'River')
    const paper = page.getByTestId('pdf-underlay')
    await expect(paper).toBeVisible()
    const first = await paper.getAttribute('src')
    await button(page, 'Next page').click()
    await expect(button(page, 'Page 2')).toBeVisible()
    await expect(paper).not.toHaveAttribute('src', first!)
    await expect(paper).toBeVisible()
    const second = await paper.getAttribute('src')
    await addText(page, 'Meet here')
    await button(page, 'Close').click()
    await expect(button(page, 'River')).toBeEnabled()
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, 'River')
        await expect(peer.getByTestId('pdf-underlay')).toBeVisible()
        if (await button(peer, 'Page 1').isVisible()) await button(peer, 'Next page').click()
        await expect(button(peer, 'Page 2')).toBeVisible()
        await expect(peer.getByTestId('pdf-underlay')).toHaveAttribute('src', second!)
        await expect(peer.locator('[data-shape-type=text]').filter({ hasText: 'Meet here' })).toHaveCount(1)
    } finally { await peer.close() }
})

test('unavailable EPUBs skip the bad document and never fetch a remote resource', async ({ page }) => {
    await createLibrary(page)
    const outside: string[] = []
    await page.route('https://outside.invalid/**', route => { outside.push(route.request().url()); return route.abort() })
    await page.getByLabel('Import files').setInputFiles([
        file('Protected.epub', ebook({ encrypted: true })),
        file('Fixed.epub', ebook({ fixed: true })),
        file('Missing.epub', ebook({ missing: true })),
        file('Old.epub', ebook({ appleFixed: true })),
        file('Vector.epub', ebook({ picture: await readFile('fixtures/test-photo.png'),
            extra: '<svg><image href="../pics/small.png"/><path d="M0,0L1,1"/></svg>' })),
        file('External.epub', ebook({ extra: '<img src="https://outside.invalid/cover.jpg"/>' })),
        file('Valid.epub', ebook({ extra: '<script src="https://outside.invalid/script.js"/><p>Read to the end.</p>' })),
    ])
    await expect(button(page, 'Valid')).toBeEnabled()
    await expect(page.locator('.wf-library-card')).toHaveCount(1)
    const issue = page.getByRole('alert')
    for (const name of ['Protected.epub', 'Fixed.epub', 'Missing.epub', 'Old.epub', 'Vector.epub', 'External.epub'])
        await expect(issue).toContainText(name)
    await openNotebook(page, 'Valid')
    await expect(page.getByTestId('pdf-underlay')).toBeVisible()
    expect(outside).toEqual([])
})

test('preformatted lines, numbered lists, CDATA and raster covers render like their expanded forms', async ({ page }) => {
    await createLibrary(page)
    const picture = await readFile('fixtures/test-photo.png')
    const markup = '<pre>North  25\nSouth  14</pre><p><![CDATA[A & B]]></p><ol start="3"><li><p>Ferry</p></li><li>Road</li></ol>'
    const literal = '<pre>North  25</pre><pre>South  14</pre><p>A &amp; B</p><p>3. Ferry</p><p>4. Road</p>'
    await page.getByLabel('Import files').setInputFiles([
        file('First.epub', ebook({ picture, extra: markup, svgCover: true })),
        file('Second.epub', ebook({ picture, extra: literal })),
    ])
    await expect(button(page, 'Second')).toBeEnabled()
    const paper = page.getByTestId('pdf-underlay')
    const last = async (name: string, count: number) => {
        await openNotebook(page, name)
        await expect(paper).toBeVisible()
        for (let i = 2; i <= count; ++i) {
            const before = await paper.getAttribute('src')
            await button(page, 'Next page').click()
            await expect(button(page, 'Page ' + i)).toBeVisible()
            await expect(paper).not.toHaveAttribute('src', before!)
            await expect(paper).toBeVisible()
        }
        const image = await paper.getAttribute('src')
        await button(page, 'Close').click()
        return image
    }
    const reference = await last('Second', 2)
    expect(reference?.length).toBeGreaterThan(1000)
    expect(await last('First', 3)).toEqual(reference)
})
