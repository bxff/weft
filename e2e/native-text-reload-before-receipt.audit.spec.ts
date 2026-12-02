import { test, expect, type Page } from '@playwright/test'
import { useCloudMode } from './cloud-mode'

useCloudMode()

const DOC2 = '/app/22222222-2222-4222-a222-222222222222/bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'

async function spaNav(page: import('@playwright/test').Page, href: string) {
    await page.evaluate((h) => {
        const a = document.createElement('a')
        a.href = h
        document.body.appendChild(a)
        a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }))
    }, href)
}

async function activeRoute(page: Page, href: string) {
    await expect.poll(() => page.evaluate(() => {
        const controller = (window as unknown as {
            __weftController?: { opts: { docId: string; pageId: string } }
        }).__weftController
        if (controller) return `/app/${controller.opts.docId}/${controller.opts.pageId}`
    })).toBe(href)
}

async function delayNextPendingWrite(page: Page) {
    await page.evaluate(() => {
        const w = window as any
        const storage = w.__weftController.session.storage
        const set = storage.set.bind(storage)
        storage.set = async (key: string, value: Uint8Array) => {
            if (key.includes('/pending/')) {
                storage.set = set
                await new Promise<void>(resolve => { w.__releaseStorage = resolve })
            }
            return set(key, value)
        }
    })
}

test('native device text survives hard reload before a relay write receipt', async ({ page }, testInfo) => {
    const from = `/app/11111111-1111-4111-a111-111111111111/${crypto.randomUUID()}`
    const endpoint = from.replace('/app/', '/api/documents/').replace(/([^/]+)$/, 'pages/$1')
    let blockWrites = false
    let rejectedWrites = 0
    const relayContainsText = async () => {
        const response = await page.request.get(endpoint + '/snapshot')
        return response.ok() && (await response.body()).includes(Buffer.from('Saved before departure'))
    }
    await page.route(url => url.pathname.startsWith(endpoint + '/'), route => {
        if (!blockWrites || !['PUT', 'POST'].includes(route.request().method())) return route.continue()
        rejectedWrites++
        return route.fulfill({ status: 503, body: '' })
    })
    await page.goto(from)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await page.evaluate(async () => {
        const w = window as any
        await w.__weftController.editRootText({ create: {} })
        w.__weftEditor.setEditingShape('shape:device-text')
    })
    const column = page.locator('.tl-shape[data-shape-type="device-text"]')
    await expect(column.locator('.ProseMirror')).toBeVisible()
    await expect.poll(async () => (await page.request.get(endpoint + '/snapshot')).status()).toBe(200)
    await page.keyboard.type('Saved before departure')
    await expect(page.getByTestId('sync-status')).toHaveText('synced')

    blockWrites = true
    await delayNextPendingWrite(page)
    await page.evaluate(() => {
        const w = window as any
        const controller = w.__weftController
        const ensureFont = controller.ensureFont.bind(controller)
        controller.ensureFont = async () => {
            controller.ensureFont = ensureFont
            await new Promise<void>(resolve => { w.__releaseFont = resolve })
            return ensureFont()
        }
    })
    await spaNav(page, DOC2)
    await page.waitForFunction(() => !!(window as any).__releaseFont, undefined, { timeout: 5000 })
    await activeRoute(page, from)
    await page.evaluate(() => (window as any).__releaseFont())
    await page.waitForFunction(() => !!(window as any).__releaseStorage, undefined, { timeout: 5000 })
    await activeRoute(page, from)
    await page.evaluate(() => (window as any).__releaseStorage())
    await activeRoute(page, DOC2)
    await expect(column).toHaveCount(0)
    await spaNav(page, from)
    await activeRoute(page, from)
    await expect(column).toContainText('Saved before departure')
    // Keep the same immediately-after-paint reload that failed in CI.
    try {
        await page.reload()
        await expect(column).toContainText('Saved before departure')
        expect(await relayContainsText()).toBe(false)
        blockWrites = false
        await expect.poll(relayContainsText, { timeout: 20_000 }).toBe(true)
    } catch (error) {
        const local = await page.evaluate(() => {
            const scope = window as any
            const current = scope.__weftController?.session
            return { pending: current?.pendingCount, cachePrimary: current?.cachePrimary,
                textPainted: !!document.querySelector('.tl-shape[data-shape-type="device-text"]')
                    ?.textContent?.includes('Saved before departure') }
        }).catch(() => null)
        await testInfo.attach('synthetic-reload-state', {
            body: JSON.stringify({ local, blockWrites, rejectedWrites, relayContainsText: await relayContainsText().catch(() => null) }),
            contentType: 'application/json',
        })
        throw error
    }
})

