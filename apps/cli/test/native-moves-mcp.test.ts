import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { startCloud } from '../../cloud/src/server'
import { testDatabase } from '../../cloud/test/postgres'
import { init, Library, MemoryStorage } from '../../../device/revisions/client'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'
import { edits } from '../src/ink'
import { scene } from '../src/scene'

test('private native moves respect preview approval and replay as one conditional edit', async () => {
    await init({ module_or_path: await Bun.file(new URL('../../../device/target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const account = await relay.store.mintApiKey('u', 'moves')
    const owner = await Library.create(url, async () => account.key, new MemoryStorage())
    const root = mkdtempSync(join(tmpdir(), 'weft-native-moves-'))
    const client = new Client({ name: 'move-test', version: '1' })
    async function call(name: string, args: Record<string, unknown>, error = false) {
        const result = await client.callTool({ name, arguments: args })
        const [text, image] = result.content
        if (text?.type !== 'text') throw Error('Expected tool metadata')
        if (error) {
            expect(result.isError).toBe(true)
            return
        }
        if (result.isError) throw Error(text.text)
        return { ...JSON.parse(text.text), png: image?.type === 'image' ? image.data : undefined }
    }
    try {
        const document = await owner.createItem('notebook', 'Moves')
        const key = owner.apiKey(account.key)
        const file = join(root, 'key')
        writeFileSync(file, key + '\n', { mode: 0o600 })
        await client.connect(new StdioClientTransport({
            command: process.env.WEFT_TEST_CLI ? 'node' : process.execPath,
            args: [process.env.WEFT_TEST_CLI ?? join(import.meta.dir, '../src/cli.ts'), 'mcp', '--write'],
            env: { PATH: process.env.PATH!, WEFT_RELAY: url, WEFT_API_KEY_FILE: file, WEFT_DOCUMENT_ID: document },
        }))
        const { items } = await call('list_pages', { document })
        const target = { document, page: items[0].page }
        const empty = await call('read_page', target)
        const sample = { x: 20, y: 20, width: 16, pressure: 100, speed: 5, direction: 0 }
        const stroke = { brush: 'fineliner', color: 'blue', thicknessScale: 2, startingLength: 0.5,
            points: [sample, { ...sample, x: 80, y: 80 }] }
        const raw = { type: 'raw', layer: empty.layers[0].id, strokes: [stroke, stroke, stroke] }
        const seeded = await call('apply_ops', { ...target, revision: empty.revision, ops: [raw] })
        const [a, b, c] = seeded.created
        const move = (id: string, dx: number) => ({ type: 'move' as const, ids: [id], dx, dy: 0 })
        const remove = { type: 'erase' as const, ids: [b] }
        const viewport = { x: 0, y: 0, width: 120, height: 120, scale: 1 }
        const original = { ...target, revision: seeded.revision }
        const steps = [move(a, 1), move(a, 2)]
        const stale = await call('preview_ops', { ...original, viewport, ops: steps })
        const shifted = await call('apply_ops', { ...original, ops: [move(c, -3), move(c, -5)] })
        await call('apply_preview', { ...original, previewId: stale.previewId }, true)
        await call('apply_ops', { ...original, ops: steps }, true)
        const parent = { ...target, revision: shifted.revision }
        const cancel = await call('preview_ops', { ...parent, viewport, ops: [move(a, 1), move(a, -1)] })
        const unchanged = { ...parent, previewId: cancel.previewId }
        expect(await call('apply_preview', unchanged)).toMatchObject({ revision: parent.revision, moved: {} })
        await call('apply_preview', unchanged, true)
        const reviewed = await call('preview_ops', { ...parent, viewport, ops: steps })
        expect(reviewed.moved).toBe(1)
        await call('apply_ops', { ...parent, ops: [...steps, { ...raw, layer: 'missing' }] }, true)
        await call('apply_ops', { ...parent, ops: [...steps, move(b, 3), remove] }, true)
        await call('apply_ops', { ...parent, ops: [move(a, 99920), move(a, 1)] }, true)
        await call('apply_ops', { ...parent, ops: [move(a, 1), move(a, 2 ** -55), move(a, -1)] }, true)
        expect((await call('read_page', target)).revision).toBe(parent.revision)
        const initial = await owner.open(document)
        let receipt: Awaited<ReturnType<typeof call>>, before
        try {
            expect(initial.tip).toBe(parent.revision)
            before = await initial.book.page(initial.tip, target.page, true)
            const competing = edits(scene(before), steps)
            // Let the approved preview win *after* the other writer has
            // prepared its proposal. The relay must reject the losing append.
            const send = fetch
            const attempts: number[] = []
            const race = async (input: RequestInfo | URL, init?: RequestInit) => {
                if (!String(input).startsWith(url + '/') || !String(input).endsWith('/append')) return send(input, init)
                const headers = new Headers(init?.headers)
                expect(headers.get('if-match')).toBe(parent.revision)
                expect(headers.has('x-weft-directory')).toBe(true)
                receipt = await call('apply_preview', { ...parent, previewId: reviewed.previewId })
                const lost = await send(input, init)
                attempts.push(lost.status)
                return lost
            }
            const hook = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(race, { preconnect: send.preconnect }))
            try {
                await expect(initial.book.updateInk(initial.tip, target.page, competing)).rejects.toMatchObject({ status: 409 })
                expect(attempts).toEqual([412])
            } finally { hook.mockRestore() }
            await initial.book.pull()
            expect(await initial.book.pending()).toEqual([])
        } finally { initial.book.close() }
        await call('apply_preview', { ...parent, previewId: reviewed.previewId }, true)
        await call('apply_ops', { ...parent, ops: steps }, true)
        expect(reviewed.png).toBeDefined()
        expect((await call('render_ink', { ...target, viewport })).png).toBe(reviewed.png)

        const peer = await Library.fromApiKey(key, url, new MemoryStorage())
        const { book, tip } = await peer.open(document)
        try {
            expect(tip).toBe(receipt.revision)
            const actual = await book.page(tip, target.page, true)
            expect(scene(actual).strokes.map(s => s.id)).toEqual([receipt.moved[a], b, shifted.moved[c]])
            expect(Object.keys(receipt.moved)).toEqual([a])
            const direct = edits(scene(before), [move(a, 3)])
            applyOps(before.doc, before.overlay, direct, { authorUuid: scene(actual).strokes[0]!.ref!.authorUuid })
            expect(actual.doc.serialize()).toEqual(before.doc.serialize())
            // Even a cancellation must reach the SDK's exact-parent check.
            await expect(book.updateInk(parent.revision, target.page, [])).rejects.toMatchObject({ status: 409 })
            expect(await book.pending()).toEqual([])
        } finally { book.close(); peer.close() }

        const history = await call('page_history', target)
        expect(history.items.slice(0, 2)).toEqual([{ id: receipt.revision }, { id: parent.revision }])
        const live = { ...target, revision: receipt.revision }
        await call('apply_ops', { ...live, ops: [move(a, 1)] }, true)
        const savedId = receipt.moved[a]
        const saved = await call('read_page', { ...live, strokeId: savedId })
        expect(saved.stroke.editable).toBe(true)
        expect(saved.items[0]).toEqual({ ...sample, x: 23 })
        const next = await call('apply_ops', { ...live, ops: [move(savedId, 1)] })
        expect(next.moved[savedId]).toBeDefined()
        const erased = await call('apply_ops', { ...target, revision: next.revision, ops: [move(b, 3), remove] })
        expect(erased.moved).toEqual({})
        const afterErase = await call('read_page', { ...target, revision: erased.revision })
        expect(afterErase.strokes.items.map((s: { bounds: { left: number } }) => s.bounds.left)).toEqual([24, 12])
        const restored = await call('restore_page', { ...target, revision: erased.revision, source: parent.revision })
        const undone = await call('read_page', { ...target, revision: restored.revision })
        expect(undone.strokes.items.map((s: { bounds: { left: number } }) => s.bounds.left)).toEqual([20, 20, 12])
        expect((await call('render_ink', { ...target, viewport })).png).toBe(cancel.png)
    } finally {
        await client.close()
        owner.close()
        await relay.stop()
        rmSync(root, { recursive: true, force: true })
    }
}, 180000)
