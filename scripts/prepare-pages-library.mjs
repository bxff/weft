import { readFile, rm, writeFile } from 'node:fs/promises'

const build = new URL('../apps/web/build/', import.meta.url)
const worker = new URL('_worker.js', build)
const routes = new URL('_routes.json', build)

if (process.env.PUBLIC_WEFT_READ_GATEWAY !== '1') {
    await Promise.all([rm(worker, { force: true }), rm(routes, { force: true })])
} else {
    const relay = new URL(process.env.PUBLIC_CLOUD_URL)
    if (relay.protocol !== 'https:' || relay.href !== relay.origin + '/') {
        throw new Error('PUBLIC_CLOUD_URL must be a bare HTTPS origin')
    }
    const source = await readFile(new URL('./pages-library-proxy.mjs', import.meta.url), 'utf8')
    await writeFile(worker, source + '\nexport default libraryProxy(' + JSON.stringify(relay.origin) + ', fetch, true)\n')
    await writeFile(routes, JSON.stringify({ version: 1, include: ['/api/documents', '/api/page-read/*'], exclude: [] }) + '\n')
}
