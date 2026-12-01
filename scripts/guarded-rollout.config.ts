import { defineConfig } from '@playwright/test'

export default defineConfig({
    testDir: '.',
    testMatch: 'guarded-rollout.spec.ts',
    workers: 1,
    timeout: 45_000,
    use: { serviceWorkers: 'allow', trace: 'retain-on-failure' },
})
