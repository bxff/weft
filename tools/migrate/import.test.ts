import { expect, test } from 'bun:test'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, truncateSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RmDocument } from '../../packages/rm-format/src/index'
import { encodeSnapshot } from '../../packages/sync-engine/src/snapshot'

test('the offline copy includes retired pages from just one owner', async () => {
    const root = resolve(process.env.WEFT_LEGACY_ROOT ?? '.')
    const { CloudStore } = await import(join(root, 'apps/cloud/src/store.ts'))
    const dir = mkdtempSync(join(tmpdir(), 'weft-import-'))
    const live = join(dir, 'source'), snapshot = join(dir, 'frozen')
    const cache = join(dir, 'sealed'), key = join(dir, 'key'), output = join(dir, 'originals')
    const doc = crypto.randomUUID(), page = crypto.randomUUID(), retired = crypto.randomUUID()
    const run = (mode: string, input = snapshot) => Bun.spawn([process.execPath, '--no-env-file', '--no-install',
        'tools/migrate/index.ts', mode], { env: {
        WEFT_LEGACY_ROOT: root, WEFT_SNAPSHOT: input, WEFT_ACCOUNT: 'owner', WEFT_OUTPUT: output,
        WEFT_RELAY: 'https://relay.invalid', WEFT_CACHE: cache, WEFT_KEY_FILE: key,
    }, stdout: 'ignore', stderr: 'pipe' }).exited
    try {
        const source = new CloudStore(live)
        const ink = await Bun.file('fixtures/ferrari-bridge-real-page.rm').bytes()
        const checkpoint = encodeSnapshot(ink, { shapes: [] })
        try {
            source.putDocuments('owner', JSON.stringify({ documents: [
                { id: doc, name: 'V1', type: 'notebook', pages: [{ id: page }] },
            ] }))
            source.putPage('owner', doc, page, '', ink, 'tablet')
            source.putSnapshot('owner', doc, retired, checkpoint)
            source.putSnapshot('other', doc, retired, checkpoint)
            source.db.run('VACUUM INTO ?', [snapshot])
            source.db.run('UPDATE pages SET bytes = ?', [RmDocument.empty(crypto.randomUUID()).serialize()])
            source.db.run('VACUUM INTO ?', [snapshot + '.bad'])
        } finally { source.close() }
        cpSync(live + '-files', snapshot + '-files', { recursive: true })
        cpSync(live + '-files', snapshot + '.bad-files', { recursive: true })
        expect(await run('--prepare', snapshot + '.bad')).toBe(1)
        expect(existsSync(key)).toBe(false)
        rmSync(cache, { recursive: true })
        expect(await run('--prepare')).toBe(0)
        expect((await Bun.file(key).json()).revision).toMatch(/^[a-f0-9]{64}$/)
        expect(await run('--extract-originals')).toBe(0)
        const rows = readFileSync(output, 'utf8').trim().split('\n').map(line => JSON.parse(line).row)
        expect(rows.filter(r => r.page === retired).map(r => r.bytes.base64))
            .toEqual([Buffer.from(checkpoint).toString('base64')])
        rmSync(output)
        truncateSync(join(cache, (await Bun.file(key + '.originals').json()).id), 30)
        expect(await run('--extract-originals')).toBe(1)
        expect(existsSync(output)).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
})
