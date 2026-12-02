import { expect, test, type WebSocketRoute } from '@playwright/test'
import { useCloudMode } from './cloud-mode'

test.skip(process.env.PUBLIC_GUARDED_SAVES !== '1', 'Requires the guarded build')
useCloudMode()

test('a cold guarded notebook applies current document metadata and drops it after revocation', async ({ page }) => {
    const doc = crypto.randomUUID(), sheet = crypto.randomUUID()
    const template = page.getByTestId('template-underlay')
    const sockets: WebSocketRoute[] = []
    await page.routeWebSocket('**/ws**', socket => { sockets.push(socket) })
    const changed = () => {
        for (const socket of sockets) socket.send(JSON.stringify({ type: 'doc.list.changed' }))
    }

    let name = 'Cold notebook metadata', style = 'P Lines small'
    let reads = 0
    let hold = Promise.withResolvers<void>()
    let requested = Promise.withResolvers<void>()
    await page.route(url => url.pathname === '/api/documents', async route => {
        reads++
        const documents = [{
            id: doc, name, parent: '', type: 'notebook', lastModified: 1,
            pages: [{ id: sheet, template: style }],
        }]
        requested.resolve()
        await hold.promise
        await route.fulfill({ json: { documents } }).catch(error => {
            // The account switch aborts the final request while it is held.
            if (documents[0]!.name !== 'Revoked metadata') throw error
        })
    })

    try {
        await page.goto(`/app/${doc}/${sheet}`)
        await requested.promise
        await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
        await expect(template).toHaveCount(0)
        hold.resolve()
        await expect(page.getByText(name, { exact: true })).toBeVisible()
        await expect(template).toBeVisible()

        const initialReads = reads
        name = 'Updated notebook metadata'
        style = 'Blank'
        changed()
        await expect(page.getByText(name, { exact: true })).toBeVisible()
        await page.waitForFunction(() => (window as Window & {
            __weftController?: { pageMeta: { template: string } }
        }).__weftController?.pageMeta.template === 'Blank')
        await expect(template).toHaveCount(0)
        expect(reads).toBe(initialReads + 1)

        name = 'Revoked metadata'
        style = 'P Lines small'
        hold = Promise.withResolvers<void>()
        requested = Promise.withResolvers<void>()
        changed()
        await requested.promise
        const cancelled = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === '/api/documents')
        await page.evaluate(() => {
            const key = 'weft-dev-user'
            const original = localStorage.getItem(key)!
            for (const user of ['metadata-replacement', original]) {
                localStorage.setItem(key, user)
                window.dispatchEvent(new StorageEvent('storage', { key, newValue: user }))
            }
        })
        await expect(page.getByRole('button', { name: 'Reload to reopen' })).toBeVisible()
        await cancelled
        hold.resolve()
        await expect(page.getByText('Revoked metadata', { exact: true })).toHaveCount(0)
        await expect(template).toHaveCount(0)
    } finally {
        hold.resolve()
    }
})
