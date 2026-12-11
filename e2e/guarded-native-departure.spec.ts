import { expect, test, type Page, type Route } from '@playwright/test'
import { createRootText, linearizeRootText, RmDocument, rootTextCharPositions, type CrdtId } from '../packages/rm-format/src'
import { decodeSnapshot, decodeSnapshotBatch, encodeSnapshot } from '../packages/sync-engine/src/snapshot'
import { useCloudMode } from './cloud-mode'

useCloudMode()
test.skip(process.env.PUBLIC_GUARDED_SAVES !== '1', 'Requires the guarded build')

const doc = '11111111-1111-4111-a111-111111111111'
const other = '/app/22222222-2222-4222-a222-222222222222/bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const nativeText = (page: Page) => page.locator('.tl-shape[data-shape-type="device-text"]')
const marker = 'Durable before departure'
const publication = (method: string, url: string, snapshot: string) =>
    (method === 'PUT' && url.endsWith(snapshot)) ||
    (method === 'POST' && url.endsWith(snapshot + '-batch'))

async function stampPreviousOperationTail(page: Page, api: string, authority: string, previous: () => boolean) {
    await page.route(url => url.pathname === `${api}/ops`, async route => {
        if (!previous() || route.request().method() !== 'GET') return route.continue()
        const response = await route.fetch()
        await route.fulfill({ response, headers: {
            ...response.headers(), 'x-weft-snapshot-authority': authority,
        } })
    })
}

async function navigate(page: Page, href: string) {
    await page.evaluate(href => {
        const anchor = document.createElement('a')
        anchor.href = href
        document.body.append(anchor)
        anchor.click()
    }, href)
    await expect.poll(() => page.evaluate(() => {
        const controller = (window as any).__weftController
        return controller && `/app/${controller.opts.docId}/${controller.opts.pageId}`
    })).toBe(href)
}

function localNativeDraft(page: Page): Promise<string | null> {
    return page.evaluate(async () => {
        const session = (window as any).__weftController.session
        const pending = await session.storage.get(session.pendingKey())
        return pending ? new TextDecoder().decode(pending) : null
    })
}

async function typeNativeDraft(page: Page, message: string) {
    await page.evaluate(() => { (window as any).__weftEditor.setEditingShape('shape:device-text') })
    await expect(nativeText(page).locator('.ProseMirror')).toBeFocused()
    await page.keyboard.type(message)
    await page.keyboard.press('Escape')
    await expect(nativeText(page)).toHaveText(message)
}

async function seedNativeColumn(page: Page, api: string) {
    const rm = RmDocument.empty(crypto.randomUUID())
    createRootText(rm)
    const body = encodeSnapshot(rm.serialize(), { shapes: [] })
    const response = await page.request.put(api + '/snapshot', { data: Buffer.from(body) })
    expect(response.ok()).toBe(true)
    return async () => {
        const rm = await page.request.get(api + '/rm')
        expect(rm.ok()).toBe(true)
        return rm.body()
    }
}

