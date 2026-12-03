import { readFile, writeFile } from 'node:fs/promises'
const relay = new URL(process.env.PUBLIC_CLOUD_URL ?? '')
if (relay.protocol !== 'https:' || relay.href !== relay.origin + '/') {
    throw new Error('PUBLIC_CLOUD_URL must be an HTTPS origin for Pages')
}
const source = await readFile(new URL('./pages-library-proxy.mjs', import.meta.url), 'utf8')
const build = new URL('../apps/web/build/', import.meta.url)
const pageReads = process.env.PUBLIC_WEFT_PAGE_READ_GATEWAY === '1'
await writeFile(new URL('_worker.js', build), source + '\nexport default libraryProxy(' + JSON.stringify(relay.origin) + ', fetch, ' + pageReads + ')\n')
const include = ['/api/documents']
if (pageReads) include.push('/api/page-read/*')
await writeFile(new URL('_routes.json', build), JSON.stringify({ version: 1, include, exclude: [] }) + '\n')
