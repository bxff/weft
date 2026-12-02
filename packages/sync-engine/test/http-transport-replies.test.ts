import { expect, test } from 'bun:test'
import { HttpTransport } from '../src/http-transport'
import type { ObservedCheckpoint } from '../src/transport'

const doc = 'doc'
const page = 'page'
const bytes = Uint8Array.of(1, 2, 3)

async function withReplies(
    method: string,
    resource: string,
    replies: Response[],
    exercise: (client: HttpTransport, requestHeaders: Headers[]) => Promise<void>,
): Promise<void> {
    let delivered = 0
    const requestHeaders: Headers[] = []
    const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request) {
            const path = new URL(request.url).pathname
            if (request.method === method && path === `/api/documents/${doc}/pages/${page}/${resource}`) {
                requestHeaders.push(request.headers)
                return replies[delivered++] ?? new Response(null, { status: 500 })
            }
            return new Response(null, { status: 404 })
        },
    })
    const client = new HttpTransport({ baseUrl: server.url.origin })
    try {
        await exercise(client, requestHeaders)
        expect(delivered).toBe(replies.length)
    } finally {
        client.close()
        server.stop(true)
    }
}

const invalid = { error: { _tag: 'StoreCorrupt' } }
const unexpectedStatus = { error: { _tag: 'DeviceUnreachable' } }

test('an exact snapshot blocked by the operation tail is held until the same request is acknowledged', async () => {
    const id = '90befa80-1bb0-494f-a5be-95fa6bb95ab4'
    const relayEpoch = 'cba2cb04-5824-490c-8d76-f1d56e182782'
    await withReplies('POST', 'snapshot-batch', [
        Response.json({ error: 'unresolved-checkpoint-fold' }, { status: 422 }),
        Response.json({ error: 'unrelated failure' }, { status: 422 }),
        Response.json({ seq: 3, merged: false }, {
            headers: { 'x-snapshot-publication-id': id, 'x-weft-snapshot-authority': relayEpoch },
        }),
    ], async (client, sent) => {
        const write = () => client.publishBrowserSave(doc, page, {
            id, relayEpoch, kind: 'snapshot', baseSeq: 2, count: 1, payload: 'AQID',
        })
        await expect(write()).rejects.toMatchObject({ error: { _tag: 'GuardedSaveHeld' } })
        await expect(write()).rejects.toMatchObject(unexpectedStatus)
        expect(await write()).toEqual({ kind: 'snapshot', seq: 3, authority: relayEpoch })
        expect(sent.map(headers => headers.get('x-snapshot-publication-id'))).toEqual([id, id, id])
    })
})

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
        expect(requestHeaders[0]!.get('x-weft-publication-base')).toBeNull()
        expect(await write()).toEqual({ seq: 2, merged: false })
        expect(await write()).toEqual({ seq: 3, merged: true })
        for (let i = 0; i < 5; i++) await expect(write()).rejects.toMatchObject(invalid)
        await expect(write()).rejects.toMatchObject(unexpectedStatus)
    })
})

test('snapshot observations distinguish actual bodies, 304 frontier proof, and empty history', async () => {
    const headers = { 'x-snapshot-seq': '4', 'x-snapshot-op-seq': '3', 'x-weft-guarded-save': '1' }
    await withReplies('GET', 'snapshot', [
        new Response(bytes, { headers }),
        new Response(null, { status: 304, headers }),
        new Response(null, { status: 304, headers: { 'x-snapshot-seq': '4' } }),
        new Response(null, { status: 204 }),
        new Response(null, { status: 204, headers }),
    ], async client => {
        const observed: (ObservedCheckpoint | undefined)[] = []
        const observe = (_stamp?: string, _scope?: string, _admitted?: boolean, checkpoint?: ObservedCheckpoint) => {
            observed.push(checkpoint)
        }
        await client.getSnapshot(doc, page, undefined, observe)
        for (let i = 0; i < 4; i++) expect(await client.getSnapshot(doc, page, 4, observe)).toBeNull()
        expect(observed).toEqual([
            { kind: 'snapshot', seq: 4, opSeq: 3 },
            { kind: 'unchanged', seq: 4, opSeq: 3 },
            undefined,
            { kind: 'empty', seq: 0, opSeq: 0 },
            undefined,
        ])
    })
})

