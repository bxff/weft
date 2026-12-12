import { expect, test } from 'bun:test'
import { Pen, PenColor, RmDocument } from '@weft/rm-format'
import { polylineToPoints } from '@weft/rm-ink/pure'
import {
    encodeOp, encodeSnapshot, HttpTransport, lineBlockToAddOp, MemoryStorage, OfflineSession, type Op,
} from '@weft/sync-engine'
import { startCloud } from '../src/server'

const WEB_AUTHOR = 'aaaaaaaa-0000-4000-a000-000000000001'
const TABLET_AUTHOR = 'f73f497f-0000-4000-a000-000000000000'
const USER = 'eraser'
const DOC = 'erase-reopen-doc'
const PAGE = 'erase-reopen-page'

function fixtureInk() {
    const doc = RmDocument.empty(WEB_AUTHOR)
    const blank = doc.serialize()
    doc.appendLine({
        kind: 'line', tool: Pen.BALLPOINT_2, color: PenColor.BLACK, thicknessScale: 2, startingLength: 0,
        timestamp: { part1: 0, part2: 1 }, moveId: null,
        points: polylineToPoints([{ x: 10, y: 10 }, { x: 12, y: 90 }], { width: 8 }),
    }, { authorUuid: TABLET_AUTHOR })
    doc.normalizeLayout()
    const line = doc.blocks.find(block => block.type === 'sceneLineItem')!
    const add = lineBlockToAddOp(doc, line)
    return { blank, drawn: doc.serialize(), add, erase: { op: 'tombstone', id: add.id } as const }
}

function liveInk(doc: RmDocument) {
    return doc.blocks.filter(block => block.type === 'sceneLineItem' && block.line && !block.deletedLength).length
}

function proxyRelay(backend: () => string, rewrite?: (path: string, reply: Response) => Promise<Response>) {
    return Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: async (request) => {
            const url = new URL(request.url)
            const headers = new Headers(request.headers)
            headers.set('connection', 'close')
            headers.set('accept-encoding', 'identity')
            const reply = await fetch(backend() + url.pathname + url.search, { method: request.method, headers })
            const body = reply.body ? await reply.arrayBuffer() : null
            const buffered = new Response(body, reply)
            return rewrite ? rewrite(url.pathname, buffered) : buffered
        },
    })
}

function fixture(guardedSaves = false) {
    const previousDevAuth = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const relay = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: guardedSaves ? crypto.randomUUID() : '' })
    const address = `http://127.0.0.1:${relay.port}`
    const storage = new MemoryStorage()
    const ink = fixtureInk()
    const scope = (bearer: string, relay = address) => `${relay}/${bearer}`
    let session: OfflineSession | undefined
    let client: HttpTransport | undefined

    function closeEditor() {
        session?.dispose()
        client?.close()
    }

    async function open({
        socket = false,
        user = USER,
        baseUrl = address,
        owner = scope(`dev:${user}`, baseUrl),
        imageRecovery = false,
    } = {}) {
        closeEditor()
        client = new HttpTransport({
            baseUrl,
            getAuthToken: () => `dev:${user}`,
            scopeForBearer: bearer => scope(bearer, baseUrl),
        })
        // Only control event scheduling. Snapshots and every op range travel
        // through the real HTTP transport and relay.
        client.subscribe = () => () => {}
        Object.defineProperty(client, 'pageEventsConnection', { value: socket ? {} : undefined })
        session = await OfflineSession.open(storage, client, DOC, PAGE, {
            authorUuid: WEB_AUTHOR, clientId: 'test-editor', retryIntervalMs: 100_000,
            guardedSaves, eraseEvidenceScope: () => owner, onPatch() {},
            ...(imageRecovery ? { imagePublicationScope: () => owner } : {}),
        })
        await session.reconcile()
        return session
    }

    async function append(op: Op, user = USER) {
        const response = await fetch(`${address}/api/documents/${DOC}/pages/${PAGE}/ops`, {
            method: 'POST',
            headers: { connection: 'close', authorization: `Bearer dev:${user}`, 'content-type': 'application/json' },
            body: JSON.stringify({ ops: [Buffer.from(encodeOp(op)).toString('base64')], author: user }),
        })
        expect(response.status).toBe(200)
        await response.json()
    }

    async function rememberErase(withSnapshot = true) {
        const checkpoint = withSnapshot
            ? relay.store.putSnapshot(USER, DOC, PAGE, encodeSnapshot(ink.blank, { shapes: [] }))
            : 0
        const current = await open({ socket: true })
        await append(ink.erase)
        await current.reconcile()
        expect(liveInk(current.document)).toBe(0)
        closeEditor()
        return checkpoint
    }

    function stop() {
        closeEditor()
        relay.stop()
        if (previousDevAuth === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previousDevAuth
    }

    return { relay, address, storage, ink, scope, open, append, rememberErase, stop }
}

