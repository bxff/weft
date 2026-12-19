import { defineConfig } from '@playwright/test'

const origin = 'http://127.0.0.1:' + (process.env.WEFT_E2E_PORT || 9100)

export default defineConfig({
    testDir: 'e2e',
    timeout: 60_000,
    retries: 0,
    use: {
        channel: process.env.WEFT_E2E_FULL_CHROMIUM === '1' ? 'chromium' : undefined,
        baseURL: origin,
        screenshot: 'only-on-failure',
        trace: 'retain-on-failure',
    },
    webServer: {
        // absolute bun path: Playwright's spawned /bin/sh may not have it on PATH
        command: '"$HOME/.bun/bin/bun" --no-env-file scripts/e2e-serve.ts',
        url: origin + '/api/health',
        reuseExistingServer: false,
        gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
        timeout: 60_000,
    },
})
