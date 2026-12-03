import { afterAll, beforeAll, expect, test } from 'bun:test'
import { startCloud, type CloudServer } from '../src/server'
import { RmDocument, createRootText, insertText, linearizeRootText, rootTextCharPositions } from '@weft/rm-format'
import { encodeSnapshot, HttpTransport, MemoryStorage, OfflineSession } from '@weft/sync-engine'

let server: CloudServer
let url: string
let headers: Record<string, string>
const session = { authorization: 'Bearer dev:script', 'content-type': 'application/json' }

beforeAll(async () => {
    process.env.CLOUD_DEV_USER = '1'
    server = startCloud({ port: 0 })
    url = `http://localhost:${server.port}`
    const r = await fetch(url + '/api/keys', { method: 'POST', headers: session, body: '{}' })
    headers = { 'x-api-key': (await r.json()).key, 'content-type': 'application/json' }
})
afterAll(() => server.stop())

async function notebook() {
    const id = crypto.randomUUID()
    const create = () => fetch(url + '/api/documents/new', { method: 'POST', headers,
        body: JSON.stringify({ id, name: 'Field notes' }) })
    const r = await create()
    expect(r.status).toBe(200)
    const { doc } = await r.json()
    expect(doc.id).toBe(id)
    expect((await create()).status).toBe(409)
    return url + '/api/documents/' + id + '/pages/' + doc.pages[0].id
}

interface TextState { revision: string; text: string }
const read = async (page: string): Promise<TextState> => {
    const r = await fetch(page + '/text', { headers })
    expect(r.status).toBe(200)
    return r.json()
}
const write = (page: string, base: TextState, text: string) =>
    fetch(page + '/text', { method: 'PUT', headers, body: JSON.stringify({ revision: base.revision, text }) })

test('two clients can edit the same revision and retry a lost acknowledgement', async () => {
    const page = await notebook()
    const blank = await read(page)
    expect(blank.text).toBe('')
    expect(await (await write(page, blank, '')).json()).toEqual(blank)
    expect(await read(page)).toEqual(blank)
    const first = await write(page, blank, 'Eggs\nTea 🍵')
    expect(first.status).toBe(200)
    const base = await first.json()
    const both = await Promise.all([write(page, base, 'Eggs\nGreen tea 🍵'), write(page, base, 'Eggs and toast\nTea 🍵')])
    expect(both.map(r => r.status)).toEqual([200, 200])
    const merged = await read(page)
    expect(merged.text).toBe('Eggs and toast\nGreen tea 🍵')
    expect(await (await write(page, base, 'Eggs\nGreen tea 🍵')).json()).toEqual(merged)
    const bytes = await (await fetch(page + '/rm', { headers })).arrayBuffer()
    const native = RmDocument.parse(bytes)
    expect(linearizeRootText(native.rootTextBlock!.text).map(p => p.spans.map(s => s.text).join('')).join('\n')).toBe(merged.text)
    const feed = await (await fetch(url + '/api/changes?since=0', { headers })).json()
    expect(feed.changes.filter((c: { originClientId: string }) => c.originClientId === 'api-text')).toHaveLength(3)
})

test('stale edits preserve a browser snapshot, overlay and concurrent text', async () => {
    const page = await notebook()
    const base = await read(page)
    const bytes = await (await fetch(page + '/rm', { headers })).arrayBuffer()
    const native = RmDocument.parse(bytes)
    createRootText(native)
    insertText(native, null, 'Tablet', { authorUuid: crypto.randomUUID() })
    const overlay = { shapes: [], tombstones: { removed: { actor: 'browser', ts: 8 } } }
    const saved = await fetch(page + '/snapshot', { method: 'PUT', headers,
        body: encodeSnapshot(native.serialize(), overlay) })
    expect(saved.status).toBe(200)
    const r = await write(page, base, 'Script')
    expect(r.status).toBe(200)
    const { text } = await r.json()
    expect(text).toContain('Tablet')
    expect(text).toContain('Script')
    expect(await (await fetch(page + '/overlay', { headers })).json()).toEqual(overlay)
})

