// Run against the production build. Each sample opens the same encrypted
// notebook in a clean profile, with no HTTP cache or local revision log.
import { chromium } from '@playwright/test'
import { directoryId, notebookAppend } from '../../../e2e/v3'
import { button, canvas, createItem, createLibrary, login, openNotebook, unlock } from '../../../e2e/notebook'
import { startTestRelay } from '../../../e2e/test-relay'
import { installVisibleInkProbe } from './visible-ink'

const runs = Number(process.env.WEFT_BENCH_RUNS ?? 5)
if (!Number.isSafeInteger(runs) || runs < 1) throw Error('Choose at least one run')
const relay = await startTestRelay({ WEFT_PASSWORD: 'browser-fixture' }, {
    staticDir: process.env.WEFT_BENCH_BUILD_DIR ?? 'apps/web/build',
})
try {
    const browser = await chromium.launch({ channel: process.env.WEFT_BENCH_CHANNEL ?? 'chromium' })
    const newPage = () => browser.newPage({ baseURL: relay.origin })
    try {
        const seed = await newPage()
        const key = await createLibrary(seed)
        await createItem(seed, 'Sketch')
        await openNotebook(seed, 'Sketch')
        const { x, y, width } = (await canvas(seed).boundingBox())!
        await seed.keyboard.press('d')
        await seed.mouse.move(x + width / 2, y + 200)
        await seed.mouse.down()
        await seed.mouse.move(x + width / 2 + 150, y + 300, { steps: 48 })
        // A local save can appear in Library before a new profile can
        // download it. Wait for the ink, ignoring directory and cover writes.
        const directory = directoryId(seed)
        await Promise.all([
            seed.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok()),
            seed.mouse.up(),
        ])
        await button(seed, 'Close').click()
        await button(seed, 'Sketch').click({ trial: true })
        await seed.close()

        const samples = []
        for (let i = 0; i < runs; i++) {
            const page = await newPage()
            await page.addInitScript(installVisibleInkProbe)
            await login(page)
            const start = performance.now()
            await unlock(page, key)
            const unlocked = performance.now()
            await openNotebook(page, 'Sketch')
            await page.waitForFunction(() => window.benchHasVisibleInk())
            const end = performance.now()
            const transfer = await page.evaluate(() => performance.getEntriesByType('resource')
                .reduce((sum, e) => sum + (e as PerformanceResourceTiming).transferSize, 0))
            samples.push({ unlockMs: Math.round(unlocked - start), openMs: Math.round(end - unlocked), transfer })
            await page.close()
        }
        console.table(samples)
    } finally {
        await browser.close()
    }
} finally {
    await relay.stopAndWait()
}