test('snapshot authority belongs to each response across interleaved page reads', async () => {
    const oldRequest = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
            const url = new URL(request.url)
            if (url.pathname.endsWith('/old/snapshot')) {
                oldRequest.resolve()
                await release.promise
                return new Response(null, { status: 304, headers: { 'x-weft-snapshot-authority': 'old' } })
            }
            if (url.pathname.endsWith('/new/snapshot')) {
                return new Response(null, { status: 204, headers: { 'x-weft-snapshot-authority': 'new' } })
            }
            return new Response(null, { status: 404 })
        },
    })
    const client = new HttpTransport({ baseUrl: server.url.origin })
    const authorities: Array<string | undefined> = []
    try {
        const oldPage = client.getSnapshot(doc, 'old', 1, authority => authorities.push(authority))
        await oldRequest.promise
        expect(await client.getSnapshot(doc, 'new', undefined, authority => authorities.push(authority))).toBeNull()
        release.resolve()
        expect(await oldPage).toBeNull()
        expect(authorities).toEqual(['new', 'old'])
    } finally {
        release.resolve()
        client.close()
        server.stop(true)
    }
})

test('an operation range crossing relay authorities provides no continuity receipt', async () => {
    const body = (seq: number) => ({
        head: 2, snapshotSeq: 1, ops: [{ seq, op: 'AA==', author: null, ts: 1 }],
    })
    await withReplies('GET', 'ops', [
        Response.json(body(1), { headers: { 'x-weft-snapshot-authority': 'old' } }),
        Response.json(body(2), { headers: { 'x-weft-snapshot-authority': 'new' } }),
        Response.json(body(2), { headers: { 'x-weft-snapshot-authority': 'new' } }),
        Response.json(body(2)),
        Response.json({ snapshotSeq: 1, ops: [] }),
    ], async (client) => {
        const authorities: [string | undefined, boolean | undefined][] = []
        const observe = (authority: string | undefined, _scope?: string, legacy?: boolean) => {
            authorities.push([authority, legacy])
        }
        expect((await client.opsSince(doc, page, 0, 1, observe)).map(op => op.seq)).toEqual([1, 2])
        expect((await client.opsSince(doc, page, 1, 1, observe)).map(op => op.seq)).toEqual([2])
        expect((await client.opsSince(doc, page, 1, 1, observe)).map(op => op.seq)).toEqual([2])
        expect(await client.opsSince(doc, page, 2, 1, observe)).toEqual([])
        expect(authorities).toEqual([[undefined, false], ['new', false], [undefined, true], [undefined, false]])
    })
})

test('a paginated operation read must contain the head pinned by the first response', async () => {
    const authority = '01234567-89ab-cdef-0123-456789abcdef'
    const response = (head: number, ...sequences: number[]) => Response.json({
        head, snapshotSeq: 1, ops: sequences.map(seq => ({ seq, op: 'AA==', author: null, ts: 1 })),
    }, { headers: { 'x-weft-snapshot-authority': authority } })
    await withReplies('GET', 'ops', [
        response(5, 2), response(8, 8),
        response(5, 2), response(8, 5, 8),
        response(5),
    ], async (client) => {
        const authorities: Array<string | undefined> = []
        const read = (since: number) => client.opsSince(doc, page, since, 1,
            stamp => authorities.push(stamp), authority)
        await expect(read(0)).rejects.toMatchObject(invalid)
        expect(authorities).toEqual([])
        expect((await read(0)).map(op => op.seq)).toEqual([2, 5])
        expect(await read(5)).toEqual([])
        expect(authorities).toEqual([authority, authority])
    })
})

