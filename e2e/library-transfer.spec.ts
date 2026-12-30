import { expect, type Request } from '@playwright/test'
import { addText, button, canvas, createItem, createLibrary, login, openNotebook, test, unlock } from './notebook'
import { APPEND_TYPE } from '../apps/cloud/src/pack-codec'
import { appendedSaves, directoryId, notebookAppend } from './v3'

test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' })

test('a relay rollback retries the same signed stroke using the advertised format', async ({ page, browser }) => {
    const code = await createLibrary(page)
    await createItem(page, 'Mixed versions')
    await openNotebook(page, 'Mixed versions')
    const directory = directoryId(page)
    const attempts: { type: string; id: string; size: number }[] = []
    let legacy = false
    await page.route('**/inventory', async route => {
        if (!legacy) return route.continue()
        const response = await route.fetch()
        const headers = response.headers()
        delete headers['x-weft-append']
        await route.fulfill({ response, headers })
    })
    await page.route('**/append', async route => {
        const r = route.request()
        if (!notebookAppend(r, directory)) return route.continue()
        const type = r.headers()['content-type']!
        const rows = appendedSaves(r)
        expect(rows).toHaveLength(1)
        attempts.push({ type, id: rows[0]!.commitment, size: r.postDataBuffer()!.length })
        if (legacy) return route.continue()
        legacy = true
        // An old relay knows only the JSON parser, even though this tab
        // successfully negotiated binary just before the rollback.
        const response = await route.fetch({ headers: { ...r.headers(), 'content-type': 'application/json' } })
        expect(response.status()).toBe(400)
        await route.fulfill({ response })
    })
    const box = (await canvas(page).boundingBox())!
    const x = box.x + box.width / 2
    await page.keyboard.press('d')
    await page.mouse.move(x, box.y + 200)
    await page.mouse.down()
    await page.mouse.move(x + 80, box.y + 230, { steps: 5 })
    await page.mouse.up()
    await expect.poll(() => attempts.length, { timeout: 12_000 }).toBe(2)
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    expect(attempts.map(a => a.type)).toEqual([APPEND_TYPE, 'application/json'])
    expect(attempts[0]!.id).toEqual(attempts[1]!.id)
    expect(attempts[0]!.size).toBeLessThan(attempts[1]!.size)
    const peer = await browser.newPage()
    try {
        await login(peer)
        await unlock(peer, code)
        await openNotebook(peer, 'Mixed versions')
        await expect(peer.locator('.tl-shape[data-shape-type=draw]')).toHaveCount(1)
    } finally { await peer.close() }
})

test('a returning browser sends its offline edit after another browser changes the library key',
    async ({ page, browser }) => {
        let replacements = 0
        const count = (r: Request) => {
            if (r.url().endsWith('/replace')) replacements++
        }
        page.on('request', count)
        const initial = await createLibrary(page)
        await createItem(page, 'Field notes')
        const away = await browser.newPage()
        away.on('request', count)
        try {
            await login(away)
            await unlock(away, initial)
            await openNotebook(away, 'Field notes')
            const directory = directoryId(away)
            await away.context().setOffline(true)
            await addText(away, 'Recorded before the change')
            await expect(away.getByText('Saved in this browser.', { exact: true })).toBeVisible()
            await away.goto('about:blank')

            await page.goto('/settings')
            await button(page, 'Advanced recovery').click()
            await button(page, 'Change library key').click()
            const replacement = await page.getByTestId('recovery-code').innerText()
            const key = page.waitForEvent('download')
            await button(page, 'Save new key').click()
            const picker = page.waitForEvent('filechooser')
            await button(page, 'Choose key and switch').click()
            await (await picker).setFiles(await (await key).path())
            await expect(page.getByText('Key changed.', { exact: false })).toBeVisible()

            await away.context().setOffline(false)
            const generations = new Set<number>()
            away.on('request', request => {
                if (notebookAppend(request, directory))
                    for (const save of appendedSaves(request)) generations.add(save.generation)
            })
            await away.goto('/library')
            await unlock(away, replacement)
            await openNotebook(away, 'Field notes')
            const text = '.tl-shape[data-shape-type=text]'
            await expect(away.locator(text)).toHaveText('Recorded before the change')
            await expect(away.getByText('Synced with Weft.', { exact: true })).toBeVisible({ timeout: 12_000 })
            expect([...generations]).toEqual([1])

            const fresh = await browser.newPage()
            try {
                await login(fresh)
                await unlock(fresh, replacement)
                await openNotebook(fresh, 'Field notes')
                await expect(fresh.locator(text)).toHaveText('Recorded before the change')
                expect(replacements).toBe(0)
            } finally { await fresh.close() }
        } finally { await away.close() }
    })

