import { expect, test } from 'bun:test'
import { startCloud } from '../../apps/cloud/src/server'
import { Action, Changes, MemoryStorage, Notebook, init, newNotebookKey } from './client'

const encode = (s: string) => new TextEncoder().encode(s)
const main = '01'.repeat(16), draft = '02'.repeat(16)
function edit(before: string, after: string) {
    const changes = new Changes()
    changes.put('page/text', before ? encode(before) : undefined, encode(after))
    return changes
}

test('two encrypted clients can retry, fork and read history offline', async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
    const relay = startCloud({ port: 0, db: ':memory:', encryptedSync: true })
    const endpoint = 'http://127.0.0.1:' + relay.port
    const credential = newNotebookKey(endpoint)
    const { key } = relay.store.mintApiKey('user', 'script')
    const token = async () => key
    const disk = new MemoryStorage()
    const open = () => Notebook.open(credential, token, disk)
    let drop = true
    const proxy = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
        const url = new URL(request.url)
        const response = await fetch(endpoint + url.pathname + url.search, request)
        if (request.method === 'PUT' && response.ok && drop) {
            drop = false
            return new Response(null, { status: 502 })
        }
        return response
    } })
    credential.relay = 'http://127.0.0.1:' + proxy.port
    const a = await open()
    const b = await Notebook.open(credential, token, new MemoryStorage())
    try {
        const root = await a.stage(main, 'new', edit('', 'private notes'))
        await expect(a.publish(root)).rejects.toMatchObject({ status: 502 })
        expect(a.head(main)).toBeUndefined()
        await b.pull()
        expect(b.head(main)).toBe(root)
        a.close()
        const reloaded = await open()
        expect(await reloaded.pending()).toEqual([root])
        await reloaded.publish(root)
        expect(await reloaded.pending()).toEqual([])
        await b.pull()
        expect(await b.read(root, 'page/text')).toEqual(encode('private notes'))
        const stale = await b.stage(main, root, edit('private notes', 'other edit'))
        const fork = await b.stage(draft, root, edit('private notes', 'draft'), Action.Fork)
        const current = await reloaded.stage(main, root, edit('private notes', 'current'))
        await reloaded.publish(current)
        await expect(b.publish(stale)).rejects.toMatchObject({ status: 409 })
        await b.publish(fork)
        expect(await b.pending()).toEqual([stale])
        expect(b.mergeBase(fork)).toBe(root)
        await expect(b.stageMerge(main, current, fork)).rejects.toBe('Overlapping edits')
        expect(b.head(main)).toBe(current)
        expect(await b.read(current, 'page/text')).toEqual(encode('current'))
        const secondTab = await open()
        await Promise.all([reloaded.pull(), secondTab.pull(), reloaded.pull()])
        expect(await secondTab.read(fork, 'page/text')).toEqual(encode('draft'))
        secondTab.close()
        expect(await reloaded.read(fork, 'page/text')).toEqual(encode('draft'))
        let tip = current, text = 'current'
        for (let i = 2; i < 16; i++) {
            tip = await reloaded.stage(main, tip, edit(text, String(i)))
            await reloaded.publish(tip)
            text = String(i)
        }
        const images = new Changes()
        images.put('second/photo', undefined, new Uint8Array(8192).fill(7))
        const photo = await reloaded.stage('03'.repeat(16), tip, images, Action.Fork)
        await reloaded.publish(photo)
        const ink = await reloaded.stage(main, tip, edit(text, 'peer'))
        await reloaded.publish(ink)
        const combined = (await reloaded.stageMerge(main, ink, photo))!
        await reloaded.publish(combined)
        expect(await reloaded.stageMerge(main, combined, photo)).toBeUndefined()
        await b.pull()
        expect(await b.read(combined, 'second/photo')).toEqual(new Uint8Array(8192).fill(7))
        expect(await b.read(combined, 'page/text')).toEqual(encode('peer'))
        const undo = new Changes()
        undo.put('second/photo', new Uint8Array(8192).fill(7), undefined)
        const deletion = await b.stage('03'.repeat(16), photo, undo)
        await b.publish(deletion)
        const removed = (await b.stageMerge(main, combined, deletion))!
        await b.publish(removed)
        await reloaded.pull()
        expect(await reloaded.read(removed, 'second/photo')).toBeUndefined()
        expect(await reloaded.read(removed, 'page/text')).toEqual(encode('peer'))
        expect(await reloaded.read(tip, 'page/text')).toEqual(encode(text))
        const caches = (await disk.keys('')).filter(name => name.includes('/cache/'))
        expect(caches).toHaveLength(1)
        await disk.set(caches[0]!, encode('broken'))
        reloaded.close()
        const offline = await Notebook.open(credential, async () => { throw Error('offline') }, disk)
        expect(offline.head(main)).toBe(removed)
        expect(await offline.read(combined, 'second/photo')).toEqual(new Uint8Array(8192).fill(7))
        expect(await offline.read(tip, 'page/text')).toEqual(encode(text))
        expect(await offline.read(root, 'page/text')).toEqual(encode('private notes'))
        offline.close()
        for (const key of await disk.keys('')) {
            expect(Buffer.from((await disk.get(key))!).includes('private notes')).toBe(false)
            expect(key).not.toContain(credential.key)
        }
        await expect(Notebook.open({ ...credential, key: newNotebookKey(endpoint).key }, token, disk)).rejects.toBeTruthy()
    } finally {
        a.close()
        b.close()
        proxy.stop(true)
        relay.stop()
    }
})