test.each([
    ['pending add', false], ['empty first read', false],
    ['pending add', true], ['empty first read', true],
    ['photo recovery newly enabled', false], ['photo recovery newly enabled', true],
] as const)('reopening before the socket retains the accepted erase (%s, guarded=%s)', async (timing, guarded) => {
    const f = fixture(guarded)
    try {
        await f.rememberErase()
        const beforeAdd = timing === 'pending add' ? undefined : await f.open({ imageRecovery: timing === 'photo recovery newly enabled' })
        if (beforeAdd) expect(liveInk(beforeAdd.document)).toBe(0)
        await f.append(f.ink.add)
        const reopened = beforeAdd ?? await f.open()
        await reopened.reconcile()
        expect(liveInk(reopened.document)).toBe(0)
        expect(liveInk(RmDocument.parse(f.relay.store.reconstructDevicePage(USER, DOC, PAGE).bytes))).toBe(0)
    } finally {
        f.stop()
    }
})

test.each(['different account selection', 'bearer changed under the previous selection'])(
    'the same relay cannot reuse another account erase (%s)', async change => {
        const f = fixture()
        try {
            // An op-only page has checkpoint 0 for both accounts. Same relay,
            // same checkpoint, and identical portable IDs are insufficient.
            await f.rememberErase(false)
            await f.append(f.ink.add, 'another-account')
            const reopened = await f.open({
                user: 'another-account',
                ...(change === 'bearer changed under the previous selection' ? { owner: f.scope(`dev:${USER}`) } : {}),
            })
            expect(f.relay.store.latestSnapshotSeq('another-account', DOC, PAGE)).toBe(0)
            expect(liveInk(reopened.document)).toBe(1)
        } finally {
            f.stop()
        }
    },
)

test('a different configured relay address cannot reuse the old browser erase', async () => {
    const f = fixture()
    try {
        await f.rememberErase()
        await f.append(f.ink.add)
        const reopened = await f.open({ baseUrl: `http://localhost:${f.relay.port}` })
        expect(liveInk(reopened.document)).toBe(1)
    } finally {
        f.stop()
    }
})

test('the same browser origin and checkpoint cannot reuse erase evidence after the relay authority changes', async () => {
    const f = fixture()
    let backend = f.address
    const proxy = proxyRelay(() => backend)
    const baseUrl = `http://127.0.0.1:${proxy.port}`
    const replacement = startCloud({ port: 0 })
    try {
        const checkpoint = f.relay.store.putSnapshot(USER, DOC, PAGE, encodeSnapshot(f.ink.blank, { shapes: [] }))
        const initial = await f.open({ socket: true, baseUrl })
        await f.append(f.ink.erase)
        await initial.reconcile()
        expect(liveInk(initial.document)).toBe(0)
        expect(replacement.store.putSnapshot(USER, DOC, PAGE, encodeSnapshot(f.ink.blank, { shapes: [] }))).toBe(checkpoint)
        replacement.store.appendOps(USER, DOC, PAGE, [
            encodeOp({ op: 'tombstone', id: { author: TABLET_AUTHOR, clock: f.ink.add.id.clock + 1 } }),
            encodeOp(f.ink.add),
        ], 'unrelated-relay')
        backend = `http://127.0.0.1:${replacement.port}`
        const reopened = await f.open({ baseUrl })
        expect(liveInk(reopened.document)).toBe(1)
    } finally {
        f.stop()
        proxy.stop(true)
        replacement.stop()
    }
})

