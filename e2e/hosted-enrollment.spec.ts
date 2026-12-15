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
        { cwd: fileURLToPath(new URL('../', import.meta.url)), env: {}, stdio: 'ignore' },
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
        const { port, keys } = JSON.parse(readFileSync(ready, 'utf8')) as {
            port: number
            keys: Record<'owner' | 'peer' | 'fresh' | 'expired', string>
        }
        const origin = 'http://127.0.0.1:' + port
        const bearer = (token: string) => ({ authorization: 'Bearer ' + token })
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
            const context = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' })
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
                                user: { id: user }, addListener: () => () => {},
                                session: { id: 'sess_' + user, getToken: async () => key },
                            },
                        })
                    },
                    { user, key: keys[user], hosted },
                )

                await context.route(/^https?:\/\//, async route => {
                    const req = route.request()
                    const url = new URL(req.url())
                    if (req.method() === 'GET' && url.origin === origin) return route.continue()
                    if (url.origin !== hosted || !(url.href === pairUrl || url.pathname === '/api/account/library' || url.pathname.startsWith('/api/encrypted/'))) {
                        unexpected++
                        return route.abort()
                    }
                    if (url.href === pairUrl) calls++
                    const response = await route.fetch({ url: origin + url.pathname + url.search, maxRedirects: 0 })
                    await route.fulfill({ response, headers: { ...response.headers(), 'access-control-allow-origin': '*' } })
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
                const first = page.waitForResponse(r => r.url().endsWith('/api/encrypted/commit'))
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
                const column = (await page.locator('.wf-library-toolbar').boundingBox())!
                const width = page.viewportSize()!.width
                expect(column.width).toBeCloseTo(Math.min(width - 32, 1248), 0)
                expect(column.x).toBeCloseTo((width - column.width) / 2, 0)
                return profile
            } finally {
                await context.close()
                expect(unexpected).toBe(0)
            }
        }

        const { sync, directory } = await enroll('owner', 200)
        const device = { 'x-device-token': sync.token }
        const pathToSave = '/api/encrypted/' + directory.library + '/' + directory.from
        const get = (as: Record<string, string>) => request(pathToSave, as)
        const sealed = await (await get(device)).arrayBuffer()
        expect(sealed.byteLength).toBeGreaterThan(40)
        expect(await (await get(owner)).arrayBuffer()).toEqual(sealed)
        expect((await get(peer)).status).toBe(404)

        const post = { method: 'POST' }
        expect((await request('/api/devices', device)).status).toBe(401)
        expect((await request('/api/pair/encrypted', device, post)).status).toBe(401)
        expect((await request('/api/pair/encrypted', bearer(keys.expired), post)).status).toBe(401)
        expect((await request('/api/pair/encrypted', bearer(keys.owner + 'tampered'), post)).status).toBe(401)

        // Reach the 80% enrollment threshold, below the 85% write ceiling.
        const padding = Buffer.alloc(8100 - sealed.byteLength - 2 * 512, 1)
        const id = createHash('sha256').update(padding).digest('hex')
        const other = crypto.randomUUID().replaceAll('-', '')
        const filled = await request('/api/encrypted/' + other + '/' + id + '?branch=' + other, device, {
            method: 'PUT', headers: { 'x-base-revision': 'new' }, body: padding,
        })
        expect(filled.status).toBe(200)
        await enroll('fresh', 503)
        expect((await get(device)).status).toBe(200)

        const paired = await devices(owner)
        expect(paired).toHaveLength(1)
        const path = '/api/devices/' + paired[0]!.id
        const revoke = { method: 'DELETE' }
        expect((await request(path, peer, revoke)).status).toBe(404)
        expect(await (await get(device)).arrayBuffer()).toEqual(sealed)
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
