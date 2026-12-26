import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { expect, test } from '@playwright/test'

test('dense page saves use the reserved identity and clock and survive failed writes', async ({ page }) => {
    // Skip the lazy PDF and canvas imports used only to validate shared views.
    const bundle = execFileSync(homedir() + '/.bun/bin/bun', ['--no-env-file', 'build', '--target=browser',
        '--format=esm', '--external=../../apps/web/*', 'e2e/browser-save.ts'], { maxBuffer: 2 << 20 })
    await page.route('**/__save', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
    await page.route('**/__save.js', route => route.fulfill({ contentType: 'text/javascript', body: bundle }))
    await page.route('**/__save.wasm', route => route.fulfill({ contentType: 'application/wasm',
        path: 'device/target/revisions/weft_revisions_bg.wasm' }))
    await page.goto('/__save')
    const result = await page.evaluate(async () => {
        const entry = '/__save.js'
        return (await import(entry)).denseSave()
    })
    expect(result).toEqual({ drafts: 3, replaced: true, rolledBack: true, advanced: true, bound: true,
        queued: 5, count: 1604, marks: [900, 910, 920, 930] })
})
