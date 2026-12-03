import { expect, test } from '@playwright/test'
import type { Editor } from 'tldraw'
import { useCloudMode } from './cloud-mode'
import { inkRm } from './device-blob'

useCloudMode()

const PAGE = '/app/22222222-2222-4222-a222-222222222222/bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'

test('an ink-only notebook loads editor fonts only when the text uses them', async ({ page }) => {
    const doc = crypto.randomUUID()
    const sheet = crypto.randomUUID()
    const { encodeSnapshot } = await import('../packages/sync-engine/src/snapshot')
    const seed = await page.request.put(`/api/documents/${doc}/pages/${sheet}/snapshot`, {
        headers: { 'content-type': 'application/octet-stream' },
        data: Buffer.from(encodeSnapshot(await inkRm(1), { shapes: [] })),
    })
    expect(seed.ok()).toBe(true)

    const defaultFonts: string[] = []
    page.on('request', request => {
        const path = new URL(request.url()).pathname
        if (/\/(?:IBMPlex|Shantell_Sans-Informal)[^/]*\.woff2$/.test(path)) defaultFonts.push(path)
    })
    await page.goto(`/app/${doc}/${sheet}`)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    await expect(page.locator('.tl-shape[data-shape-type="draw"]')).toHaveCount(1)
    await page.evaluate(async () => {
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        await document.fonts.ready
    })
    expect(defaultFonts).toEqual([])

    const canvas = (await page.locator('.tl-canvas').boundingBox())!
    await page.keyboard.press('t')
    await page.mouse.click(canvas.x + canvas.width / 2 - 50, canvas.y + 260)
    await page.keyboard.type('Load this face')
    await page.keyboard.press('Escape')
    const label = page.getByTestId('canvas').getByText('Load this face', { exact: true })
    await expect(label).toBeVisible()
    const serif = page.waitForResponse(response => response.ok() &&
        /\/(?:IBMPlexSerif-Medium[^/]*\.woff2|WeftOverlaySerif\.woff)$/.test(new URL(response.url()).pathname),
    )
    await page.getByTestId('mobile-styles.button').click()
    await page.getByTestId('style.font.serif').click()
    await serif
    await expect(label).toHaveCSS('font-family', /tldraw_serif/)
    await expect.poll(() => page.evaluate(() => [...document.fonts].some(face =>
        face.family === 'tldraw_serif' && face.style === 'normal' && face.weight === 'normal' && face.status === 'loaded',
    ))).toBe(true)
})

test('the editor loads its icon sprite and exports all native text faces from the app', async ({ page, baseURL }) => {
    const origin = new URL(baseURL!).origin
    const sdkAsset = /\/(?:IBMPlex|Shantell_Sans-Informal).*\.woff2$|\/0_merged(?:\.[\w-]+)?\.svg$/
    const externalAssets: string[] = []
    const localAssets = new Set<string>()
    await page.route('**/*', (route) => {
        const url = new URL(route.request().url())
        if (url.origin === origin) return route.continue()
        if (sdkAsset.test(url.pathname)) externalAssets.push(url.href)
        return route.abort()
    })
    page.on('response', (response) => {
        const url = new URL(response.url())
        if (response.ok() && url.origin === origin && sdkAsset.test(url.pathname)) {
            localAssets.add(url.pathname)
        }
    })

    await page.goto(PAGE)
    await expect(page.getByTestId('sync-status')).toHaveText('synced')
    const svg = await page.evaluate(async () => {
        const { __weftEditor: editor } = window as unknown as { __weftEditor: Editor }
        editor.store.mergeRemoteChanges(() => {
            for (const font of ['mono', 'sans', 'serif', 'draw'] as const) {
                editor.createShape({
                    type: 'text',
                    props: {
                        font,
                        richText: {
                            type: 'doc',
                            content: [{
                                type: 'paragraph',
                                content: [
                                    { type: 'text', text: 'regular ' },
                                    { type: 'text', text: 'bold ', marks: [{ type: 'bold' }] },
                                    { type: 'text', text: 'italic ', marks: [{ type: 'italic' }] },
                                    { type: 'text', text: 'bold italic', marks: [{ type: 'bold' }, { type: 'italic' }] },
                                ],
                            }],
                        },
                    },
                })
            }
        })
        await editor.fonts.loadRequiredFontsForCurrentPage()
        return (await editor.getSvgString(editor.getCurrentPageShapes().filter(shape => shape.type === 'text')))?.svg
    })

    expect(externalAssets).toEqual([])
    await expect.poll(() => [...localAssets].filter((path) => path.endsWith('.woff2'))).toHaveLength(16)
    await expect.poll(() => [...localAssets].filter((path) => path.endsWith('.svg'))).toHaveLength(1)
    const loaded = await page.evaluate(() => [...document.fonts]
        .filter((face) => face.family.startsWith('tldraw_') && face.status === 'loaded')
        .map((face) => `${face.family}:${face.style}:${face.weight}`))
    for (const family of ['mono', 'sans', 'serif', 'draw']) {
        expect(svg).toContain(`font-family: "tldraw_${family}"`)
        for (const style of ['normal', 'italic']) {
            for (const weight of ['normal', 'bold']) {
                expect(loaded).toContain(`tldraw_${family}:${style}:${weight}`)
            }
        }
    }
})
