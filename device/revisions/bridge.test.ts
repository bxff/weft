import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { streamNotebookExport } from '../../apps/cloud/src/account-export'
import { startCloud } from '../../apps/cloud/src/server'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { onePagePdf } from '../../e2e/pdf-fixture'
import { RmDocument } from '../../packages/rm-format/src/index'
import { Changes, init, Library, MemoryStorage } from './client'

const bridge = join(import.meta.dir, '../target/debug/examples/bridge')

test('the bridge rejects unknown modes in every argument position before reading a key', () => {
    for (const args of [['--prepare-library'], ['--library', '--publish-initial'], ['document', '--prepare-initial']]) {
        const result = Bun.spawnSync([bridge, ...args], {
            env: { WEFT_RELAY: 'http://127.0.0.1:1', WEFT_KEY_FILE: '/unused' },
        })
        expect(result.exitCode).not.toBe(0)
        expect(result.stderr.toString()).toContain('Unexpected option')
    }
})

test('the bridge verifies a signed PDF export and rejects missing or damaged resources', async () => {
    await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
    await using db = await testDatabase()
    const cloud = await startCloud({ db: db.url, port: 0, testLocal: true })
    const relay = 'http://127.0.0.1:' + cloud.port
    const dir = mkdtempSync(join(tmpdir(), 'weft-bridge-'))
    const key = join(dir, 'key'), cache = join(dir, 'cache'), tar = join(dir, 'export.tar')
    try {
        mkdirSync(cache, { mode: 0o700 })
        const api = (await cloud.store.mintApiKey('owner', 'bridge')).key
        const library = await Library.create(relay, async () => api, new MemoryStorage())
        const data = onePagePdf(120, 120, 128 << 10)
        const document = crypto.randomUUID()
        const ink = RmDocument.empty(crypto.randomUUID()).serialize()
        let folder: string, page: string
        try {
            folder = await library.createItem('folder', 'Notes')
            await library.importPdf('Private', folder, document, new Blob([Uint8Array.from(data)]), 1)
            const opened = await library.open(document)
            try {
                page = (await opened.book.pages(opened.tip))[0]!
                const changes = new Changes()
                changes.put(page + '/ink', await opened.book.read(opened.tip, page + '/ink'), ink)
                const edit = await opened.book.stage(opened.library, opened.tip, changes)
                await opened.book.publish(edit)
            } finally { opened.book.close() }
            writeFileSync(key, await library.verifiedKeyFile(), { mode: 0o600 })
        } finally { library.close() }
        const run = async (...args: string[]) => {
            const proc = Bun.spawn([bridge, ...args], {
                env: { WEFT_RELAY: relay, WEFT_KEY_FILE: key, WEFT_CACHE: cache,
                    ...(!args[0]?.startsWith('--recover') && { WEFT_API_KEY: api }) },
                stdout: 'pipe', stderr: 'pipe',
            })
            const output = await new Response(proc.stdout).text()
            if (await proc.exited) throw Error(await new Response(proc.stderr).text())
            return output.trim()
        }
        expect((await run('--library')).split('\n').map(row => JSON.parse(row).name).sort()).toEqual(['Notes', 'Private'])
        const trace = (await run('--library', document, '--trace')).split('\n').map(row => JSON.parse(row))
        expect(trace).toHaveLength(2)
        expect(trace[0].files).toBeUndefined()
        const edit = JSON.parse(await run('--library', document, trace[0].revision))
        expect(edit.revision).toBe(trace[1].revision)
        expect(edit.files).toContain(page + '/ink')
        const stream = await streamNotebookExport(cloud.store, 'owner', () => {})
        const bytes = Buffer.from(await new Response(stream).arrayBuffer())
        writeFileSync(tar, bytes)
        await cloud.stop()
        const restored = await run('--recover-export', tar)
        expect(readFileSync(join(restored, 'files', document + '.pdf'))).toEqual(Buffer.from(data))
        expect(readFileSync(join(restored, 'files', document, page + '.rm'))).toEqual(Buffer.from(ink))
        expect((await Bun.file(join(restored, 'files', document + '.metadata')).json()).parent).toBe(folder)
        const hosted = await run('--recover-hosted-export', tar)
        expect(readFileSync(join(hosted, 'files', document + '.pdf'))).toEqual(Buffer.from(data))
        writeFileSync(tar, bytes.subarray(0, bytes.length - 512))
        await expect(run('--recover-export', tar)).rejects.toThrow()
        const resource = bytes.indexOf('/objects/')
        expect(resource).toBeGreaterThan(0)
        const offset = resource - resource % 512 + 512
        bytes[offset] = bytes[offset]! ^ 1
        writeFileSync(tar, bytes)
        await expect(run('--recover-export', tar)).rejects.toThrow()
    } finally { await cloud.stop(); rmSync(dir, { recursive: true, force: true }) }
}, 20_000)
