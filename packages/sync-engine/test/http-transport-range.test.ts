import { expect, test } from 'bun:test'
import { RmDocument } from '@weft/rm-format'
import { HttpTransport } from '../src/http-transport'
import { OfflineSession } from '../src/offline-session'
import { encodeOp } from '../src/ops'
import { encodeSnapshot } from '../src/snapshot'
import { MemoryStorage } from '../src/storage'

const row = (seq: number) => ({ seq, op: 'e30=', author: null, ts: 0 })

test.each(['stamped', 'legacy', 'replacement', 'prefetched', 'prefetch-restart'] as const)(
    'a cold page reads the exact operation tail during its checkpoint download (%s)',
    async scenario => {
        const authorUuid = 'aaaaaaaa-0000-4000-a000-000000000001'
        const authority = 'bbbbbbbb-0000-4000-a000-000000000001'
        const restarted = 'bbbbbbbb-0000-4000-a000-000000000002'
        const prefetched = scenario === 'prefetched' || scenario === 'prefetch-restart'
        const checkpointRequested = Promise.withResolvers<void>()
        const bytes = encodeSnapshot(RmDocument.empty(authorUuid).serialize(), { shapes: [] })
        const release = Promise.withResolvers<void>()
        const tailRequested = Promise.withResolvers<void>()
        const verifiedLegacy = Promise.withResolvers<void>()
        const available = Promise.withResolvers<void>()
        const synced = Promise.withResolvers<void>()
        const reads: string[] = []
        const operation = (seq: number, id: string) => ({ seq, author: null, ts: 0, op: Buffer.from(encodeOp({
            op: 'upsert-object', id, objType: 'text', props: {}, transform: { x: 0, y: 0, rotation: 0 },
            rendered: [], version: { ts: 1, actor: authorUuid },
        })).toString('base64') })
        let fullReads = 0
        const server = Bun.serve({
            hostname: '127.0.0.1', port: 0,
            fetch(request) {
                const url = new URL(request.url)
                if (url.pathname.endsWith('/snapshot')) {
                    const conditional = request.headers.get('x-if-snapshot-seq-gt')
                    if (conditional !== null) {
                        reads.push(`confirm ${conditional}`)
                        verifiedLegacy.resolve()
                        return new Response(null, { status: 304 })
                    }
                    fullReads++
                    reads.push(`snapshot ${fullReads}`)
                    const first = fullReads === 1
                    checkpointRequested.resolve()
                    const body = first ? new ReadableStream<Uint8Array<ArrayBuffer>>({
                        start(controller) {
                            controller.enqueue(bytes.slice(0, 1))
                            return release.promise.then(() => {
                                controller.enqueue(bytes.slice(1))
                                controller.close()
                            })
                        },
                    }) : bytes
                    return new Response(body, { headers: {
                        'x-snapshot-seq': first || scenario === 'prefetch-restart' ? '2' : '3',
                        'x-snapshot-op-seq': first || scenario === 'prefetch-restart' ? '4' : '8',
                        ...(prefetched && { 'x-weft-snapshot-authority': first ? authority : restarted }),
                    } })
                }
                if (!url.pathname.endsWith('/ops')) return new Response(null, { status: 404 })
                const since = url.searchParams.get('since')
                reads.push(`ops ${since}`)
                tailRequested.resolve()
                if (scenario === 'replacement') return Response.json({
                    head: 9, snapshotSeq: 3, ops: [operation(9, 'replacement-tail')],
                })
                if (scenario === 'prefetch-restart') return Response.json({
                    head: 5, snapshotSeq: 2, ops: [operation(5, 'replacement-tail')],
                }, { headers: { 'x-weft-snapshot-authority': restarted } })
                const tailHeaders = prefetched ? { 'x-weft-snapshot-authority': authority } : undefined
                if (since === '5') return Response.json({
                    head: 6, ops: [operation(6, 'late-tail')],
                    ...(scenario !== 'legacy' && { snapshotSeq: 2 }),
                }, tailHeaders ? { headers: tailHeaders } : undefined)
                return Response.json({ head: 5, ops: [operation(5, 'first-tail')],
                    ...(scenario !== 'legacy' && { snapshotSeq: 2 }) },
                    tailHeaders ? { headers: tailHeaders } : undefined)
            },
        })
        const waitingForSocket = Promise.withResolvers<string>()
        let authCalls = 0
        const route = new AbortController()
        const transport = new HttpTransport({
            baseUrl: server.url.origin,
            ...(prefetched && {
                getAuthToken: () => authCalls++ === 0 ? waitingForSocket.promise : 'account',
                scopeForBearer: () => 'account',
            }),
        })
        try {
            if (prefetched) {
                transport.prepareFirstSnapshot('doc', 'page', Promise.resolve('account'), route.signal)
                await checkpointRequested.promise
            }
            const session = await OfflineSession.open(new MemoryStorage(), transport, 'doc', 'page', {
                clientId: 'client', authorUuid, onPatch() {}, onPageAvailable: available.resolve,
                onStatus: status => { if (status.state === 'synced') synced.resolve() },
                ...(prefetched && { eraseEvidenceScope: () => 'account' }),
            })
            try {
                // The server blocks the checkpoint's body while the real HTTP
                // transport reads the tail and, on old relays, verifies it.
                await Promise.race([tailRequested.promise, Bun.sleep(1500).then(() => {
                    if (!reads.includes('ops 4')) throw new Error('Tail waited for the snapshot body')
                })])
                if (scenario === 'legacy') await verifiedLegacy.promise
                expect(session.currentOverlay.shapes).toEqual([])
                release.resolve()
                await available.promise
                expect(session.currentOverlay.shapes.map(shape => shape.shapeId)).toEqual(
                    [scenario === 'replacement' || scenario === 'prefetch-restart' ? 'replacement-tail' : 'first-tail'],
                )
                await synced.promise
                if (scenario === 'replacement') {
                    expect(reads).toEqual(['snapshot 1', 'ops 4', 'snapshot 2', 'ops 8'])
                } else if (scenario === 'prefetch-restart') {
                    expect(reads).toEqual(['snapshot 1', 'ops 4', 'snapshot 2', 'ops 4'])
                } else {
                    expect(session.currentOverlay.shapes.map(shape => shape.shapeId)).toEqual(['first-tail', 'late-tail'])
                    expect(reads).toEqual(scenario === 'legacy'
                        ? ['snapshot 1', 'ops 4', 'confirm 2', 'confirm 2', 'ops 5', 'confirm 2']
                        : ['snapshot 1', 'ops 4', 'confirm 2', 'ops 5'])
                }
            } finally {
                session.dispose()
            }
        } finally {
            release.resolve()
            route.abort()
            transport.close()
            waitingForSocket.resolve('account')
            server.stop(true)
        }
    },
)

