import { expect, test } from '@playwright/test'
import { readFile, readdir, stat } from 'node:fs/promises'
import standalone from '../packages/rm-format/src/wasm.generated'

test('the offline editor carries one page codec in revisions', async () => {
    const root = 'apps/web/build'
    const manifest = JSON.parse(await readFile(root + '/_app/offline-notebook.json', 'utf8'))
    const offline = new Set<string>(manifest.assets)
    const files = (await readdir(root + '/_app/immutable', { recursive: true }))
        .filter(name => /\.(js|wasm)$/.test(name)).map(name => '/_app/immutable/' + name)
    const all = { raw: 0, gzip: 0, brotli: 0 }, shell = { ...all }
    const embedded: string[] = []
    for (const file of files) {
        const path = root + file
        const data = await readFile(path)
        if (file.endsWith('.js') && data.includes(standalone.slice(0, 128))) embedded.push(file)
        const gzip = (await stat(path + '.gz')).size, brotli = (await stat(path + '.br')).size
        for (const total of offline.has(file) ? [all, shell] : [all]) {
            total.raw += data.length
            total.gzip += gzip
            total.brotli += brotli
        }
    }
    console.log('Immutable JavaScript and WASM bytes', { all, shell, embedded })
    const revisions = files.filter(file => /\/weft_revisions_bg\.[^.]+\.wasm$/.test(file))
    expect(revisions).toHaveLength(1)
    expect(offline.has(revisions[0]!)).toBe(true)
    expect(embedded).toEqual([])
})
