import { defineConfig } from '@playwright/test'

export default defineConfig({
    testDir: 'e2e',
    testMatch: 'tablet-delivery.e2e.ts',
    retries: 0,
    use: { channel: process.env.WEFT_E2E_FULL_CHROMIUM === '1' ? 'chromium' : undefined },
})
