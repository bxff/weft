import type { Page } from '@playwright/test'

export async function openNotebookPanel(page: Page, name: 'Layers' | 'History' | 'Page template') {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name, exact: true }).click()
}
