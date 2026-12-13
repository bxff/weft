import { expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'

export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
export const canvas = (page: Page) => page.locator('.tl-canvas')

export async function login(page: Page) {
    await page.goto('/login')
    await page.getByTestId('selfhost-password').fill('browser-fixture')
    await page.getByTestId('selfhost-login').click()
    await expect(button(page, 'Create library')).toBeVisible()
}

export async function createLibrary(page: Page) {
    await login(page)
    await button(page, 'Create library').click()
    const saved = page.waitForEvent('download')
    await button(page, 'Save recovery key').click()
    const key = await readFile(await (await saved).path())
    await chooseSavedKey(page, key)
    await expect(button(page, 'Sort documents')).toBeVisible()
    return key
}

export async function chooseSavedKey(page: Page, key: Buffer) {
    const picker = page.waitForEvent('filechooser')
    await button(page, 'Choose saved key').click()
    await (await picker).setFiles({ name: 'library.weft-key', mimeType: 'application/json', buffer: key })
}

export async function unlock(page: Page, key: Buffer) {
    await expect(button(page, 'Open with key')).toBeVisible()
    await page.locator('input[type=file]').setInputFiles({ name: 'library.weft-key', mimeType: 'application/json', buffer: key })
    await expect(button(page, 'Sort documents')).toBeVisible()
}

export async function createItem(page: Page, name: string, kind: 'notebook' | 'folder' = 'notebook') {
    await button(page, 'New ' + kind).click()
    await page.getByPlaceholder(kind === 'folder' ? 'Folder name' : 'Notebook name').fill(name)
    await button(page, 'Create').click()
    await expect(button(page, name)).toBeVisible()
}

export async function openNotebook(page: Page, name: string) {
    await button(page, name).click()
    await expect(canvas(page)).toBeVisible()
    await expect(page.locator('.wf-editor-opening').first()).toBeHidden()
}

export async function addText(page: Page, text: string) {
    const box = (await canvas(page).boundingBox())!
    await page.keyboard.press('t')
    await page.mouse.click(box.x + box.width / 2, box.y + 260)
    await page.keyboard.type(text)
    await page.keyboard.press('Escape')
    await expect(page.locator('.tl-shape[data-shape-type=text]').filter({ hasText: text }).first()).toBeVisible()
}
