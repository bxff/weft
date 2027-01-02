import { expect, test as base, type Page } from '@playwright/test'
import { startTestRelay } from './test-relay'

// Each self-hosted instance has a single account and one library.
export const test = base.extend({
    baseURL: async ({}, use) => {
        const relay = await startTestRelay({ WEFT_PASSWORD: 'browser-fixture' },
            { staticDir: 'apps/web/build' })
        try { await use(relay.origin) } finally { await relay.stopAndWait() }
    },
})
export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
    .or(page.getByRole('link', { name, exact: true }).and(page.locator('.wf-library-card-link, .wf-page-arrow')))
export const canvas = (page: Page) => page.locator('.tl-canvas')

// tldraw keeps the placeholder mounted until the real photo loads. Sample
// all images together so the temporary pair is retried, but a duplicate fails.
export async function expectPagePhoto(page: Page, width: number, height: number, src?: string) {
    const shape = page.locator('.tl-shape[data-shape-type=image]')
    await expect(shape).toHaveCount(1)
    const photo = shape.locator('img')
    await expect.poll(() => photo.evaluateAll((nodes, expected) => nodes.map(node => {
        const img = node as HTMLImageElement
        return {
            width: img.naturalWidth, height: img.naturalHeight,
            ready: img.complete, matches: expected === undefined || img.src === expected,
        }
    }), src)).toEqual([{ width, height, ready: true, matches: true }])
    await expect(photo).toBeVisible()
    return photo
}

export async function login(page: Page) {
    await page.goto('/login')
    await page.getByTestId('selfhost-password').fill('browser-fixture')
    await page.getByTestId('selfhost-login').click()
    await page.waitForURL('**/library')
}

export async function createLibrary(page: Page) {
    await login(page)
    await button(page, 'Use a recovery code').click()
    const code = await page.getByTestId('recovery-code').innerText()
    await page.getByLabel('I’ve saved my recovery code').check()
    await button(page, 'Create library').click()
    await expect(button(page, 'Sort documents')).toBeVisible()
    return code
}

export async function unlock(page: Page, code: string) {
    await button(page, 'Use a recovery code').click()
    await page.getByLabel('Recovery code', { exact: true }).fill(code)
    await button(page, 'Open library').click()
    await expect(button(page, 'Sort documents')).toBeVisible()
}

export async function createItem(page: Page, name: string, kind: 'notebook' | 'folder' = 'notebook') {
    await button(page, 'New ' + kind).click()
    await page.getByPlaceholder(kind === 'folder' ? 'Folder name' : 'Notebook name').fill(name)
    await button(page, 'Create').click()
    await expect(button(page, name)).toBeVisible()
}

export async function openNotebook(page: Page, name: string) {
    await page.getByRole('link', { name, exact: true }).and(page.locator('.wf-library-card-link')).click()
    await expect(canvas(page)).toBeVisible()
    await expect(page.locator('.wf-editor-opening').first()).toBeHidden()
}

export async function addText(page: Page, text: string) {
    // The page number can change before the new canvas has mounted.
    await expect(canvas(page)).toBeVisible()
    await expect(page.locator('.wf-editor-opening').first()).toBeHidden()
    const box = (await canvas(page).boundingBox())!
    await page.keyboard.press('t')
    await page.mouse.click(box.x + box.width / 2, box.y + 260)
    // A recently closed layer popover can still be restoring focus.
    // Send characters only to the new label, never to canvas shortcuts.
    const input = page.locator('.tl-shape[data-shape-type=text] .ProseMirror')
    await expect(input).toBeFocused()
    await page.keyboard.type(text)
    await page.keyboard.press('Escape')
    await expect(input).toHaveCount(0)
    await expect(page.locator('.tl-shape[data-shape-type=text]').filter({ hasText: text }).first()).toBeVisible()
}