test('older relays still read clean pages and keep unsupported native edits local', async ({ page }) => {
    const sheet = crypto.randomUUID()
    const api = `/api/documents/${doc}/pages/${sheet}`
    const readRm = await seedNativeColumn(page, api)
    const before = await readRm()
    await page.route(`**${api}/snapshot`, async route => {
        const response = await route.fetch()
        const headers = response.headers()
        // A relay may support specialized image receipts but not generic
        // guarded saves. Its authority alone is not write capability.
        delete headers['x-weft-guarded-save']
        await route.fulfill({ response, headers })
    })
    const writes: string[] = []
    page.on('request', request => {
        if (request.method() !== 'GET' && new URL(request.url()).pathname.startsWith(api)) writes.push(request.url())
    })

    await page.goto(`/app/${doc}/${sheet}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const message = 'Local text on an older relay'
    await typeNativeDraft(page, message)
    await expect(page.getByTestId('sync-status')).toHaveText('changes held')
    await expect.poll(() => localNativeDraft(page)).toContain(message)
    const original = await localNativeDraft(page)
    await page.reload()
    await expect(nativeText(page)).toHaveText(message)
    await expect(page.getByTestId('sync-status')).toHaveText('changes held')
    expect(await localNativeDraft(page)).toBe(original)
    expect(writes).toEqual([])
    expect(await readRm()).toEqual(before)
})

test('a changed relay generation rejects the same saved native text request', async ({ page }) => {
    const sheet = crypto.randomUUID()
    const api = `/api/documents/${doc}/pages/${sheet}`
    const readRm = await seedNativeColumn(page, api)
    const before = await readRm()
    const previousEpoch = crypto.randomUUID()
    let previousRelay = true
    await stampPreviousOperationTail(page, api, previousEpoch, () => previousRelay)
    await page.route(`**${api}/snapshot`, async route => {
        if (!previousRelay) return route.continue()
        const response = await route.fetch()
        const headers = response.headers()
        expect(headers['x-weft-snapshot-authority']).toBeTruthy()
        await route.fulfill({ response, headers: { ...headers, 'x-weft-snapshot-authority': previousEpoch } })
    })
    const beforeRestore: Array<{ id: string | undefined, epoch: string | undefined, bytes: string | undefined }> = []
    const afterRestore: typeof beforeRestore = []
    await page.route(`**${api}/snapshot-batch`, async route => {
        const request = route.request()
        const capture = {
            id: request.headers()['x-snapshot-publication-id'],
            epoch: request.headers()['x-weft-save-epoch'],
            bytes: request.postDataBuffer()?.toString('base64'),
        }
        if (previousRelay) {
            beforeRestore.push(capture)
            return route.abort('connectionreset')
        }
        const response = await route.fetch()
        expect(response.status()).toBe(409)
        expect(await response.json()).toMatchObject({ reason: 'save-epoch' })
        afterRestore.push(capture)
        return route.fulfill({ response })
    })

    await page.goto(`/app/${doc}/${sheet}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const message = 'Keep the draft after a relay restore'
    await typeNativeDraft(page, message)
    await expect.poll(() => beforeRestore.length).toBeGreaterThan(0)
    await expect.poll(() => localNativeDraft(page)).toContain(message)
    const saved = await localNativeDraft(page)
    previousRelay = false
    await page.reload()
    await expect(nativeText(page)).toHaveText(message)
    await expect.poll(() => afterRestore.length).toBeGreaterThan(0)
    expect(beforeRestore[0]).toMatchObject({ id: expect.any(String), epoch: previousEpoch, bytes: expect.any(String) })
    expect(afterRestore[0]).toEqual(beforeRestore[0])
    const batch = decodeSnapshotBatch(Buffer.from(beforeRestore[0]!.bytes!, 'base64'))
    const draft = RmDocument.parse(decodeSnapshot(batch.snapshot).rm).tree().rootText!
    expect(linearizeRootText(draft).flatMap(paragraph => paragraph.spans.map(span => span.text))).toEqual([message])
    expect(await localNativeDraft(page)).toBe(saved)
    await expect(page.getByTestId('sync-status')).toHaveText('changes held')
    await page.evaluate(() => { (window as any).__weftEditor.setEditingShape('shape:device-text') })
    await expect(nativeText(page).locator('.ProseMirror')).toBeFocused()
    await page.keyboard.press('End')
    await page.keyboard.type(' plus later work')
    await page.keyboard.press('Escape')
    await expect(nativeText(page)).toHaveText(message + ' plus later work')
    await expect(page.getByTestId('sync-status')).toHaveText('changes held')
    const updated = await localNativeDraft(page)
    expect(updated).toContain('plus later work')
    expect(JSON.parse(updated!).publication).toEqual(JSON.parse(saved!).publication)

    await page.getByTestId('sync-toggle').click()
    const started = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Download queued changes' }).click()
    const download = await started
    expect(download.suggestedFilename()).toBe(sheet + '-queued-changes.json')
    const { readFile } = await import('node:fs/promises')
    expect(await readFile((await download.path())!, 'utf8')).toBe(updated)
    expect(await localNativeDraft(page)).toBe(updated)
    for (const attempt of afterRestore) expect(attempt).toEqual(beforeRestore[0])
    expect(await readRm()).toEqual(before)
})

test('unstaged native text is not reauthored against a different relay incarnation', async ({ page }) => {
    const sheet = crypto.randomUUID()
    const api = `/api/documents/${doc}/pages/${sheet}`
    const readRm = await seedNativeColumn(page, api)
    const before = await readRm()
    const previousAuthority = crypto.randomUUID()
    let oldProcess = true, blockPull = false, heldPull = false, writes = 0
    await stampPreviousOperationTail(page, api, previousAuthority, () => oldProcess)
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    await page.route(`**${api}/snapshot`, async route => {
        if (!oldProcess) return route.continue()
        if (blockPull) {
            heldPull = true
            await hold
            return route.abort().catch(() => {}) // The reload can cancel the held request first.
        }
        const response = await route.fetch()
        await route.fulfill({ response, headers: {
            ...response.headers(), 'x-weft-snapshot-authority': previousAuthority,
        } })
    })
    await page.route(`**${api}/snapshot-batch`, route => {
        writes++
        return route.continue()
    })
    try {
        await page.goto(`/app/${doc}/${sheet}`)
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        blockPull = true
        const text = 'Unsent words on the older checkpoint'
        await typeNativeDraft(page, text)
        await expect.poll(() => heldPull).toBe(true)
        await expect.poll(() => localNativeDraft(page)).toContain(text)
        const pending = await localNativeDraft(page)
        expect(JSON.parse(pending!)).toMatchObject({ authority: previousAuthority })
        expect(JSON.parse(pending!).publication).toBeUndefined()

        oldProcess = false
        await page.reload()
        await expect(nativeText(page)).toHaveText(text)
        await expect(page.getByTestId('sync-status')).toHaveText('changes held')
        expect(await localNativeDraft(page)).toBe(pending)
        expect(writes).toBe(0)
        expect(await readRm()).toEqual(before)
    } finally {
        release()
    }
})

for (const fault of ['failed write', 'persisted write with lost reply', 'persisted write with lost reply across restart'] as const) {
    test(`typed native edit survives departure and ${fault}`, async ({ page, browser }) => {
        const sheet = crypto.randomUUID()
        const here = `/app/${doc}/${sheet}`
        const snapshot = `/api/documents/${doc}/pages/${sheet}/snapshot`
        await page.goto(here)
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        const initialized = page.waitForResponse(r => publication(r.request().method(), r.url(), snapshot) && r.ok())
        await page.evaluate(() => (window as any).__weftController.editRootText({ create: {} }))
        await initialized
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        await page.evaluate(() => { (window as any).__weftEditor.setEditingShape('shape:device-text') })
        await expect(nativeText(page).locator('.ProseMirror')).toBeVisible()
        await page.keyboard.type(marker)

        let hold = true
        let restarted = false
        const nextAuthority = crypto.randomUUID()
        const requests: Array<{ id: string | undefined, bytes: string | undefined }> = []
        let injected = false
        // Emulate the restarted relay's authority for the exact receipt and
        // both reads. The file-backed relay test also restarts the database.
        const restartedReply = async (route: Route) => {
            const response = await route.fetch()
            return route.fulfill({ response, headers: {
                ...response.headers(), 'x-weft-snapshot-authority': nextAuthority,
            } })
        }
        await page.route(`**/api/documents/${doc}/pages/${sheet}/ops*`, route =>
            restarted && route.request().method() === 'GET' ? restartedReply(route) : route.continue())
        await page.route(`**${snapshot}*`, async route => {
            if (!publication(route.request().method(), route.request().url(), snapshot)) {
                return restarted && route.request().method() === 'GET' ? restartedReply(route) : route.continue()
            }
            requests.push({
                id: route.request().headers()['x-snapshot-publication-id'],
                bytes: route.request().postDataBuffer()?.toString('base64'),
            })
            if (!hold) return restarted ? restartedReply(route) : route.continue()
            if (fault !== 'failed write' && requests.length === 1) {
                const accepted = await route.fetch()
                expect(accepted.ok()).toBe(true)
                injected = true
                return route.abort('connectionreset')
            }
            injected = true
            return route.fulfill({ status: 503 })
        })
        await navigate(page, other)
        await navigate(page, here)
        await expect(nativeText(page)).toHaveText(marker)
        await expect.poll(() => injected).toBe(true)
        restarted = fault === 'persisted write with lost reply across restart'
        await page.reload()
        await expect(nativeText(page)).toHaveText(marker)
        hold = false

        // A different browser context has no local notebook replica and can
        // only display data received from the actual synthetic relay.
        const observer = await browser.newContext()
        try {
            await observer.addInitScript(() => {
                localStorage.setItem('weft-server-url', location.origin)
                localStorage.setItem('weft-dev-user', 'e2e')
                localStorage.setItem('weft-clerk-pk', '')
            })
            await expect(page.getByTestId('sync-status')).toHaveText('synced')
            const independent = await observer.newPage()
            await independent.goto(page.url())
            await expect(nativeText(independent)).toHaveText(marker)
            expect(await localNativeDraft(page)).toBeNull()
            expect(requests.length).toBeGreaterThanOrEqual(2)
            expect(requests[0]?.id).toBeTruthy()
            expect(requests[0]?.bytes).toBeTruthy()
            for (const request of requests) expect(request).toEqual(requests[0])
        } finally {
            await observer.close()
        }
    })
}

test('first native text after an ops-only pen save survives a lost receipt and hard reload', async ({ page, browser }) => {
    const sheet = crypto.randomUUID()
    const here = `/app/${doc}/${sheet}`
    const api = `/api/documents/${doc}/pages/${sheet}`
    const ink = (p: Page) => p.locator('.tl-shape[data-shape-type="draw"]')
    const sync = page.getByTestId('sync-status')
    const message = 'Text added after ink'
    const inspect = (bytes: Uint8Array) => {
        const rm = RmDocument.parse(bytes)
        const authors = rm.authorTable()
        const ref = (id: CrdtId) => [id.part1 === 0 ? null : authors.get(id.part1), id.part2]
        const text = rm.tree().rootText
        return {
            strokes: rm.blocks.flatMap(b => b.type === 'sceneLineItem' && b.line && !b.deletedLength
                ? [{ id: ref(b.itemId), points: b.line.points }] : []),
            text: text ? linearizeRootText(text).map(p => p.spans.map(s => s.text).join('')) : [],
            textIds: text ? rootTextCharPositions(text).filter(c => !c.deleted).map(c => ref(c.id)) : [],
        }
    }
    const relayPage = async () => {
        const response = await page.request.get(api + '/rm')
        expect(response.status()).toBe(200)
        return inspect(await response.body())
    }

    await page.goto(here)
    await expect(sync).toHaveText('synced')
    const pen = page.waitForResponse(r => r.url().endsWith(api + '/ops-batch') &&
        r.request().method() === 'POST' && r.ok())
    await page.keyboard.press('d')
    const box = (await page.locator('.tl-canvas').boundingBox())!
    await page.mouse.move(box.x + 220, box.y + 220)
    await page.mouse.down()
    await page.mouse.move(box.x + 280, box.y + 246, { steps: 8 })
    await page.mouse.move(box.x + 320, box.y + 220, { steps: 6 })
    await page.mouse.up()
    await pen
    await expect(ink(page)).toHaveCount(1)
    await expect(sync).toHaveText('synced')
    expect((await page.request.get(api + '/snapshot')).status()).toBe(204)
    const before = await relayPage()
    expect(before.strokes).toHaveLength(1)
    expect(before.strokes[0]!.id[0]).toEqual(expect.any(String))
    expect(before.text).toEqual([])

    // The toolbar creates an empty native column before editing. Hold the
    // pull so this write and the typed content are in the first checkpoint.
    let pullHeld = false, releasePull!: () => void
    const holdPull = new Promise<void>(resolve => { releasePull = resolve })
    await page.route(`**${api}/snapshot`, async route => {
        if (!pullHeld && route.request().method() === 'GET') {
            pullHeld = true
            await holdPull
        }
        await route.continue()
    })
    let accepted: { seq: number, merged: boolean } | undefined
    let recovered: typeof accepted
    let allowRetry = false
    let frozenText: ReturnType<typeof inspect> | undefined
    const requests: { id: string | undefined, authority: string | undefined, base: string | undefined, bytes: string }[] = []
    await page.route(`**${api}/snapshot-batch`, async route => {
        const request = route.request()
        const headers = request.headers()
        const body = request.postDataBuffer()!
        requests.push({
            id: headers['x-snapshot-publication-id'], authority: headers['x-weft-save-epoch'],
            base: headers['x-snapshot-base-seq'], bytes: body.toString('base64'),
        })
        if (requests.length === 1) {
            const batch = decodeSnapshotBatch(body)
            frozenText = inspect(decodeSnapshot(batch.snapshot).rm)
            expect(batch.deltas).toHaveLength(0)
            expect(frozenText.strokes).toEqual(before.strokes)
            expect(frozenText.text).toEqual([message])
            expect(frozenText.textIds).toHaveLength(message.length)
            expect(frozenText.textIds.every(([author]) => typeof author === 'string')).toBe(true)
            const response = await route.fetch()
            expect(response.status()).toBe(200)
            accepted = await response.json()
            return route.abort('connectionreset')
        }
        if (!allowRetry) return route.fulfill({ status: 503 })
        const response = await route.fetch()
        expect(response.status()).toBe(200)
        recovered = await response.json()
        return route.fulfill({ response })
    })
    try {
        await page.getByTestId('tools.device-text').click()
        const editor = nativeText(page).locator('.ProseMirror')
        await expect(editor).toBeFocused()
        await expect.poll(() => pullHeld).toBe(true)
        await page.keyboard.type(message)
        await page.keyboard.press('Escape')
        await expect(nativeText(page)).toHaveText(message)
        await expect.poll(() => localNativeDraft(page)).toContain(message)
        expect(JSON.parse((await localNativeDraft(page))!).publication).toBeUndefined()
        expect(requests).toEqual([])
    } finally {
        releasePull()
    }
    await expect.poll(() => accepted).toEqual(expect.objectContaining({ seq: expect.any(Number) }))
    const frozen = await localNativeDraft(page)
    expect(JSON.parse(frozen!).publication).toMatchObject({ id: requests[0]!.id, payload: requests[0]!.bytes })
    expect(await relayPage()).toEqual(frozenText)
    await page.reload()
    await expect(nativeText(page)).toHaveText(message)
    await expect(ink(page)).toHaveCount(1)
    expect(await localNativeDraft(page)).toBe(frozen)
    allowRetry = true
    await expect(sync).toHaveText('synced', { timeout: 20_000 })
    expect(recovered).toEqual(accepted)
    expect(requests[0]).toMatchObject({ id: expect.any(String), authority: expect.any(String), base: '0' })
    expect(requests.length).toBeGreaterThanOrEqual(2)
    for (const request of requests) expect(request).toEqual(requests[0])
    expect(await localNativeDraft(page)).toBeNull()
    expect((await page.request.get(api + '/snapshot')).headers()['x-snapshot-seq']).toBe(String(accepted!.seq))
    expect(await relayPage()).toEqual(frozenText)

    const observer = await browser.newContext()
    try {
        await observer.addInitScript(() => {
            localStorage.setItem('weft-server-url', location.origin)
            localStorage.setItem('weft-dev-user', 'e2e')
            localStorage.setItem('weft-clerk-pk', '')
        })
        const replica = await observer.newPage()
        await replica.goto(page.url())
        await expect(nativeText(replica)).toHaveText(message)
        await expect(ink(replica)).toHaveCount(1)
    } finally {
        await observer.close()
    }
})

test('guarded startup does not read or clear an unattributed legacy browser queue', async ({ page }) => {
    const sheet = crypto.randomUUID()
    const here = `/app/${doc}/${sheet}`
    const oldText = 'Old account draft'
    const before = await page.goto('/')
    expect(before?.ok()).toBe(true)
    const key = `page/${doc}/${sheet}/pending/${crypto.randomUUID()}`
    const legacyBytes = JSON.stringify([{
        type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: oldText }],
    }])
    const openLegacy = async (write: boolean) => page.evaluate(({ key, legacyBytes, write }) =>
        new Promise<string | null>((resolve, reject) => {
            const open = indexedDB.open('weft', 1)
            open.onerror = () => reject(open.error)
            open.onupgradeneeded = () => open.result.createObjectStore('pages')
            open.onsuccess = () => {
                const db = open.result
                const txn = db.transaction('pages', write ? 'readwrite' : 'readonly')
                const data = txn.objectStore('pages')
                const request = write ? data.put(new TextEncoder().encode(legacyBytes), key) : data.get(key)
                txn.onabort = () => { db.close(); reject(txn.error) }
                txn.oncomplete = () => {
                    db.close()
                    resolve(!write && request.result ? new TextDecoder().decode(request.result) : null)
                }
            }
        }), { key, legacyBytes, write })
    await openLegacy(true)
    await page.goto(here)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await expect(nativeText(page)).toHaveCount(0)

    await page.evaluate(async () => {
        const controller = (window as any).__weftController
        await controller.editRootText({ create: {}, inserts: [{ afterKey: null, text: 'New owner edit' }] })
        await controller.saveBeforeNavigation()
    })
    await expect(nativeText(page)).toHaveText('New owner edit')
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await page.reload()
    await expect(nativeText(page)).toHaveText('New owner edit')
    expect(await openLegacy(false)).toBe(legacyBytes)
})