test('an enrolled library resumes checks on either side of a single atomic key change',
    async ({ page, browser, baseURL }) => {
        await createLibrary(page)
        await createItem(page, 'Folder', 'folder')
        const books = new Set<string>()
        page.on('request', request => {
            if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/encrypted/v3/commit')
                for (const item of request.postDataJSON().items) books.add(item.stream)
        })
        for (const name of ['Alpha', 'Beta', 'Gamma']) await createItem(page, name)
        const href = await button(page, 'Alpha').getAttribute('href')
        const directory = new URL(href!, baseURL).hash.slice(1).split('/')[0]
        expect(directory).toMatch(/^[a-f0-9]{32}$/)
        books.delete(directory!)
        expect(books.size).toBe(3)
        await page.getByRole('link', { name: 'Settings' }).click()
        await button(page, 'Advanced recovery').click()

        let writes = 0
        let pause = true
        const phases = [new Set<string>(), new Set<string>()]
        await page.route('**/api/encrypted/v3/*/inventory', async route => {
            const stream = new URL(route.request().url()).pathname.split('/')[4]!
            // Each notebook can also have a separate private draft catalogue.
            if (books.has(stream)) {
                const seen = phases[writes]!
                if (!seen.has(stream) && seen.size === 1 && pause) return route.fulfill({ status: 503 })
                seen.add(stream)
            }
            return route.continue()
        })
        await page.route('**/api/account/library', async route => {
            const request = route.request()
            if (request.method() !== 'POST' || !request.postDataJSON()?.rotate) return route.continue()
            writes++
            const response = await route.fetch()
            expect(response.ok()).toBe(true)
            pause = true
            return route.fulfill({ status: 502, body: '' }) // accepted, reply lost
        })
        await button(page, 'Change library key').click()
        await expect(button(page, 'Resume key change')).toBeEnabled()
        await expect(page.getByText('1 of 3 notebooks checked')).toBeVisible()
        expect(writes).toBe(0)
        await page.reload()
        await button(page, 'Advanced recovery').click()
        await expect(page.getByText('1 of 3 notebooks checked')).toBeVisible()
        pause = false
        await button(page, 'Resume key change').click()
        const code = await page.getByTestId('recovery-code').innerText()
        const key = page.waitForEvent('download')
        await button(page, 'Save new key').click()
        const picker = page.waitForEvent('filechooser')
        await button(page, 'Choose key and switch').click()
        await (await picker).setFiles(await (await key).path())
        await expect(page.getByRole('alert')).toContainText('Couldn’t confirm the change.')
        await expect(page.getByText('1 of 3 notebooks verified')).toBeVisible()
        pause = false
        await page.reload()
        await expect(page.getByText('Verified 3 notebooks with your new key.')).toBeVisible()
        await button(page, 'Open library').click()
        await expect(button(page, 'Advanced recovery')).toBeVisible()
        await page.goto('/library')
        await expect(button(page, 'Gamma')).toBeVisible()
        expect(phases.map(phase => phase.size)).toEqual([3, 3])
        expect(writes).toBe(1)

        // Keep account verification online but stall every journal request.
        // Neither the cached grid nor a previously verified book should wait.
        let release!: () => void
        const blocked = new Promise<void>(resolve => { release = resolve })
        await page.route('**/api/encrypted/**', async route => { await blocked; await route.fallback().catch(() => {}) })
        try {
            await page.setViewportSize({ width: 1800, height: 900 })
            await page.reload()
            await expect(button(page, 'Alpha')).toBeVisible()
            const header = (await page.locator('.wf-topbar').boundingBox())!
            const grid = (await page.locator('.wf-library-grid').last().boundingBox())!
            expect([grid.x, grid.width]).toEqual([header.x, header.width])
            await openNotebook(page, 'Alpha')
        } finally { release() }

        const peer = await browser.newPage({ baseURL: baseURL! })
        try {
            await login(peer)
            await unlock(peer, code)
            await openNotebook(peer, 'Gamma')
        } finally { await peer.close() }
    })
