import { expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { zip } from '../fixtures/archive'
import { RmDocument } from '../packages/rm-format/src/index'
import { applyOps } from '../packages/sync-engine/src/apply-ops'
import { addText, createLibrary, login, openNotebook, test, unlock } from './notebook'

test('a remote label does not decode an unchanged page photo again', async ({ page, browser }) => {
    const key = await createLibrary(page)
    const id = crypto.randomUUID(), sheet = crypto.randomUUID(), assetUuid = crypto.randomUUID()
    const authorUuid = crypto.randomUUID(), filename = assetUuid + '.png'
    const original = RmDocument.empty(authorUuid)
    applyOps(original, { shapes: [] }, [{
        type: 'insert-image', assetUuid, filename,
        vertices: [-100, 50, 0, 0, 100, 50, 1, 0, 100, 250, 1, 1, -100, 250, 0, 1],
    }], { authorUuid })
    const png = readFileSync('fixtures/test-photo.png')
    const book = zip([
        [id + '.metadata', JSON.stringify({ type: 'DocumentType' })],
        [id + '.content', JSON.stringify({ formatVersion: 1, pages: [sheet] })],
        [id + '/' + sheet + '.rm', original.serialize()],
        [id + '/' + sheet + '/' + filename, png],
    ])
    await page.getByLabel('Import files').setInputFiles({ name: 'Picture.rmdoc', buffer: book, mimeType: 'application/zip' })
    const conversions = await page.evaluateHandle(size => {
        let count = 0
        const original = FileReader.prototype.readAsDataURL
        FileReader.prototype.readAsDataURL = function (blob) {
            if (blob.type === 'image/png' && blob.size === size) count++
            original.call(this, blob)
        }
        return () => count
    }, png.byteLength)
    await openNotebook(page, 'Picture')
    const photo = page.locator('[data-shape-type=image] img')
    const ready = () => photo.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 1)
    await expect.poll(ready).toBe(true)
    expect(await conversions.evaluate(read => read())).toBe(1)
    const peer = await browser.newPage()
    await login(peer)
    await unlock(peer, key)
    await openNotebook(peer, 'Picture')
    await addText(peer, 'Caption')
    await expect(peer.getByText('Synced with Weft.', { exact: true })).toBeVisible()
    await peer.close()
    await page.bringToFront()
    await expect(page.locator('[data-shape-type=text]').filter({ hasText: 'Caption' })).toBeVisible({ timeout: 12000 })
    await expect.poll(ready).toBe(true)
    expect(await conversions.evaluate(read => read())).toBe(1)
})
