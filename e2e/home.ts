import type { Page } from '@playwright/test'

// The self-hosted root opens the library. Pages serves the marketing site here.
export async function home({ page }: { page: Page }) {
    await page.route('/', route => route.fulfill({ path: 'apps/web/build/index.html', contentType: 'text/html' }))
}