test('refused writes leave the page alone; another account cannot read or edit it', async () => {
    const page = await notebook()
    const base = await read(page)
    const stale = { ...base, revision: base.revision.replace(/.{64}$/, '0'.repeat(64)) }
    expect((await write(page, stale, 'lost base')).status).toBe(409)
    expect((await write(page, base, 'a'.repeat(32769))).status).toBe(413)
    expect((await write(page, base, '\ud800')).status).toBe(400)
    expect((await fetch(page + '/text')).status).toBe(401)
    const other = { authorization: 'Bearer dev:other', 'content-type': 'application/json' }
    expect((await fetch(page + '/text', { headers: other })).status).toBe(404)
    expect((await fetch(page + '/text', { method: 'PUT', headers: other,
        body: JSON.stringify({ ...base, text: 'other' }) })).status).toBe(404)
    expect(await read(page)).toEqual(base)
})

test('an edit based on a page before a restore cannot undo the restore', async () => {
    const page = await notebook()
    const initial = await read(page)
    const r = await write(page, initial, 'Temporary')
    expect(r.status).toBe(200)
    const old = await r.json()
    const { points } = await (await fetch(page + '/history', { headers })).json()
    const first = points.find((p: { kind: string }) => p.kind === 'snapshot')
    expect((await fetch(page + '/revert', { method: 'POST', headers,
        body: JSON.stringify({ toSnapshot: first.snapSeq }) })).status).toBe(200)
    expect((await write(page, old, 'Overwrite restore')).status).toBe(409)
    expect((await read(page)).text).toBe('')
})

test('a large edit preserves the native identities of unchanged text', async () => {
    const page = await notebook()
    const base = await read(page)
    const state = await (await write(page, base, 'A'.repeat(17) + 'KEEP' + 'Z'.repeat(17))).json()
    const positions = async () => {
        const doc = RmDocument.parse(await (await fetch(page + '/rm', { headers })).arrayBuffer())
        return rootTextCharPositions(doc.rootTextBlock!.text).filter(c => !c.deleted).slice(17, 21).map(c => c.id)
    }
    const kept = await positions()
    const saved = await write(page, state, 'B'.repeat(17) + 'KEEP' + 'Y'.repeat(17))
    expect(saved.status).toBe(200)
    expect(await positions()).toEqual(kept)
})

test('echoes and retries work at quota while a rejected edit rolls back', async () => {
    const page = await notebook()
    const original = await read(page)
    const edit = await write(page, original, 'Accepted')
    expect(edit.status).toBe(200)
    const current = await edit.json()
    const usage = server.store.usageBytes('script', 'created')
    const seq = server.store.latestChangeSeq('script')
    server.store.setUserQuota('script', 'created', usage)
    try {
        expect(await (await write(page, current, current.text)).json()).toEqual(current)
        expect(await (await write(page, original, 'Accepted')).json()).toEqual(current)
        expect((await write(page, current, 'More text')).status).toBe(507)
        expect(await read(page)).toEqual(current)
        expect(server.store.latestChangeSeq('script')).toBe(seq)
        expect(server.store.usageBytes('script', 'created')).toBe(usage)
    } finally {
        server.store.setUserQuota('script', 'created', null)
    }
})

test('the editor adopts a script edit on an already open page', async () => {
    const page = await notebook()
    const [, , , doc, , id] = new URL(page).pathname.split('/')
    const transport = new HttpTransport({ baseUrl: url, getAuthToken: () => 'dev:script' })
    const editor = await OfflineSession.open(new MemoryStorage(), transport, doc!, id!, {
        authorUuid: crypto.randomUUID(), clientId: 'browser', onPatch() {},
    })
    try {
        const base = await read(page)
        expect((await write(page, base, 'From a script')).status).toBe(200)
        await editor.reconcile()
        expect(linearizeRootText(editor.document.rootTextBlock!.text)[0]!.spans[0]!.text).toBe('From a script')
    } finally {
        editor.dispose()
        transport.close()
    }
})
