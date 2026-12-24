import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { StockFixture } from './notebook-stock'

const prefix = '/__weft_stock/'

export async function buildStockNotebookControl() {
    const build = await Bun.build({
        entrypoints: ['apps/web/bench/notebook-stock.tsx'],
        target: 'browser',
        minify: true,
        define: { 'process.env.NODE_ENV': '"production"' },
    })
    if (!build.success) throw Error(build.logs.join('\n'))
    const files = new Map(await Promise.all(build.outputs.map(async file => [
        prefix + file.path.split('/').at(-1), { body: Buffer.from(await file.arrayBuffer()), contentType: file.type },
    ] as const)))
    if (!files.has(prefix + 'notebook-stock.js') || !files.has(prefix + 'notebook-stock.css')) {
        throw Error('Missing stock bundle output')
    }
    const sdk = await Bun.file('apps/web/node_modules/tldraw/package.json').json() as { version: string }
    const bundle = files.get(prefix + 'notebook-stock.js')!.body
    const bundleSha256 = new Bun.CryptoHasher('sha256').update(bundle).digest('hex')
    const HTML = '<meta charset="utf-8"><link rel="stylesheet" href="' + prefix + 'notebook-stock.css">' +
        '<style>html,body,#app{margin:0;position:fixed;inset:0}</style><div id="app"></div>' +
        '<script type="module" src="' + prefix + 'notebook-stock.js"></script>'

    return {
        sdkVersion: sdk.version, bundleSha256,
        async open(page: Page, origin: string, fixture: StockFixture) {
            // Same isolated relay origin, but no encrypted data from the app is exposed to stock.
            await page.route(url => url.origin === origin && url.pathname.startsWith(prefix), async route => {
                const pathname = new URL(route.request().url()).pathname
                if (pathname === prefix) return route.fulfill({ status: 200, contentType: 'text/html', body: HTML })
                const file = files.get(pathname)
                if (file) return route.fulfill({ status: 200, ...file })
                const asset = pathname.match(/^\/__weft_stock\/sdk\/((?:fonts|translations|embed-icons)\/[a-zA-Z0-9_.-]+\.(?:woff2|json|png|svg)|icons\/icon\/0_merged\.svg)$/)?.[1]
                if (asset) return route.fulfill({ status: 200, path: join('apps/web/node_modules/@tldraw/assets', asset) })
                return route.fulfill({ status: 404 })
            })
            await page.goto(origin + prefix)
            await page.waitForFunction(() => typeof window.__openStockNotebook === 'function')
            return page.evaluate(fixture => window.__openStockNotebook(fixture), fixture)
        },
    }
}