test('a scoped early tail cannot verify the checkpoint under a different account', async () => {
    let sameAccount = true
    let reads = 0
    const server = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        fetch(request) {
            reads++
            if (new URL(request.url).pathname.endsWith('/ops')) {
                sameAccount = false
                return Response.json({ head: 0, ops: [] })
            }
            return new Response(null, { status: 304 })
        },
    })
    const keepSocketOffline = Promise.withResolvers<string>()
    let calls = 0
    const transport = new HttpTransport({
        baseUrl: server.url.origin,
        getAuthToken: () => calls++ === 0 ? keepSocketOffline.promise : sameAccount ? 'original' : 'other',
        scopeForBearer: token => token,
    })
    try {
        await expect(transport.opsSince('doc', 'page', 0, 1, undefined, undefined, 'original'))
            .rejects.toMatchObject({ error: { _tag: 'Unauthorized' } })
        expect(reads).toBe(1)
        await expect(transport.opsSince('doc', 'page', 0, 1, undefined, undefined, 'original'))
            .rejects.toMatchObject({ error: { _tag: 'Unauthorized' } })
        expect(reads).toBe(1)
    } finally {
        transport.close()
        keepSocketOffline.resolve('original')
        server.stop(true)
    }
})

test.each(['available', 'conditional', 'rewind'] as const)(
    'an account switch cannot put another account in the first page (%s)',
    async cut => {
        const authorUuid = 'aaaaaaaa-0000-4000-a000-000000000001'
        const bytes = encodeSnapshot(RmDocument.empty(authorUuid).serialize(), { shapes: [] })
        let scope = 'original'
        let calls = 0
        const keepSocketOffline = Promise.withResolvers<string>()
        const status = Promise.withResolvers<string>()
        const reads: string[] = []
        const server = Bun.serve({
            hostname: '127.0.0.1', port: 0,
            fetch(request) {
                const endpoint = new URL(request.url).pathname.split('/').at(-1)
                const account = request.headers.get('authorization')?.slice('Bearer '.length)
                reads.push(`${endpoint}:${account}`)
                if (endpoint === 'snapshot') {
                    const headers = { 'x-snapshot-seq': '2', 'x-snapshot-op-seq': '4' }
                    if (request.headers.has('x-if-snapshot-seq-gt')) {
                        if (cut === 'conditional') scope = 'other'
                        return new Response(null, { status: 304, headers })
                    }
                    return new Response(bytes, { headers })
                }
                if (cut === 'rewind' && account === 'original') {
                    scope = 'other'
                    return Response.json({ head: 4, snapshotSeq: 3, ops: [] })
                }
                return Response.json({ head: 4, snapshotSeq: 2, ops: [] })
            },
        })
        const transport = new HttpTransport({
            baseUrl: server.url.origin,
            getAuthToken: () => calls++ === 0 ? keepSocketOffline.promise : scope,
            scopeForBearer: token => token,
        })
        const session = await OfflineSession.open(new MemoryStorage(), transport, 'doc', 'page', {
            clientId: 'client', authorUuid, eraseEvidenceScope: () => scope, onPatch() {},
            onPageAvailable: () => { if (cut === 'available') scope = 'other' },
            onStatus: ({ state }) => status.resolve(state),
        })
        try {
            expect(['offline', 'error']).toContain(await status.promise)
            expect(reads).toEqual(cut === 'conditional'
                ? ['snapshot:original', 'ops:original', 'snapshot:original'] : ['snapshot:original', 'ops:original'])
        } finally {
            session.dispose()
            transport.close()
            keepSocketOffline.resolve('original')
            server.stop(true)
        }
    },
)

