/** Exercise the stripped preview build on localhost; never use a live relay. */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium, type Browser, type BrowserContext } from 'playwright'
import { startCloud } from '../apps/cloud/src/server'

const staticDir = resolve(process.argv[2] ?? 'apps/web/build')
for (const name of ['index.html', 'library.html']) assert.ok(existsSync(resolve(staticDir, name)), name)
for (const name of ['_headers', 'service-worker.js', 'service-worker.js.br', 'service-worker.js.gz']) {
    assert.ok(!existsSync(resolve(staticDir, name)), `Unexpected preview file: ${name}`)
}

const password = 'local-preview-smoke'
delete process.env.CLERK_SECRET_KEY
delete process.env.CLOUD_DEV_USER
process.env.HOST = '127.0.0.1'
process.env.WEFT_PASSWORD = password
const relay = startCloud({ port: 0, db: ':memory:', staticDir })
const origin = `http://127.0.0.1:${relay.port}`
let browser: Browser | undefined

try {
    const login = await fetch(origin + '/api/login', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }),
    })
    assert.ok(login.ok, `Fixture login: ${login.status}`)
    const { token } = await login.json()
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    const created = await fetch(origin + '/api/documents/new', {
        method: 'POST', headers, body: JSON.stringify({ name: 'Preview smoke', kind: 'notebook' }),
    })
    assert.ok(created.ok, `Fixture notebook: ${created.status}`)
    const { doc, pageID } = await created.json()
    const pageId = doc.pages?.[0]?.id ?? pageID
    assert.ok(doc.id && pageId)
    const editorUrl = `${origin}/app/${doc.id}/${pageId}`
    const pageApi = `/api/documents/${doc.id}/pages/${pageId}`
    const shapeId = 'shape:preview-smoke'
    const signIn = async (context: BrowserContext) => {
        await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort())
        const page = await context.newPage()
        page.setDefaultTimeout(15_000)
        await page.goto(origin + '/login')
        await page.getByTestId('selfhost-password').fill(password)
        await page.getByTestId('selfhost-login').click()
        await page.getByText('Preview smoke', { exact: true }).first().waitFor()
        return page
    }

    browser = await chromium.launch()
    const writer = await browser.newContext({ serviceWorkers: 'block' })
    const page = await signIn(writer)
    await Promise.all([
        page.waitForEvent('websocket', { predicate: ws => ws.url().startsWith(origin.replace('http:', 'ws:') + '/ws') }),
        page.goto(editorUrl),
    ])
    await page.waitForFunction(() => (window as any).__weftEditor &&
        document.querySelector('[data-testid=sync-status]')?.textContent?.trim() === 'synced')
    await Promise.all([
        page.waitForResponse(response => response.url() === origin + pageApi + '/ops' &&
            response.request().method() === 'POST' && response.ok()),
        page.evaluate(id => (window as any).__weftEditor.createShapes([
            { id, type: 'geo', x: 50, y: 50, props: { geo: 'rectangle', w: 75, h: 50 } },
        ]), shapeId),
    ])
    const saved = await fetch(origin + pageApi + '/overlay', { headers })
    assert.ok(saved.ok, `Read saved overlay: ${saved.status}`)
    assert.ok((await saved.json()).shapes.some((shape: { shapeId: string }) => shape.shapeId === shapeId))
    await writer.close()

    // Fresh storage makes this a real reload from the relay, not local cache.
    const reader = await browser.newContext({ serviceWorkers: 'block' })
    const freshPage = await signIn(reader)
    await freshPage.goto(editorUrl)
    await freshPage.waitForFunction(id => (window as any).__weftEditor?.getShape(id)?.type === 'geo', shapeId)
    console.log('Preview smoke passed: password sign-in, editor, same-origin WebSocket, save and reopen in a fresh browser context.')
} finally {
    await browser?.close()
    relay.stop()
}