test('a temporary paint failure recovers the visible page after a guarded save', async ({ page }) => {
    const here = `/app/${doc}/${crypto.randomUUID()}`
    await page.goto(here)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const expected = 'Repainted without re-saving'
    await page.evaluate(async value => {
        const w = window as any
        const controller = w.__weftController
        const onPatches = controller.onPatches.bind(controller)
        controller.onPatches = (patches: Array<{ type: string }>) => {
            if (patches.some(patch => patch.type === 'document-replaced') && !w.failedReceiptPaint) {
                w.failedReceiptPaint = true
                controller.remote(() => controller.editor.deleteShape('shape:device-text'))
                throw new Error('Synthetic paint stopped midway')
            }
            return onPatches(patches)
        }
        await controller.editRootText({ create: {}, inserts: [{ afterKey: null, text: value }] })
        await controller.saveBeforeNavigation()
    }, expected)
    await expect.poll(() => page.evaluate(() => (window as any).failedReceiptPaint)).toBe(true)
    await expect(nativeText(page)).toHaveText(expected)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await page.reload()
    await expect(nativeText(page)).toHaveText(expected)
})

test('one guarded ops receipt paints a peer move and winning overlay update exactly once', async ({ page }) => {
    const { RmDocument, crdtId } = await import('../packages/rm-format/src/index')
    const { encodeOp, lineBlockToAddOp } = await import('../packages/sync-engine/src/ops')
    const { RM_SCALE } = await import('../packages/rm-ink/src/pen')
    const sheet = crypto.randomUUID()
    const api = `/api/documents/${doc}/pages/${sheet}`
    await page.goto(`/app/${doc}/${sheet}`)
    const synced = page.getByTestId('sync-status')
    await expect(synced).toHaveText('synced')
    await page.keyboard.press('t')
    const box = (await page.locator('.tl-canvas').boundingBox())!
    await page.mouse.click(box.x + box.width / 2 - 60, box.y + 240)
    await page.keyboard.type('Peer move')
    await page.keyboard.press('Escape')
    let shape: import('../packages/sync-engine/src/types').OverlayShape | undefined
    await expect.poll(async () => {
        const response = await page.request.get(api + '/overlay')
        if (!response.ok()) return false
        const overlay = await response.json() as import('../packages/sync-engine/src/types').OverlayDocument
        shape = overlay.shapes.find(entry => entry.kind === 'text')
        return Boolean(shape?.rendered.length)
    }).toBe(true)
    await expect(synced).toHaveText('synced')
    const original = shape!
    const rmResponse = await page.request.get(api + '/rm')
    expect(rmResponse.ok()).toBe(true)
    const rm = RmDocument.parse(new Uint8Array(await rmResponse.body()))
    const dx = 113
    const author = 'cdcd0001-0000-4000-a000-0000000000cd'
    const operations: Uint8Array[] = []
    for (const ref of original.rendered.flatMap(part => part.items)) {
        const id = crdtId(rm.resolveAuthor(ref.authorUuid), ref.clock)
        const source = rm.findLineItem(id)!
        const moved = rm.appendLine({
            ...source.line!, moveId: id,
            points: source.line!.points.map(point => ({ ...point, x: point.x + dx })),
        }, { authorUuid: author, parentId: source.parentId })
        operations.push(encodeOp({ op: 'tombstone', id: { author: ref.authorUuid, clock: ref.clock } }))
        operations.push(encodeOp(lineBlockToAddOp(rm, moved)))
    }
    operations.push(encodeOp({
        op: 'upsert-object', id: original.shapeId, objType: original.kind, props: original.props,
        transform: { x: original.x, y: original.y, rotation: original.rotation },
        rendered: original.rendered, version: { actor: author, ts: original.version.ts + 1 },
        renderRevision: 'peer-overlay',
    }))
    let interleaved = false
    await page.route(`**${api}/ops-batch`, async route => {
        if (interleaved) return route.continue()
        const accepted = await route.fetch()
        expect(accepted.ok()).toBe(true)
        const peer = await page.request.post(api + '/ops', {
            data: { ops: operations.map(bytes => Buffer.from(bytes).toString('base64')), author },
        })
        expect(peer.ok()).toBe(true)
        interleaved = true
        await route.fulfill({ response: accepted })
    })
    await page.evaluate(async () => {
        const w = window as any
        const controller = w.__weftController
        const original = controller.onPatches.bind(controller)
        w.receiptPaints = []
        controller.onPatches = (patches: Array<{ type: string }>) => {
            w.receiptPaints.push(...patches.map(patch => patch.type))
            original(patches)
        }
        w.__weftEditor.createShape({ id: 'shape:guarded-move-trigger', type: 'geo', x: 100, y: 240 })
        await controller.saveBeforeNavigation()
    })
    await expect.poll(() => interleaved).toBe(true)
    await expect(synced).toHaveText('synced')
    const view = await page.evaluate(id => {
        const w = window as any
        return { x: w.__weftEditor.getShape(id)?.x, paints: w.receiptPaints }
    }, original.shapeId)
    expect(view.x).toBeCloseTo(original.x + dx * RM_SCALE, 4)
    expect(view.paints).toEqual(['document-replaced'])
})