test.each(['stable', 'rewind', 'truncation', 'older relay'] as const)(
    'collecting a fixed operation range: %s',
    async (scenario) => {
        const cursors: string[] = []
        let confirmation: string | null = null
        const server = Bun.serve({
            hostname: '127.0.0.1', port: 0,
            fetch(request) {
                const url = new URL(request.url)
                if (url.pathname.endsWith('/snapshot')) {
                    confirmation = request.headers.get('x-if-snapshot-seq-gt')
                    return new Response(null, { status: 304 })
                }
                if (!url.pathname.endsWith('/ops')) return new Response(null, { status: 404 })
                const since = url.searchParams.get('since')!
                cursors.push(since)
                const stamp = scenario === 'older relay' ? {} : { snapshotSeq: 2 }
                if (since === '0') return Response.json({ head: 2, ops: [row(1)], ...stamp })
                if (scenario === 'rewind') return Response.json({ head: 3, snapshotSeq: 3, ops: [row(2), row(3)] })
                if (scenario === 'truncation') return Response.json({ floorSeq: 2 }, { status: 410 })
                return Response.json({ head: 3, ops: [row(2), row(3)], ...stamp })
            },
        })
        const transport = new HttpTransport({ baseUrl: server.url.origin })
        try {
            const range = transport.opsSince('doc', 'page', 0, 2)
            if (scenario === 'rewind') await expect(range).rejects.toMatchObject({
                error: { _tag: 'CheckpointChanged', snapshotSeq: 3 },
            })
            else if (scenario === 'truncation') await expect(range).rejects.toMatchObject({
                error: { _tag: 'OpsTruncated', floorSeq: 2 },
            })
            else expect((await range).map(({ seq }) => seq)).toEqual([1, 2])
            expect(cursors).toEqual(['0', '1'])
            expect(confirmation).toBe(scenario === 'older relay' ? '2' : null)
        } finally {
            transport.close()
            server.stop(true)
        }
    },
)

test.each([
    { head: 1.5, ops: [row(1), row(2)] },
    { head: null, ops: [row(1)] },
    { head: 2, ops: [row(1.5), row(2)] },
    { head: 2, ops: [row(2), row(1)] },
    { head: 2, ops: [row(1), row(1), row(2)] },
    { head: 0, ops: [row(1)] },
])('a malformed operation range never returns a cursor (%o)', async (payload) => {
    const server = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        fetch(request) {
            if (!new URL(request.url).pathname.endsWith('/ops')) return new Response(null, { status: 404 })
            return Response.json({ ...payload, snapshotSeq: 2 })
        },
    })
    const transport = new HttpTransport({ baseUrl: server.url.origin })
    try {
        await expect(transport.opsSince('doc', 'page', 0, 2)).rejects.toMatchObject({
            error: { _tag: 'DeviceUnreachable' },
        })
    } finally {
        transport.close()
        server.stop(true)
    }
})
