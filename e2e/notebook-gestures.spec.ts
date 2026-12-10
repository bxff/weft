import { expect, test, type Page } from '@playwright/test'
import type { Editor } from 'tldraw'
import { RmDocument } from '../packages/rm-format/src/index'
import { encodeSnapshot } from '../packages/sync-engine/src/snapshot'

test.use({ serviceWorkers: 'block' })

function editorInput(page: Page) {
    return page.evaluate(() => {
        const editor = (window as Window & { __weftEditor?: Editor }).__weftEditor
        return { focused: editor?.getIsFocused(), zoom: editor?.getZoomLevel() }
    })
}

function sendWheel(page: Page, selector: string, ctrlKey = true) {
    return page.locator(selector).evaluate((target, ctrlKey) => {
        const event = new WheelEvent('wheel', {
            ctrlKey, deltaY: -100, bubbles: true, cancelable: true,
        })
        target.dispatchEvent(event)
        return event.defaultPrevented
    }, ctrlKey)
}

test('notebook pinch stays with the canvas across page changes', async ({ page, request, baseURL }) => {
    const doc = crypto.randomUUID()
    const first = crypto.randomUUID()
    const second = crypto.randomUUID()
    const owner = 'notebook-gestures-' + doc
    const headers = { authorization: 'Bearer dev:' + owner }
    const nextHref = `/app/${doc}/${second}`
    await page.addInitScript(({ relay, owner }) => {
        localStorage.setItem('weft-server-url', relay)
        localStorage.setItem('weft-clerk-pk', '')
        localStorage.setItem('weft-dev-user', owner)
    }, { relay: baseURL!, owner })
    expect((await request.put('/api/documents', { headers, data: { documents: [{
        id: doc, name: 'Gesture fixture', type: 'notebook', parent: '', lastModified: 1,
        pages: [first, second].map(id => ({ id, template: 'Blank' })),
    }] } })).ok()).toBe(true)
    const snapshot = Buffer.from(encodeSnapshot(RmDocument.empty(crypto.randomUUID()).serialize(), { shapes: [] }))
    for (const id of [first, second]) {
        expect((await request.put(`/api/documents/${doc}/pages/${id}/snapshot`, {
            headers: { ...headers, 'content-type': 'application/octet-stream' }, data: snapshot,
        })).ok()).toBe(true)
    }

    const releasePage = Promise.withResolvers<void>()
    const pageRequested = Promise.withResolvers<void>()
    await page.route(`**/api/documents/${doc}/pages/${second}/**`, async route => {
        if (route.request().method() === 'GET') {
            pageRequested.resolve()
            await releasePage.promise
        }
        await route.continue()
    })

    const header = '.wf-notebook-path'
    const canvas = '[data-testid="editor-root"] .tl-canvas'
    const opening = '[data-testid="editor-root"] .wf-editor-opening'
    try {
        await page.goto(`/app/${doc}/${first}`)
        await expect(page.locator(`${canvas}:not([inert] *)`)).toBeVisible()
        await expect(page.locator(header)).toBeVisible()
        const initialZoom = (await editorInput(page)).zoom!
        const headerPinch = await sendWheel(page, header)
        expect(await sendWheel(page, header, false)).toBe(false)
        expect(await sendWheel(page, canvas)).toBe(true)
        await expect.poll(async () => (await editorInput(page)).zoom).toBeGreaterThan(initialZoom)

        await page.getByRole('button', { name: 'Page 1', exact: true }).click()
        await page.getByRole('navigation', { name: 'Pages' }).locator(`a[href="${nextHref}"]`).click()
        await pageRequested.promise
        await expect(page.locator(opening)).toBeAttached()
        await expect(page.locator(`${canvas}:is([inert] *)`)).toHaveCount(1)
        expect((await editorInput(page)).focused).toBe(false)
        const openingPinch = await sendWheel(page, opening)

        // An outside field can gain keyboard focus while the next page loads.
        // Restoring gesture input must leave the browser's focus there.
        await page.evaluate(() => {
            const field = document.createElement('input')
            field.id = 'outside-editor'
            document.body.append(field)
            field.focus()
        })
        releasePage.resolve()
        await expect(page.locator(`${canvas}:not([inert] *)`)).toBeVisible()
        await expect.poll(async () => (await editorInput(page)).focused).toBe(true)
        await expect(page.locator('#outside-editor')).toBeFocused()
        const nextZoom = (await editorInput(page)).zoom!
        expect(await sendWheel(page, canvas)).toBe(true)
        await expect.poll(async () => (await editorInput(page)).zoom).toBeGreaterThan(nextZoom)
        expect(headerPinch).toBe(true)
        expect(openingPinch).toBe(true)

        await page.getByRole('link', { name: 'Back to Library' }).click()
        await expect(page).toHaveURL(/\/library$/)
        expect(await sendWheel(page, 'body')).toBe(false)
    } finally {
        releasePage.resolve()
    }
})
