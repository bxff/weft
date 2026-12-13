import { expect, test } from '@playwright/test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const hosted = 'https://api.weft.page'
const pairUrl = hosted + '/api/pair'
test.use({ trace: 'off', screenshot: 'off', video: 'off' })

test('hosted install to real pair, isolated device, capacity and revocation', async ({ browser }) => {
    // Standard suite still serves existing fixtures. Use a private child
    // relay here for real token validation and per-test capacity state.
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

        async function documentIds(credentials: Record<string, string>): Promise<string[]> {
            const response = await request('/api/documents', credentials)
            expect(response.status).toBe(200)
            const { documents } = await response.json() as { documents: { id: string }[] }
            return documents.map(({ id }) => id)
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
                            __WEFT_CLERK_MOCK__: Promise.resolve({
                                user: { id: user },
                                session: { id: 'sess_' + user, getToken: async () => key },
                            }),
                        })
                    },
                    { user, key: keys[user], hosted },
                )

                // Serve only the install page and local assets. Forward the
                // hosted pairing request to the isolated relay for validation.
                await context.route(/^https?:\/\//, async route => {
                    const req = route.request()
                    const url = new URL(req.url())
                    if (
                        req.method() === 'GET' &&
                        url.origin === origin &&
                        (
                            url.pathname === '/install' ||
                            url.href === origin + '/weft.svg' ||
                            /^\/(?:_app|fonts)\//.test(url.pathname) ||
                            (req.resourceType() === 'image' && /^\/setup\/paper-pro-[\w-]+-scene-(?:mobile|medium|desktop)\.webp$/.test(url.pathname))
                        )
                    ) return route.continue()
                    if (url.href !== pairUrl || req.method() !== 'POST') {
                        unexpected++
                        return route.abort()
                    }
                    calls++
                    const response = await fetch(origin + '/api/pair', {
                        method: 'POST',
                        headers: {
                            authorization: req.headers().authorization ?? '',
                            'content-type': req.headers()['content-type'] ?? '',
                        },
                        body: req.postData(),
                        redirect: 'error',
                    })
                    await route.fulfill({
                        status: response.status,
                        headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
                        body: await response.text(),
                    })
                })

                await page.goto('/install')
                const generate = page.getByRole('button', { name: 'Generate my token' })
                await expect(generate).toBeDisabled()
                expect(calls).toBe(0)
                expect(await devices(bearer(keys[user]))).toEqual([])
                await expect(page.getByRole('link', { name: 'Read the Hosted Terms' })).toHaveAttribute('href', '/terms')
                await page.getByRole('checkbox', { name: 'I agree to the Hosted Terms.' }).check()
                const attempt = async () => {
                    const paired = page.waitForResponse(response => response.url() === pairUrl && response.request().method() === 'POST')
                    await generate.click()
                    return paired
                }
                const response = await attempt()
                expect(response.status()).toBe(expected)
                expect(calls).toBe(1)

                if (expected === 503) {
                    expect(await response.json()).toMatchObject({ reason: 'capacity' })
                    const capacity = page.getByText('This Weft server is at capacity.', { exact: false })
                    await expect(capacity).toBeVisible()
                    await expect(page.getByRole('button', { name: 'Copy', exact: true })).toBeDisabled()
                    await expect(generate).toBeEnabled()

                    const retry = await attempt()
                    expect(retry.status()).toBe(503)
                    expect(await retry.json()).toMatchObject({ reason: 'capacity' })
                    expect(calls).toBe(2)
                    await expect(capacity).toBeVisible()
                    expect(await devices(bearer(keys[user]))).toEqual([])
                    return
                }
                const command = page.locator('.installer-cmd')
                const tokenPattern = / --token (chd_[\w-]+)/
                await expect(command).toContainText(tokenPattern)
                return (await command.textContent())!.match(tokenPattern)![1]
            } finally {
                await context.close()
                expect(unexpected).toBe(0)
            }
        }

        const token = (await enroll('owner', 200))!
        const device = { 'x-device-token': token }
        const docs = (id: string) => ({
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ documents: [{ id, name: id, type: 'notebook', lastModified: 10, pages: [] }] }),
        })
        expect((await request('/api/documents', peer, docs('peer-only'))).status).toBe(200)
        expect((await request('/api/documents', device, docs('tablet-only'))).status).toBe(200)
        expect(await documentIds(owner)).toEqual(['tablet-only'])
        expect(await documentIds(device)).toEqual(['tablet-only'])
        expect(await documentIds(peer)).toEqual(['peer-only'])

        const post = { method: 'POST' }
        expect((await request('/api/devices', device)).status).toBe(403)
        expect((await request('/api/pair', device, post)).status).toBe(403)
        expect((await request('/api/pair', bearer(keys.expired), post)).status).toBe(401)
        expect((await request('/api/pair', bearer(keys.owner + 'tampered'), post)).status).toBe(401)

        // admission.test.ts exercises both thresholds and the hard write cap.
        // Here one real capacity response is enough to check the browser path.
        const filled = await request('/api/documents/tablet-only/pages/p1/assets/cap.png', device, {
            method: 'PUT',
            body: new Uint8Array(8100),
        })
        expect(filled.status).toBe(200)
        await enroll('fresh', 503)
        expect(await documentIds(device)).toEqual(['tablet-only'])

        const paired = await devices(owner)
        expect(paired).toHaveLength(1)
        const path = '/api/devices/' + paired[0]!.id
        const revoke = { method: 'DELETE' }
        expect((await request(path, peer, revoke)).status).toBe(404)
        expect(await documentIds(device)).toEqual(['tablet-only'])
        expect((await request(path, owner, revoke)).status).toBe(200)
        expect((await request('/api/documents', device)).status).toBe(401)
        expect(await documentIds(owner)).toEqual(['tablet-only'])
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