test.each(['missing operation head', 'split read authority'])('unproven HTTP range cannot reuse erase evidence (%s)', async fault => {
    const f = fixture()
    let inject = false
    let altered = 0
    const proxy = proxyRelay(() => f.address, async (path, reply) => {
        if (!inject || !path.endsWith('/ops') || !reply.ok) return reply
        altered++
        const headers = new Headers(reply.headers)
        if (fault === 'split read authority') {
            headers.set('x-weft-snapshot-authority', crypto.randomUUID())
            return new Response(reply.body, { status: reply.status, headers })
        }
        const body = await reply.json()
        delete body.head
        headers.delete('content-length')
        return Response.json(body, { status: reply.status, headers })
    })
    const baseUrl = `http://127.0.0.1:${proxy.port}`
    try {
        f.relay.store.putSnapshot(USER, DOC, PAGE, encodeSnapshot(f.ink.blank, { shapes: [] }))
        const current = await f.open({ socket: true, baseUrl })
        await f.append(f.ink.erase)
        await current.reconcile()
        expect(liveInk(current.document)).toBe(0)
        inject = true
        await f.append(f.ink.add)
        expect(liveInk((await f.open({ baseUrl })).document)).toBe(1)
        expect(altered).toBeGreaterThan(0)
    } finally {
        f.stop()
        proxy.stop(true)
    }
})

test('explicit rewind resets an erase after the target checkpoint', async () => {
    const f = fixture()
    try {
        const checkpoint = await f.rememberErase()
        const { snapshotSeq: replacement } = f.relay.store.revertToSnapshot(USER, DOC, PAGE, checkpoint)
        expect(replacement).toBeGreaterThan(checkpoint)
        await f.append(f.ink.add)
        expect(liveInk((await f.open()).document)).toBe(1)
        expect(liveInk(RmDocument.parse(f.relay.store.reconstructDevicePage(USER, DOC, PAGE).bytes))).toBe(1)
    } finally {
        f.stop()
    }
})

test('reopening adopts a newer checkpoint and displays a legitimate native same-ID Redo', async () => {
    const f = fixture()
    try {
        const checkpoint = f.relay.store.putSnapshot(USER, DOC, PAGE, encodeSnapshot(f.ink.blank, { shapes: [] }))
        const token = f.relay.store.mintDeviceToken(USER, 'loopback tablet')
        function tabletPage() {
            return f.relay.store.reconstructDevicePage(USER, DOC, PAGE)
        }
        async function putNative(bytes: Uint8Array) {
            const response = await fetch(`${f.address}/api/documents/${DOC}/pages/${PAGE}/rm`, {
                method: 'PUT',
                headers: { connection: 'close', 'x-device-token': token, 'x-base-revision': tabletPage().revision },
                body: bytes as Uint8Array<ArrayBuffer>,
            })
            expect(response.status).toBe(200)
            await response.json()
        }
        await putNative(f.ink.drawn)
        const editor = await f.open({ socket: true })
        expect(liveInk(editor.document)).toBe(1)
        const beforeUndo = RmDocument.parse(tabletPage().bytes)
        const lineIndex = beforeUndo.blocks.findIndex(block => block.type === 'sceneLineItem' && block.line)
        expect(lineIndex).toBeGreaterThanOrEqual(0)
        const [line] = beforeUndo.blocks.splice(lineIndex, 1)
        await putNative(beforeUndo.serialize())
        await editor.reconcile()
        expect(liveInk(editor.document)).toBe(0)
        const redo = RmDocument.parse(tabletPage().bytes)
        expect(liveInk(redo)).toBe(0)
        redo.blocks.push(line)
        await putNative(redo.serialize())
        expect(f.relay.store.latestSnapshotSeq(USER, DOC, PAGE)).toBeGreaterThan(checkpoint)
        const reopened = await f.open()
        expect(liveInk(reopened.document)).toBe(1)
        expect(liveInk(RmDocument.parse(tabletPage().bytes))).toBe(1)
    } finally {
        f.stop()
    }
})
