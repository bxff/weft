import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { expect } from '@playwright/test'
import { button, login, openNotebook, test } from './notebook'

test.use({ trace: 'off', video: 'off', screenshot: 'off' })

test('interrupted library setup resumes both sides of one atomic key change', async ({ page, baseURL }) => {
    // Seed an unenrolled library. Only the Clerk ticket exchange is simulated.
    const { stdout } = await promisify(execFile)(homedir() + '/.bun/bin/bun', ['--no-env-file', '-e', `
        import { init, Library, MemoryStorage } from './device/revisions/client'
        await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
        const origin = process.argv.at(-1)
        const { token } = await (await fetch(origin + '/api/login', { method: 'POST',
            body: JSON.stringify({ password: 'browser-fixture' }) })).json()
        const library = await Library.create(origin, async () => token, new MemoryStorage())
        await library.createItem('folder', 'Folder')
        for (const name of ['Alpha', 'Beta', 'Gamma']) await library.createItem('notebook', name)
        console.log(library.keyFile)
        library.close()
    `, baseURL!])
    const file = JSON.parse(stdout)
    let transfers = 0, writes = 0
    await page.route('**/api/account/library', async route => {
        const response = await route.fetch()
        const account = await response.json()
        return route.fulfill({ response, json: account.envelope ? account : { ...account, upgrade: true } })
    })
    await page.route('**/api/account/upgrade', route => {
        transfers++
        return route.fulfill({ json: { file, ticket: 'synthetic' } })
    })
    let pause = true
    const reads = [new Set<string>(), new Set<string>()]
    await page.route('**/api/encrypted/**', async route => {
        const path = new URL(route.request().url()).pathname.split('/').at(-1)!
        if (path === 'rotate') {
            writes++
            const response = await route.fetch()
            expect(response.ok()).toBe(true)
            return route.fulfill({ status: 502, body: '' }) // accepted, reply lost
        }
        if (/^[a-f0-9]{32}$/.test(path) && path !== file.library) {
            const seen = reads[writes]!
            if (!seen.has(path) && seen.size === 1 && pause) return route.fulfill({ status: 503 })
            seen.add(path)
        }
        return route.continue()
    })
    await login(page)
    async function submit(label: string) {
        for (const field of ['Weft password', 'Confirm password'])
            await page.getByLabel(field, { exact: true }).fill('synthetic transfer test')
        await button(page, label).click()
    }
    await submit('Secure my notes')
    await expect(button(page, 'Resume setup')).toBeVisible()
    await page.reload()
    await expect(page.getByText('1 of 3 notebooks checked', { exact: false })).toBeVisible()
    pause = false
    await page.route('**/api/encrypted/rotate', route => { pause = true; return route.fallback() })
    await submit('Resume setup')
    await expect(button(page, 'Resume verification')).toBeVisible()
    await expect(page.getByText('1 of 3 notebooks verified')).toBeVisible()
    pause = false
    await page.reload()
    await expect(page.getByText('All 3 notebooks are encrypted and verified.', { exact: false })).toBeVisible()
    await button(page, 'Open library').click()
    await expect(button(page, 'Gamma')).toBeVisible()
    // Keep account verification online but stall every journal request.
    // Neither a cached grid nor a previously verified book should wait.
    let release!: () => void
    const blocked = new Promise<void>(resolve => release = resolve)
    await page.route('**/api/encrypted/**', async route => { await blocked; await route.fallback() })
    try {
        await page.setViewportSize({ width: 1800, height: 900 })
        await page.reload()
        await expect(button(page, 'Alpha')).toBeVisible()
        const header = (await page.locator('.wf-topbar').boundingBox())!
        const grid = (await page.locator('.wf-library-grid').last().boundingBox())!
        expect([grid.x, grid.width]).toEqual([header.x, header.width])
        await openNotebook(page, 'Alpha')
    } finally { release() }
    expect([transfers, writes]).toEqual([2, 1])
})
