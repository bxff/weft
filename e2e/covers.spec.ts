import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { expect } from '@playwright/test'
import { button, createLibrary, test } from './notebook'

test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' })

test('cached tablet covers render together even while all three relay reads are stalled', async ({ page, baseURL }) => {
    await createLibrary(page)
    await page.getByRole('link', { name: 'Settings' }).click()
    await button(page, 'Add tablet').click()
    const save = page.waitForEvent('download')
    await button(page, 'Save tablet profile').click()
    const profile = await (await save).path()

    // The tablet supplies the original PNG. Publish four real encrypted covers
    // so the last visible card cannot rely on a free network slot after reload.
    await promisify(execFile)(homedir() + '/.bun/bin/bun', ['--no-env-file', '-e', `
        import { init, Library, MemoryStorage } from './device/revisions/client'
        import { Vault, Kind } from './device/target/revisions/weft_revisions.js'
        await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
        const [origin, file] = process.argv.slice(-2)
        const { sync, directory } = await Bun.file(file).json()
        const { token } = await (await fetch(origin + '/api/login', { method: 'POST',
            body: JSON.stringify({ password: 'browser-fixture' }) })).json()
        const key = JSON.stringify({ version: 2, relay: origin, library: directory.library,
            key: directory.key, revision: directory.from })
        const owner = await Library.recover(key, origin, async () => token, new MemoryStorage())
        const image = await Bun.file('fixtures/test-photo.png').bytes()
        for (const name of ['A', 'B', 'C', 'D']) {
            const { library, book, keyFile, tip } = await owner.open(await owner.createItem('notebook', name))
            book.close()
            const vault = Vault.from_hex(library, JSON.parse(keyFile).key)
            const body = vault.seal(Kind.Cover, image)
            vault.free()
            const result = await fetch(origin + '/api/encrypted/' + library + '/cover', { method: 'PUT', body,
                headers: { 'x-device-token': sync.token, 'x-base-revision': tip,
                    'x-weft-directory': directory.library + '/' + JSON.parse(owner.keyFile).revision } })
            if (result.status !== 204) throw Error('Cover upload failed ' + result.status)
        }
        owner.close()
    `, baseURL!, profile])

    const images = page.locator('.wf-library-cover img')
    const ready = () => images.evaluateAll(nodes => nodes.filter(n => (n as HTMLImageElement).naturalWidth > 0).length)
    // Start with the last card several screens away. No scroll should
    // be necessary to warm the browser cache, even beyond the lookahead.
    await page.setViewportSize({ width: 360, height: 520 })
    await page.addInitScript(() => {
        window.addEventListener('DOMContentLoaded', () => {
            const style = document.createElement('style')
            style.textContent = '@media (max-width: 360px) { .wf-library-grid { grid-template-columns: 1fr; row-gap: 500px } }'
            document.head.append(style)
        })
    })
    await page.goto('/library')
    await expect(images).toHaveCount(4)
    expect((await images.last().locator('..').boundingBox())!.y).toBeGreaterThan(1600)
    await expect.poll(ready).toBe(4)
    // Returning to recently visible cards reuses their decoded images.
    const sources = () => images.evaluateAll(nodes => nodes.map(n => n.getAttribute('src')))
    const first = await sources()
    await expect(images.last()).not.toBeInViewport()
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
    await expect(images.first()).not.toBeInViewport()
    await expect(images.last()).toBeInViewport()
    expect(await sources()).toEqual(first)
    await page.evaluate(() => window.scrollTo(0, 0))
    await expect(images.first()).toBeInViewport()
    expect(await sources()).toEqual(first)

    await page.getByRole('link', { name: 'Settings' }).click()
    await expect(images).toHaveCount(0)
    expect(await page.evaluate(url => fetch(url).then(() => true, () => false), first[0]!)).toBe(false)

    await page.setViewportSize({ width: 1280, height: 720 })
    let running = 0
    let release!: () => void
    const resume = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/encrypted/*/cover', async route => {
        running++
        await resume
        await route.continue()
    })
    try {
        await page.goto('/library')
        await expect.poll(() => running).toBe(3)
        await expect.poll(ready).toBe(4)
    } finally { release() }
})
