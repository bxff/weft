import { expect, test } from 'bun:test'
import { HttpTransport } from '../src/http-transport'

const doc = 'doc'
const page = 'page'
const bytes = Uint8Array.of(1, 2, 3)

async function withReplies(
    method: string,
    resource: string,
    replies: Response[],
    exercise: (client: HttpTransport, requestHeaders: Headers[]) => Promise<void>,
): Promise<void> {
    const requestHeaders: Headers[] = []
    const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request) {
            const path = new URL(request.url).pathname
            if (request.method === method && path === `/api/documents/${doc}/pages/${page}/${resource}`) {
                requestHeaders.push(new Headers(request.headers))
                return replies[requestHeaders.length - 1] ?? new Response(null, { status: 500 })
            }
            return new Response(null, { status: 404 })
        },
    })
    const client = new HttpTransport({ baseUrl: server.url.origin })
    try {
        await exercise(client, requestHeaders)
        expect(requestHeaders).toHaveLength(replies.length)
    } finally {
        client.close()
        server.stop(true)
    }
}

const invalid = { error: { _tag: 'StoreCorrupt' } }
const unexpectedStatus = { error: { _tag: 'DeviceUnreachable' } }

test('page reads require a revision and distinguish a missing page from a failed read', async () => {
    await withReplies('GET', 'rm', [
        new Response(null, { status: 404 }),
        new Response(bytes, { headers: { 'x-rm-revision': 'ops:10+2' } }),
        new Response(bytes),
        new Response(bytes, { headers: { 'x-rm-revision': '   ' } }),
        new Response(bytes, { headers: { 'x-rm-revision': 'two revisions' } }),
        new Response(null, { status: 204, headers: { 'x-rm-revision': 'ops:10+2' } }),
        new Response(bytes, { status: 500 }),
    ], async (client) => {
        const read = () => client.getPage(doc, page)
        expect(await read()).toBeNull()
        expect(await read()).toEqual({ revision: 'ops:10+2', bytes })
        for (let i = 0; i < 3; i++) await expect(read()).rejects.toMatchObject(invalid)
        for (let i = 0; i < 2; i++) await expect(read()).rejects.toMatchObject(unexpectedStatus)
    })
})

test('page writes acknowledge only valid revisions and preserve legacy receipts', async () => {
    await withReplies('PUT', 'rm', [
        Response.json({ revision: 'legacy-sha' }),
        Response.json({ revision: 'ops:12+2', merged: true }),
        Response.json({ revision: 'ops:12+2', merged: null }),
        Response.json({ revision: ' spaced ' }),
        Response.json({ revision: 'rev\u0000id' }),
        Response.json({ revision: 'rev\u{1f680}' }),
        Response.json([]),
        new Response('{'),
        Response.json({ revision: 'ops:12+2' }, { status: 201 }),
    ], async (client) => {
        const write = () => client.putPage(doc, page, 'base', bytes, 'client')
        expect(await write()).toEqual({ revision: 'legacy-sha' })
        expect(await write()).toEqual({ revision: 'ops:12+2', merged: true })
        for (let i = 0; i < 6; i++) await expect(write()).rejects.toMatchObject(invalid)
        await expect(write()).rejects.toMatchObject(unexpectedStatus)
    })
})

test('a page conflict needs a valid current revision to trigger a rebase', async () => {
    await withReplies('PUT', 'rm', [
        Response.json({ currentRevision: '' }, { status: 409 }),
        Response.json({ currentRevision: 'new-rev' }, { status: 409 }),
        Response.json({ error: 'conflict-without-revision' }, { status: 409 }),
        Response.json({ currentRevision: 3 }, { status: 409 }),
        Response.json({ currentRevision: '  ' }, { status: 409 }),
        Response.json({ currentRevision: 'rev\u0000id' }, { status: 409 }),
        Response.json({ currentRevision: 'rev\u{1f680}' }, { status: 409 }),
    ], async (client) => {
        const write = () => client.putPage(doc, page, 'base', bytes, 'client')
        for (const currentRevision of ['', 'new-rev']) {
            await expect(write()).rejects.toMatchObject({ error: { _tag: 'StaleRevision', currentRevision } })
        }
        for (let i = 0; i < 5; i++) await expect(write()).rejects.toMatchObject(invalid)
    })
})

