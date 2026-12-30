import { expect, type Page, type Request } from '@playwright/test'
import { addText, button, canvas, createItem, createLibrary, expectPagePhoto, login, openNotebook, test, unlock } from './notebook'
import { directoryId, notebookAppend } from './v3'

test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' })

// A real picture larger than the 32 KiB inline limit goes through PUT before
// its save can be appended. Use the app's file-paste handling while offline.
async function pastePhoto(page: Page) {
    await canvas(page).click()
    await page.evaluate(async () => {
        const paper = document.createElement('canvas')
        paper.width = paper.height = 128
        const ctx = paper.getContext('2d')!
        const image = ctx.createImageData(128, 128)
        crypto.getRandomValues(image.data)
        ctx.putImageData(image, 0, 0)
        const png = await new Promise<Blob>(resolve => paper.toBlob(blob => resolve(blob!)))
        const data = new DataTransfer()
        data.items.add(new File([png], 'photo.png', { type: 'image/png' }))
        document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    })
    await expectPagePhoto(page, 128, 128)
}

for (const race of ['pause', 'folder Trash', 'pause during photo staging', 'unrelated folder creation'])
    test('a queued edit delayed in transit respects a later ' + race, async ({ page, context, browser }) => {
        const trash = race === 'folder Trash', photo = race === 'pause during photo staging'
        const unrelated = race === 'unrelated folder creation'
        // Closed books use Library.resumeEdits. The other cases exercise the live editor.
        const closed = trash || photo
        const code = await createLibrary(page)
        if (trash) {
            await createItem(page, 'Archived', 'folder')
            await button(page, 'Archived').click()
        }
        await createItem(page, 'Draft')
        await openNotebook(page, 'Draft')
        const directory = directoryId(page)
        const synced = (tab: Page) => tab.getByText('Synced with Weft.', { exact: true })
        await expect(synced(page)).toBeVisible()
        const text = 'Held offline'
        const shape = (tab: Page) => tab.locator(photo ? '.tl-shape[data-shape-type=image]' : '.tl-shape[data-shape-type=text]')
        const verify = async (tab: Page) => {
            if (photo) await expectPagePhoto(tab, 128, 128)
            else await expect(shape(tab)).toHaveText(text, { timeout: 10_000 })
        }
        const peer = await browser.newPage()
        let release!: () => void
        const gate = new Promise<void>(resolve => { release = resolve })
        try {
            await login(peer)
            await unlock(peer, code)
            const choice = peer.getByRole('checkbox', { name: 'Sync Draft' })
            if (!trash && !unrelated) {
                await peer.goto('/settings')
                await button(peer, 'Storage & sync').click()
                await expect(choice).toBeChecked()
            }
            await context.setOffline(true)
            await page.bringToFront()
            if (photo) await pastePhoto(page)
            else await addText(page, text)
            await expect(page.getByText('Saved in this browser.', { exact: true })).toBeVisible()
            if (closed) {
                await button(page, 'Close').click()
                await expect(button(page, 'Draft')).toBeVisible()
            }

            // Let the real directory check finish. Delay only the resulting
            // write, so a peer can commit a different policy before it lands.
            const target = (r: Request) => photo ? r.method() === 'PUT' && r.url().includes('/objects/')
                : notebookAppend(r, directory)
            const appends: number[] = []
            const observe = (tab: Page) => tab.on('response', r => {
                if (notebookAppend(r.request(), directory)) appends.push(r.status())
            })
            observe(page)
            await page.route('**/api/encrypted/v3/**', async route => {
                if (target(route.request())) await gate
                await route.continue()
            })
            const held = page.waitForRequest(target)
            await context.setOffline(false)
            await held
            await peer.bringToFront()
            const changed = peer.waitForResponse(r => r.ok() && r.url().endsWith('/api/encrypted/v3/commit'))
            if (unrelated) await createItem(peer, 'Unrelated', 'folder')
            else if (trash) {
                await button(peer, 'Actions for Archived').click()
                peer.once('dialog', dialog => dialog.accept())
                await peer.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click()
                await button(peer, 'Trash').click()
                await expect(button(peer, 'Restore Archived')).toBeEnabled()
            } else {
                await choice.click()
                await expect(choice).not.toBeChecked()
            }
            await changed
            const reply = page.waitForResponse(r => target(r.request()))
            release()
            expect((await reply).status()).toBe(409)
            await page.bringToFront()
            if (unrelated) {
                await expect(synced(page)).toBeVisible({ timeout: 10_000 })
                await openNotebook(peer, 'Draft')
                await verify(peer)
                expect(appends).toEqual([409, 200])
                return
            }

            await expect(page.getByText(closed ? 'Edits to “Draft” are saved only in this browser.'
                : 'Sync is off. Edits stay in this browser.', { exact: false })).toBeVisible({ timeout: 12_000 })
            if (!closed) await verify(page)
            await context.setOffline(true)
            await page.close({ runBeforeUnload: false })
            await peer.bringToFront()
            if (trash) {
                await button(peer, 'Restore Archived').click()
                await expect(button(peer, 'Restore Archived')).toHaveCount(0)
            } else {
                await choice.click()
                await expect(choice).toBeChecked()
            }
            await peer.goto('/library')
            if (trash) await button(peer, 'Archived').click()
            await openNotebook(peer, 'Draft')
            await expect(synced(peer)).toBeVisible()
            await expect(shape(peer)).toHaveCount(0)
            expect(appends).toEqual(photo ? [] : [409])

            // Only the restarted sender still has this edit. It must deliver
            // once, with the original image if object staging was interrupted.
            await context.setOffline(false)
            const restarted = await context.newPage()
            observe(restarted)
            // Let the library deliver the closed outbox. Opening the editor
            // first could cancel the HTTP reply after the relay committed.
            const receipt = restarted.waitForResponse(r =>
                r.ok() && notebookAppend(r.request(), directory), { timeout: 12_000 })
            await restarted.goto('/library')
            await receipt
            if (trash) await button(restarted, 'Archived').click()
            await openNotebook(restarted, 'Draft')
            await verify(restarted)
            await expect(synced(restarted)).toBeVisible({ timeout: 10_000 })
            await verify(peer)
            expect(appends.filter(status => status === 200)).toHaveLength(1)
        } finally { release(); await peer.close() }
    })
