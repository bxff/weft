import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test, type Page, type Route } from '@playwright/test'
import { Pen, PenColor, RmDocument, crdtId } from '../packages/rm-format/src'
import { polylineToPoints } from '../packages/rm-ink/src/pure'
import { encodeSnapshot } from '../packages/sync-engine/src'

test.use({ serviceWorkers: 'block' })

const id = 'aaaaaaaa-0000-4000-a000-000000000001'
const draft = RmDocument.empty(id)
draft.appendLine({
    kind: 'line', color: PenColor.BLACK, tool: Pen.FINELINER_2,
    thicknessScale: 1, startingLength: 0, timestamp: crdtId(0, 1), moveId: null,
    points: polylineToPoints([{ x: 40, y: 60 }, { x: 100, y: 60 }], { width: 8 }),
}, { authorUuid: id })
const bytes = Buffer.from(encodeSnapshot(draft.serialize(), { shapes: [] }))
const sha256 = createHash('sha256').update(bytes).digest('hex')
const recovery = '**/api/snapshot-recovery'

async function open(page: Page, relay: string) {
    const doc = crypto.randomUUID(), sheet = crypto.randomUUID()
    await page.addInitScript(url => {
        localStorage.setItem('weft-server-url', url)
        localStorage.setItem('weft-dev-user', 'e2e')
        localStorage.setItem('weft-clerk-pk', '')
    }, relay)
    await page.goto(`/app/${doc}/${sheet}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    return { doc, sheet }
}

function replyDrafts(route: Route, doc: string, page: string) {
    expect(route.request().headers().authorization).toBe('Bearer dev:e2e')
    const query = new URL(route.request().url()).searchParams
    expect([query.get('doc'), query.get('page')]).toEqual([doc, page])
    return route.fulfill({ json: {
        drafts: [{ id, doc, page, sha256, size: bytes.length, createdAt: 1_760_000_000_000 }], nextBefore: null,
    } })
}

async function review(page: Page) {
    await page.getByTestId('sync-toggle').click()
    await page.getByRole('button', { name: 'Review saved drafts' }).click()
    return page.getByRole('dialog', { name: 'Saved drafts' })
}

test('relay drafts are read on demand, downloaded exactly, and removed only after confirmation', async ({ page, baseURL }) => {
    let lists = 0, removes = 0
    page.on('request', request => {
        if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/snapshot-recovery') lists++
    })
    const { doc, sheet } = await open(page, baseURL!)
    await page.route(recovery + '?*', route => replyDrafts(route, doc, sheet))
    await page.route(`${recovery}/${id}`, route => {
        expect(route.request().headers().authorization).toBe('Bearer dev:e2e')
        if (route.request().method() === 'DELETE') {
            removes++
            return route.fulfill({ status: 204 })
        }
        expect(route.request().method()).toBe('GET')
        return route.fulfill({ status: 200, body: bytes, headers: { etag: `"${sha256}"` } })
    })
    expect(lists).toBe(0)
    const panel = await review(page)
    await expect(panel.getByRole('img', { name: 'Handwriting on the current page' })).toBeVisible()
    await expect(panel.getByRole('img', { name: 'Handwriting in the saved draft' })).toBeVisible()
    await expect.poll(() => panel.getByRole('img').evaluateAll(images => new Set(images
        .map(image => image as HTMLImageElement)
        .filter(image => image.naturalWidth > 0).map(image => image.src)).size)).toBe(2)
    const download = page.waitForEvent('download')
    await panel.getByRole('button', { name: 'Download', exact: true }).click()
    const file = await download
    expect(file.suggestedFilename()).toBe(`${sheet}-${id}.weft-snapshot`)
    expect(await readFile((await file.path())!)).toEqual(bytes)
    expect(lists).toBe(1)

    const remove = panel.getByRole('button', { name: 'Remove draft', exact: true })
    await remove.click()
    await panel.getByRole('button', { name: 'Cancel' }).click()
    expect(removes).toBe(0)
    await expect(remove).toBeVisible()
    await remove.click()
    await panel.getByRole('button', { name: 'Confirm removal' }).click()
    await expect(panel).toContainText('No saved drafts')
    expect(removes).toBe(1)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
})

test('a relay without recovery leaves a healthy sync panel usable', async ({ page, baseURL }) => {
    await open(page, baseURL!)
    await page.route(recovery + '?*', route => route.fulfill({ status: 404 }))
    const list = page.waitForResponse(response => new URL(response.url()).pathname === '/api/snapshot-recovery')
    await page.getByTestId('sync-toggle').click()
    await list
    await expect(page.getByRole('button', { name: 'Review saved drafts' })).toHaveCount(0)
    await expect(page.getByTestId('sync-panel')).toContainText('This browser has no edits waiting to upload.')
})

test('changing accounts during removal confirmation sends no delete', async ({ page, context, baseURL }) => {
    const { doc, sheet } = await open(page, baseURL!)
    await page.route(recovery + '?*', route => replyDrafts(route, doc, sheet))
    let deletes = 0
    await page.route(`${recovery}/${id}`, route => {
        if (route.request().method() === 'DELETE') deletes++
        return route.fulfill({ status: 204 })
    })
    const otherTab = await context.newPage()
    try {
        await otherTab.goto('/')
        const panel = await review(page)
        await panel.getByRole('button', { name: 'Remove draft', exact: true }).click()
        await expect(panel.getByRole('button', { name: 'Confirm removal' })).toBeVisible()
        await otherTab.evaluate(() => localStorage.setItem('weft-dev-user', 'other-fixture-account'))
        await expect(panel).toHaveCount(0)
        expect(deletes).toBe(0)
    } finally { await otherTab.close() }
})

for (const change of ['account', 'relay', 'page'] as const) test(`changing the ${change} during download cancels the old draft action`, async ({ page, baseURL }) => {
    const { doc, sheet } = await open(page, baseURL!)
    await page.route(recovery + '?*', route => replyDrafts(route, doc, sheet))
    let begin!: () => void, release!: () => void, finished!: () => void
    const started = new Promise<void>(resolve => { begin = resolve })
    const blocked = new Promise<void>(resolve => { release = resolve })
    const requestFinished = new Promise<void>(resolve => { finished = resolve })
    let preview = true
    await page.route(`${recovery}/${id}`, async route => {
        expect(route.request().headers().authorization).toBe('Bearer dev:e2e')
        expect(new URL(route.request().url()).origin).toBe(new URL(baseURL!).origin)
        if (preview) {
            preview = false
            return route.fulfill({ status: 200, body: bytes, headers: { etag: `"${sha256}"` } })
        }
        begin()
        await blocked
        try { await route.fulfill({ status: 200, body: bytes, headers: { etag: `"${sha256}"` } }) }
        catch { /* The browser may already have aborted the response. */ }
        finally { finished() }
    })
    let downloads = 0
    page.on('download', () => { downloads++ })
    const panel = await review(page)
    await expect(panel.getByRole('img', { name: 'Handwriting in the saved draft' })).toBeVisible()
    await panel.getByRole('button', { name: 'Download', exact: true }).click()
    try {
        await started
        if (change === 'page') await page.goto(`/app/${doc}/${crypto.randomUUID()}`)
        else await page.evaluate(change => {
            const key = change === 'account' ? 'weft-dev-user' : 'weft-server-url'
            const value = change === 'account' ? 'other-fixture-account' : `${window.location.origin}/other-fixture-relay`
            localStorage.setItem(key, value)
            window.dispatchEvent(new StorageEvent('storage', { key, newValue: value }))
        }, change)
        await expect(panel).toHaveCount(0)
    } finally { release() }
    await requestFinished
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    expect(downloads).toBe(0)
})
