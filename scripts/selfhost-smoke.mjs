// Tests the production static build and the deployed relay, not a Vite dev server.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { verify } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'
import { chromium } from 'playwright'

const origin = new URL(process.argv[2]).origin
const password = process.env.WEFT_PASSWORD
assert.ok(password, 'set a disposable WEFT_PASSWORD')

const browser = await chromium.launch({
    channel: process.env.WEFT_E2E_FULL_CHROMIUM === '1' ? 'chromium' : undefined,
})
try {
    const blocked = []
    async function sessionContext() {
        const context = await browser.newContext({ serviceWorkers: 'block' })
        await context.route('**/*', async route => {
            const url = new URL(route.request().url())
            if (url.origin === origin) return route.continue()
            // tldraw's optional license ping is blocked in the smoke test.
            if (!(url.origin === 'https://cdn.tldraw.com' && /^\/[^/]+\/watermarks\/watermark-track\.svg$/.test(url.pathname))) {
                blocked.push(url.origin + url.pathname)
            }
            await route.abort()
        })
        await context.routeWebSocket('**/*', ws => {
            blocked.push(new URL(ws.url()).origin)
            ws.close()
        })
        return context
    }
    const context = await sessionContext()
    let page = await context.newPage()
    const health = await page.request.get(origin + '/api/health')
    assert.equal(health.status(), 200)
    const state = await health.json()
    assert.equal(state.authMode, 'password')
    assert.equal(state.encryptedOnly, true)
    assert.equal(state.protocol, 3)
    assert.equal((await page.request.post(origin + '/api/encrypted/v3/changes', { data: [] })).status(), 401)

    async function interruptedLoad(page, attempt, stage) {
        const failed = (await page.requests()).filter(r => r.failure() || !r.existingResponse()?.ok())
        const errors = await page.pageErrors()
        // Chromium can drop imports when Docker changes a network interface.
        // Never retry a failed write, HTTP error, or application exception.
        const interrupted = failed.some(r => ['document', 'script', 'fetch', 'xhr'].includes(r.resourceType())) &&
            failed.every(r => r.method() === 'GET' && new URL(r.url()).origin === origin &&
                r.failure()?.errorText === 'net::ERR_NETWORK_CHANGED')
        console.error(stage, 'unavailable at', new URL(page.url()).pathname, 'attempt', attempt + 1, 'JS errors', errors.length)
        for (const r of failed) {
            console.error(r.resourceType(), new URL(r.url()).pathname, r.existingResponse()?.status() ?? '-', r.failure()?.errorText ?? '')
        }
        return !attempt && interrupted && errors.every(e =>
            e.message.startsWith('Failed to fetch dynamically imported module: ' + origin + '/_app/'))
    }

    async function recoveryForm(page) {
        const recovery = page.getByRole('button', { name: 'Use a recovery code', exact: true })
        for (let attempt = 0; ; attempt++) {
            try {
                await recovery.waitFor({ state: 'visible' })
                break
            } catch (error) {
                if (!await interruptedLoad(page, attempt, 'Recovery form') || page.url() !== origin + '/library') throw error
                // Keep the fresh browser and its signed-in session. No recovery
                // code has been entered and the login POST is never repeated.
                const response = await page.reload()
                assert.equal(response?.status(), 200, 'Self-host library page')
            }
        }
        await recovery.click()
    }

    async function loginForm(context, page) {
        for (let attempt = 0; ; attempt++) {
            try {
                const login = await page.goto(origin + '/login')
                assert.equal(login?.status(), 200, 'Self-host login page')
                assert.match(login.headers()['content-type'] ?? '', /^text\/html\b/)
                await page.getByTestId('selfhost-password').fill(password)
                return page
            } catch (error) {
                if (error.code === 'ERR_ASSERTION') throw error
                if (!await interruptedLoad(page, attempt, 'Login form')) throw error
                await page.close()
                page = await context.newPage()
            }
        }
    }
    page = await loginForm(context, page)
    await page.getByTestId('selfhost-login').click()
    await page.waitForURL(origin + '/library')
    const button = name => page.getByRole('button', { name, exact: true })
    const save = async name => {
        const event = page.waitForEvent('download')
        await button(name).click()
        const file = await event
        const bytes = await readFile(await file.path())
        await file.delete()
        return bytes
    }
    const recovery = button('Use a recovery code')
    await recovery.click()
    const code = await page.getByTestId('recovery-code').innerText()
    await page.getByLabel('I’ve saved my recovery code').check()
    await button('Create library').click()
    await expect(button('New notebook')).toBeVisible()
    await page.getByRole('link', { name: 'Settings' }).click()
    const pairing = page.waitForRequest(r => r.url() === origin + '/api/pair/encrypted' && r.method() === 'POST')
    await expect(button('Settings').or(button('Add tablet'))).toBeVisible()
    if (await button('Settings').isVisible()) {
        await button('Settings').click()
        await page.getByRole('menuitem', { name: 'Add tablet' }).click()
    } else await button('Add tablet').click()
    const session = { authorization: await (await pairing).headerValue('authorization') }
    assert.ok(session.authorization)
    const profile = JSON.parse(await save('Save tablet profile'))
    await button('Done').click()
    await page.getByRole('link', { name: 'Library', exact: true }).click()
    const headers = { 'x-device-token': profile.sync.token }
    const feed = origin + '/api/encrypted/v3/' + profile.directory.library
    const reports = await page.request.get(feed + '/status', { headers: session })
    assert.equal(reports.status(), 200)
    assert.equal((await reports.json()).length, 1)
    const name = 'Self-host smoke notebook'
    const notebook = tab => tab.getByRole('link', { name, exact: true }).or(tab.getByRole('button', { name, exact: true }))
    await button('New notebook').click()
    await page.getByPlaceholder('Notebook name').fill(name)
    await button('Create').click()
    await notebook(page).click()
    const canvas = page.locator('.tl-canvas')
    await expect(canvas).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('.wf-editor-opening').first()).toBeHidden()
    const labels = view => view.locator('.tl-shape[data-shape-type="text"]')
    const write = async (text, y) => {
        await page.keyboard.press('t')
        const box = await canvas.boundingBox()
        await page.mouse.click(box.x + box.width / 2, box.y + y)
        await page.keyboard.type(text)
        await page.keyboard.press('Escape')
        await expect(labels(page).filter({ hasText: text })).toBeVisible()
    }
    const baseline = 'Before upgrade'
    await Promise.all([
        page.waitForResponse(r => r.url().startsWith(origin + '/api/encrypted/v3/') &&
            /\/(append|commit)$/.test(r.url()) && r.request().method() === 'POST' && r.ok()),
        write(baseline, 150),
    ])
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible({ timeout: 20_000 })
    const revisions = async () => {
        const response = await page.request.get(feed + '/inventory', { headers })
        assert.equal(response.status(), 200, 'the tablet can read the directory')
        return response.json()
    }
    const before = await revisions()
    assert.equal(before.version, 3)
    assert.ok(before.have.length > 0)
    const packet = async () => {
        const response = await page.request.post(feed + '/read', { headers, data: { want: before.have } })
        assert.equal(response.status(), 200)
        const { saves } = await response.json()
        assert.ok(saves.length >= 2)
        for (const save of saves) {
            const key = Buffer.from('302a300506032b6570032100' + save.writer, 'hex')
            const signed = ['weft/save/3', profile.directory.library, save.writer, save.seq, save.commitment].join('\n')
            assert.ok(verify(null, Buffer.from(signed), { key, format: 'der', type: 'spki' }, Buffer.from(save.signature, 'hex')))
            assert.equal(Buffer.from(save.body, 'base64').includes(name), false)
        }
        return saves
    }
    const bytes = await packet()
    const font = await page.request.get(origin + '/fonts/rm/NotoSans-Regular.woff2')
    assert.equal(font.status(), 200)
    assert.deepEqual((await font.body()).subarray(0, 4), Buffer.from('wOF2'))
    for (const path of ['/api/documents', '/api/daemon/release?arch=aarch64', '/ws']) {
        assert.equal((await page.request.get(origin + path, { headers })).status(), 404)
    }

    // Keep the same browser open through the switch. A fresh browser below
    // checks the edit came back from the relay, not this tab's local history.
    await context.setOffline(true)
    const pending = 'Saved while offline'
    await write(pending, 260)
    await expect(page.getByText('Saved in this browser.', { exact: true })).toBeVisible()
    if (process.env.WEFT_UPGRADE_CHECKOUT) {
        await upgrade()
        assert.deepEqual(await revisions(), before)
        assert.deepEqual(await packet(), bytes)
        assert.equal((await page.request.get(origin + '/api/keys', { headers: session })).status(), 200)
    }
    await context.setOffline(false)
    await button('Sync').click()
    await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible({ timeout: 20_000 })
    const freshContext = await sessionContext()
    const fresh = await loginForm(freshContext, await freshContext.newPage())
    await fresh.getByTestId('selfhost-login').click()
    await fresh.waitForURL(origin + '/library')
    await recoveryForm(fresh)
    await fresh.getByLabel('Recovery code', { exact: true }).fill(code)
    await fresh.getByRole('button', { name: 'Open library' }).click()
    await notebook(fresh).click()
    await expect(labels(fresh)).toHaveCount(2, { timeout: 15_000 })
    await expect(labels(fresh).filter({ hasText: pending })).toBeVisible()
    await expect(labels(fresh).filter({ hasText: baseline })).toBeVisible()
    await fresh.close()
    assert.deepEqual([...new Set(blocked)], [], 'self-host browser made an unexpected external request')
    console.log('Self-host login, tablet credentials, encrypted history and offline editing passed.')
} finally {
    await browser.close()
}

async function upgrade() {
    await new Promise((resolve, reject) => {
        const command = spawn('bash', [
            fileURLToPath(new URL('./selfhost-upgrade.sh', import.meta.url)),
            process.env.WEFT_UPGRADE_TAG,
            process.env.WEFT_UPGRADE_COMMIT,
        ], { cwd: process.env.WEFT_UPGRADE_CHECKOUT, stdio: 'inherit' })
        command.once('error', reject)
        command.once('exit', (code, signal) => {
            if (code === 0) resolve()
            else reject(new Error(`selfhost-upgrade.sh failed: ${signal ?? code}`))
        })
    })
}
