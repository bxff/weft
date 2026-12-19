import { expect, test } from '@playwright/test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const hosted = 'https://api.weft.page'
const pairUrl = hosted + '/api/pair/encrypted'
test.use({ trace: 'off', screenshot: 'off', video: 'off' })

test('hosted install to real pair, isolated device, capacity and revocation', async ({ browser }) => {
    const scratch = mkdtempSync(join(tmpdir(), 'weft-hosted-enrollment-'))
    const child = spawn(
        join(homedir(), '.bun', 'bin', 'bun'),
        // An empty environment is not enough: Bun normally loads cwd's dotenv files.
        ['--no-env-file', fileURLToPath(new URL('../scripts/hosted-enrollment-e2e.ts', import.meta.url)), scratch],
        { cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: 'ignore',
            env: { HOME: homedir(), PATH: process.env.PATH, WEFT_TEST_PG_BIN: process.env.WEFT_TEST_PG_BIN } },
    )
    const exit = new Promise<true>((resolve) => {
        child.once('close', () => resolve(true))
        child.once('error', () => resolve(true))
    })
    const exitedWithin = async (ms: number) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
            return await Promise.race([
                exit,
                new Promise<false>((resolve) => {
                    timer = setTimeout(() => resolve(false), ms)
                }),
            ])
        } finally {
            clearTimeout(timer)
        }
    }
    try {
        const ready = join(scratch, 'ready.json')
        await expect
            .poll(() => existsSync(ready), { timeout: 10000, message: 'isolated enrollment relay readiness' })
            .toBe(true)
        const { port, application, keys } = JSON.parse(readFileSync(ready, 'utf8')) as {
            port: number
            application: string
            keys: Record<'owner' | 'peer' | 'fresh' | 'expired', string>
        }
        const origin = 'http://127.0.0.1:' + port
        const bearer = (token: string) => ({ authorization: 'Bearer ' + token, origin: application })
        const owner = bearer(keys.owner)
        const peer = bearer(keys.peer)
        const request = (path: string, credentials: Record<string, string>, init?: RequestInit) =>
            fetch(origin + path, { ...init, headers: { ...init?.headers, ...credentials } })

        async function devices(credentials: Record<string, string>): Promise<{ id: string }[]> {
            const response = await request('/api/devices', credentials)
            expect(response.status).toBe(200)
            return (await response.json()).devices
        }

        async function enroll(user: 'owner' | 'fresh', expected: 200 | 503) {
            const context = await browser.newContext({ baseURL: application, serviceWorkers: 'block', hasTouch: true })
            let unexpected = 0
            let calls = 0
            try {
                const page = await context.newPage()
                await page.addInitScript(
                    ({ user, key, hosted }) => {
                        localStorage.setItem('weft-clerk-pk', 'pk_test_open_beta')
                        localStorage.setItem('weft-server-url', hosted)
                        Object.assign(window, {
                            __WEFT_CLERK_MOCK__: {
                                user: { id: user, primaryEmailAddress: { emailAddress: 'reader@example.com' } }, addListener: () => () => {},
                                session: { id: 'sess_' + user, getToken: async () => key },
                            },
                        })
                    },
                    { user, key: keys[user], hosted },
                )

                let stale = false
                await context.route(/^https?:\/\//, async route => {
                    const req = route.request()
                    const url = new URL(req.url())
                    if (req.method() === 'GET' && url.origin === application) {
                        const response = await route.fetch({ url: origin + url.pathname + url.search, maxRedirects: 0 })
                        return route.fulfill({ response })
                    }
                    const settingsRead = req.method() === 'GET' && ['/api/devices', '/api/keys', '/api/health'].includes(url.pathname)
                    if (url.origin !== hosted || !(settingsRead || url.href === pairUrl || url.pathname === '/api/account/library' || url.pathname.startsWith('/api/encrypted/'))) {
                        unexpected++
                        return route.abort()
                    }
                    if (url.pathname.endsWith('/events')) return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*' } })
                    if (url.pathname.endsWith('/window')) return route.fulfill({
                        json: { free: true, limit: 1024 ** 3, paused: false, capacity: false, status: [] },
                        headers: { 'x-weft-window': '1', 'access-control-allow-origin': '*' },
                    })
                    if (url.href === pairUrl) calls++
                    const response = await route.fetch({ url: origin + url.pathname + url.search, maxRedirects: 0 })
                    if (stale && url.pathname.endsWith('/status') && req.method() === 'GET') {
                        const reports = await response.json()
                        for (const report of reports) report.ageMs = 900_000
                        return route.fulfill({ response, json: reports, headers: { 'access-control-allow-origin': '*' } })
                    }
                    await route.fulfill({ response, headers: { ...response.headers(), 'access-control-allow-origin': '*', 'x-weft-window': '1', 'access-control-expose-headers': 'x-weft-window' } })
                })

                await page.goto('/library')
                const button = (name: string) => page.getByRole('button', { name, exact: true })
                await button('Use a recovery code').click()
                await expect(page.getByRole('link', { name: 'Hosted Terms' })).toHaveAttribute('href', '/terms')
                const code = await page.getByTestId('recovery-code').innerText()
                await page.getByLabel('I’ve saved my recovery code').check()
                await expect(button('Create library')).toBeDisabled()
                expect(await devices(bearer(keys[user]))).toEqual([])
                await page.getByRole('checkbox', { name: 'I agree to the Hosted Terms.' }).check()
                const first = page.waitForResponse(r => r.url().endsWith('/api/account/library') && !!r.request().postDataJSON()?.save)
                await button('Create library').click()
                expect((await first).status()).toBe(expected)
                expect(calls).toBe(0)
                if (expected === 503) {
                    await expect(page.getByRole('alert')).toContainText('This Weft server is at capacity.')
                    await expect(button('Add tablet')).toHaveCount(0)
                    expect(await devices(bearer(keys[user]))).toEqual([])
                    return
                }
                expect((await first).request().postData()).not.toContain(code.replaceAll('-', '').toLowerCase())
                await expect(button('New notebook')).toBeVisible()
                await page.reload()
                await expect(button('New notebook')).toBeVisible()
                await expect(button('Add tablet')).toHaveCount(0)
                await page.getByRole('link', { name: 'Settings' }).click()
                await button('Add tablet').click()
                await expect(page.getByRole('dialog')).toBeVisible()
                expect(calls).toBe(0)
                await page.getByRole('checkbox', { name: 'I agree to the Hosted Terms.' }).check()
                await button('Continue').click()
                const save = page.waitForEvent('download')
                await button('Save tablet profile').click()
                const file = await save
                expect(file.suggestedFilename()).toBe('tablet.json')
                const profile = JSON.parse(readFileSync(await file.path(), 'utf8'))
                expect(profile.sync.token).toMatch(/^che_[0-9a-f]{64}$/)
                expect(profile.sync.relay).toBe(hosted)
                await expect(page.locator('body')).not.toContainText(profile.sync.token)
                expect(calls).toBe(1)
                await page.goto('/library')
                await expect(page.getByText(/Waiting for your tablet/)).toBeVisible()
                for (const file of ['weft_revisions.js', 'weft_revisions_bg.wasm']) {
                    await page.route(application + '/' + file, route => route.fulfill({ path: 'device/target/revisions/' + file }))
                }
                const panel = page.getByRole('group', { name: 'Tablet sync details' })
                const progress = page.getByRole('progressbar', { name: 'Tablet sync progress' })
                for (const [mode, done, total] of [[0x15, 2, 6], [0x13, 242, 242], [1, 242, 242]] as const) {
                    const packet = await page.evaluate(async ({ library, key, mode }) => {
                        const url = '/weft_revisions.js'
                        const { default: init, Vault, Kind } = await import(url)
                        await init()
                        return Array.from(Vault.from_hex(library, key).seal(Kind.TabletStatus,
                            mode === 0x15 ? Uint8Array.of(mode, 0, 6, 0, 4, 0, 2, 0, 0) : Uint8Array.of(mode, 0, 0, 0, 242, 0, 0, 0, mode === 1 ? 0 : 16)) as Uint8Array)
                    }, { ...profile.directory, mode })
                    const report = await request('/api/encrypted/v3/' + profile.directory.library + '/status',
                        { 'x-device-token': profile.sync.token, 'x-weft-generation': '0' },
                        { method: 'PUT', body: Uint8Array.from(packet) })
                    expect(report.status).toBe(204)
                    stale = mode === 1
                    await page.reload()
                    await expect(progress).toHaveAttribute('aria-valuemax', String(total))
                    await expect(progress).toHaveAttribute('aria-valuenow', String(done))
                    const trigger = page.getByRole('button', { name: stale ? /Tablet offline/ : /Tablet awake/ })
                    await page.mouse.move(700, 400)
                    await expect(panel).toBeHidden()
                    await trigger.hover()
                    await expect(panel).toBeVisible()
                    if (mode === 0x13) await expect(panel).toContainText(/Local copies to sync\s*16/)
                    await expect(panel).toContainText(stale ? 'Last synced' : 'Last report')
                    const ring = (await progress.boundingBox())!
                    const label = (await trigger.locator('span').boundingBox())!
                    expect(ring.y + ring.height / 2).toBeCloseTo(label.y + label.height / 2, 0)
                    if (mode === 0x15) {
                        await expect(progress).toHaveAttribute('aria-valuetext', '2 synced, 2 syncing, 2 pending')
                        await expect(progress.locator('circle').nth(1)).toHaveAttribute('stroke-dashoffset', String(200 / 6))
                    }
                    await expect(progress.locator('path')).toHaveCount(0)
                    await expect(progress.locator('circle').last()).toHaveAttribute('stroke-dashoffset', String(100 * (total - done) / total))
                }
                const upgrade = panel.getByRole('link', { name: 'Upgrade to Weft+', exact: true })
                await expect(upgrade).toHaveAttribute('href', '/settings#weft-plus')
                await upgrade.hover()
                await expect(panel).toBeVisible()
                const trigger = page.getByRole('button', { name: /Tablet offline/ })
                await trigger.press('Enter')
                // With macOS's default keyboard navigation, WebKit uses
                // Option-Tab to visit links as well as form fields.
                const links = process.platform === 'darwin' && browser.browserType().name() === 'webkit'
                await page.keyboard.press(links ? 'Alt+Tab' : 'Tab')
                await expect(upgrade).toBeFocused()
                await page.keyboard.press('Escape')
                await expect(panel).toBeHidden()
                const column = (await page.locator('.wf-library-toolbar').boundingBox())!
                const width = page.viewportSize()!.width
                expect(column.width).toBeCloseTo(Math.min(width - 32, 1248), 0)
                expect(column.x).toBeCloseTo((width - column.width) / 2, 0)
                // Exercise the local teardown without deleting the relay fixture
                // needed for the independent revocation checks below.
                await page.route(hosted + '/api/health', route => route.fulfill({
                    json: { authMode: 'clerk', accountDeletion: true, accountExport: true },
                }))
                await page.route(hosted + '/api/account', route => {
                    expect(route.request().method()).toBe('DELETE')
                    return route.fulfill({ status: 202, json: { status: 'pending' } })
                })
                await trigger.tap()
                await upgrade.tap()
                await expect(page).toHaveURL(/settings#weft-plus$/)
                await expect(page.getByTestId('key-label')).toBeVisible()
                await expect(button('Add tablet')).toBeEnabled()
                await button('Delete account').click()
                const dialog = page.getByRole('dialog', { name: 'Delete your hosted account?' })
                await dialog.getByLabel('Enter your account email to confirm').fill('reader@example.com')
                await dialog.getByRole('button', { name: 'Delete account' }).click()
                await expect(page.getByRole('status')).toContainText('Deletion is in progress')
                await expect(page.getByTestId('key-label')).toHaveCount(0)
                await page.goBack()
                await expect(page.getByRole('status')).toContainText('Deletion is in progress')
                await expect(button('New notebook')).toHaveCount(0)
                return profile
            } finally {
                // Back navigation can still have asset reads in flight. Stop
                // the pages before removing the loopback routes, then let
                // route.fulfill finish using the context's response bodies.
                try {
                    for (const tab of context.pages()) await tab.close()
                    await context.unrouteAll({ behavior: 'wait' })
                } finally {
                    await context.close()
                }
                expect(unexpected).toBe(0)
            }
        }

        const { sync, directory } = await enroll('owner', 200)
        const device = { 'x-device-token': sync.token }
        const stream = '/api/encrypted/v3/' + directory.library
        const inventory = await (await request(stream + '/inventory', device)).json()
        expect(inventory.have).toHaveLength(1)
        const json = { 'content-type': 'application/json' }
        const get = (as: Record<string, string>) => request(stream + '/read', as, {
            method: 'POST', headers: json, body: JSON.stringify({ want: inventory.have }),
        })
        const sealed = (await (await get(device)).json()).saves
        expect(sealed).toHaveLength(1)
        expect(sealed[0].commitment).toBe(directory.from)
        expect((await (await get(owner)).json()).saves).toEqual(sealed)
        expect((await (await get(peer)).json()).saves).toEqual([])

        const post = { method: 'POST' }
        expect((await request('/api/devices', device)).status).toBe(401)
        expect((await request('/api/pair/encrypted', device, post)).status).toBe(401)
        expect((await request('/api/pair/encrypted', bearer(keys.expired), post)).status).toBe(401)
        expect((await request('/api/pair/encrypted', bearer(keys.owner + 'tampered'), post)).status).toBe(401)

        // Reach the 80% enrollment threshold, below the 85% write ceiling.
        const account = await (await request('/api/account/library', owner, { method: 'POST', body: 'null', headers: json })).json()
        // One staged object uses its payload plus 64 bytes until committed.
        const padding = Buffer.alloc(8100 - account.usage.bytes - 64, 1)
        const id = createHash('sha256').update(padding).digest('hex')
        const filled = await request(stream + '/objects/' + id, device, {
            method: 'PUT', headers: { 'x-weft-generation': String(inventory.generation) }, body: padding,
        })
        expect(filled.status).toBe(200)
        await enroll('fresh', 503)
        expect((await get(device)).status).toBe(200)

        const paired = await devices(owner)
        expect(paired).toHaveLength(1)
        const path = '/api/devices/' + paired[0]!.id
        const revoke = { method: 'DELETE' }
        expect((await request(path, peer, revoke)).status).toBe(404)
        expect((await (await get(device)).json()).saves).toEqual(sealed)
        expect((await request(path, owner, revoke)).status).toBe(200)
        expect((await get(device)).status).toBe(401)
        expect((await get(owner)).status).toBe(200)
    } finally {
        child.kill('SIGTERM')
        let stopped = await exitedWithin(1500)
        if (!stopped) {
            child.kill('SIGKILL')
            stopped = await exitedWithin(1500)
        }
        rmSync(scratch, { recursive: true, force: true })
        if (!stopped) throw Error('isolated enrollment relay did not stop after SIGKILL')
    }
})