test('operation append range matches the batch or the head of an empty append', async () => {
    await withReplies('POST', 'ops', [
        Response.json({ firstSeq: 0, lastSeq: 0 }),
        Response.json({ firstSeq: 41, lastSeq: 41 }),
        Response.json({ firstSeq: 51, lastSeq: 52 }),
        Response.json({ firstSeq: 0, lastSeq: 1 }),
        Response.json({ firstSeq: 5, lastSeq: 5 }),
        Response.json({ firstSeq: 5, lastSeq: 9 }),
        Response.json({ firstSeq: 5, lastSeq: 4 }),
        Response.json({ firstSeq: 5.5, lastSeq: 6.5 }),
        Response.json({ firstSeq: Number.MAX_SAFE_INTEGER, lastSeq: Number.MAX_SAFE_INTEGER + 1 }),
        Response.json({ firstSeq: 5, lastSeq: 6 }, { status: 202 }),
    ], async (client) => {
        const append = (ops: Uint8Array[]) => client.appendOps(doc, page, ops, null)
        expect(await append([])).toEqual({ firstSeq: 0, lastSeq: 0 })
        expect(await append([])).toEqual({ firstSeq: 41, lastSeq: 41 })
        expect(await append([bytes, bytes])).toEqual({ firstSeq: 51, lastSeq: 52 })
        for (let i = 0; i < 6; i++) await expect(append([bytes, bytes])).rejects.toMatchObject(invalid)
        await expect(append([bytes, bytes])).rejects.toMatchObject(unexpectedStatus)
    })
})

test('snapshot writes acknowledge only a positive safe sequence and optional merge flag', async () => {
    await withReplies('PUT', 'snapshot', [
        Response.json({ seq: 1 }),
        Response.json({ seq: 2, merged: false }),
        Response.json({ seq: 3, merged: true }),
        Response.json({ seq: 0 }),
        Response.json({ seq: -4 }),
        Response.json({ seq: Number.MAX_SAFE_INTEGER + 1 }),
        Response.json({ seq: 4, merged: 'false' }),
        Response.json(null),
        new Response(null, { status: 204 }),
    ], async (client, requestHeaders) => {
        const write = () => client.putSnapshot(doc, page, bytes)
        expect(await client.putSnapshot(doc, page, bytes, 'ops:10+2')).toEqual({ seq: 1 })
        expect(requestHeaders[0]!.get('x-base-revision')).toBe('ops:10+2')
        expect(requestHeaders[0]!.get('x-weft-publication-id')).toBeNull()
        expect(await write()).toEqual({ seq: 2, merged: false })
        expect(await write()).toEqual({ seq: 3, merged: true })
        for (let i = 0; i < 5; i++) await expect(write()).rejects.toMatchObject(invalid)
        await expect(write()).rejects.toMatchObject(unexpectedStatus)
    })
})

test('image publications require a snapshot sequence and relay authority together', async () => {
    await withReplies('PUT', 'snapshot-once', [
        Response.json({ seq: 4 }),
        Response.json({ authority: 'relay' }),
        Response.json({ seq: 4, authority: 'relay' }),
    ], async (client, requestHeaders) => {
        const identity = { id: 'test', authority: 'relay', base: 3, assetHash: 'test', canSend: () => true }
        const write = () => client.putSnapshot(doc, page, bytes, identity)
        await expect(write()).rejects.toMatchObject(invalid)
        await expect(write()).rejects.toMatchObject(invalid)
        expect(await write()).toEqual({ seq: 4, authority: 'relay' })
        expect(requestHeaders[2]!.get('x-weft-publication-id')).toBe(identity.id)
        expect(requestHeaders[2]!.get('x-base-revision')).toBeNull()
    })
})