test('a legacy operation response without a head can load but cannot prove a complete range', async () => {
    await withReplies('GET', 'ops', [
        Response.json({ snapshotSeq: 1, ops: [{ seq: 3, op: 'AA==', author: null, ts: 1 }] },
            { headers: { 'x-weft-snapshot-authority': 'relay' } }),
    ], async (client) => {
        const authorities: [string | undefined, boolean | undefined][] = []
        const records = await client.opsSince(doc, page, 0, 1, (stamp, _scope, legacy) => {
            authorities.push([stamp, legacy])
        })
        expect(records.map(op => op.seq)).toEqual([3])
        expect(authorities).toEqual([[undefined, false]])
    })
})

test('image publications require a snapshot sequence and relay authority together', async () => {
    await withReplies('PUT', 'snapshot-once', [
        Response.json({ seq: 4 }),
        Response.json({ authority: '01234567-89ab-cdef-0123-456789abcdef' }),
        Response.json({ seq: 4, authority: 'relay' }),
        Response.json({ seq: 4, authority: '01234567-89ab-cdef-0123-456789abcdef' }),
    ], async (client, requestHeaders) => {
        const authority = '01234567-89ab-cdef-0123-456789abcdef'
        const identity = { id: 'test', authority, base: 3, assetHash: 'test', canSend: () => true }
        const write = () => client.putImageSnapshot(doc, page, bytes, identity)
        await expect(write()).rejects.toMatchObject(invalid)
        await expect(write()).rejects.toMatchObject(invalid)
        await expect(write()).rejects.toMatchObject(invalid)
        expect(await write()).toEqual({ seq: 4, authority })
        expect(requestHeaders[3]!.get('x-weft-publication-id')).toBe(identity.id)
        expect(requestHeaders[3]!.get('x-weft-publication-base')).toBe(String(identity.base))
        expect(requestHeaders[3]!.get('x-base-revision')).toBeNull()
    })
})

test('native text aliases belong to the verified snapshot sequence and authority', async () => {
    const authority = 'aaf4b381-4137-4e1e-bd81-a8ee74634d19'
    const other = 'ded85967-98de-4e87-9551-0cb0869df9de'
    const aliases = { [`${authority}@11`]: `${authority}@7` }
    const paused = { 'x-weft-snapshot-authority': authority, connection: 'close' }
    const headers = { ...paused, 'x-weft-guarded-save': '1' }
    await withReplies('GET', 'snapshot', [
        Response.json({ seq: 20, aliases }, { headers }),
        Response.json({ seq: 19, aliases }, { headers }),
        Response.json({ seq: 20, aliases: { [`${authority}@11`]: `${other}@7` } }, { headers }),
        Response.json({ seq: 20, aliases }, { headers: { ...headers, 'x-weft-snapshot-authority': other } }),
        new Response(bytes, { headers: { ...headers, 'content-type': 'application/octet-stream', 'x-snapshot-seq': '20' } }),
        Response.json({ seq: 20, aliases }, { headers: paused }),
        new Response(bytes, { headers: { ...paused, 'content-type': 'application/octet-stream', 'x-snapshot-seq': '20' } }),
    ], async (client) => {
        const read = () => client.guardedTextAliases(doc, page, 20, authority)
        expect(await read()).toEqual(aliases)
        await expect(read()).rejects.toMatchObject(invalid)
        await expect(read()).rejects.toMatchObject(invalid)
        await expect(read()).rejects.toMatchObject({ error: { _tag: 'GuardedSaveHeld' } })
        expect(await read()).toBeUndefined()
        expect(await read()).toEqual(aliases)
        await expect(read()).rejects.toMatchObject({ error: { _tag: 'GuardedSaveHeld' } })
    })
})
