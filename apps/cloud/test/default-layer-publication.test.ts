import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RmDocument } from '@weft/rm-format'
import { polylineToPoints } from '@weft/rm-ink/pure'
import {
    encodeSnapshot, EngineFailure, HttpTransport, layerIdToRef, MemoryStorage, OfflineSession, type ObservedCheckpoint,
} from '@weft/sync-engine'
import { startCloud } from '../src/server'

const user = 'ordinary-layer-owner'
const notebook = 'notebook'
const page = 'page'
const tablet = 'aaaaaaaa-0000-4000-a000-000000000001'
const author = 'bbbbbbbb-0000-4000-a000-000000000001'
const scope = () => 'loopback:ordinary-layer-owner'
const label = 'Browser layer'
const names = (doc: RmDocument) => doc.layers().map(layer => layer.label)

test.each(['before-commit', 'lost-reply', 'warm-reopen', 'legacy'] as const)(
    'ordinary layer publication with %s', async mode => {
        const directory = mkdtempSync(join(tmpdir(), 'weft-layer-publication-'))
        const previousDevAuth = process.env.CLOUD_DEV_USER
        process.env.CLOUD_DEV_USER = '1'
        const relay = startCloud({ port: 0, db: join(directory, 'relay.db') })
        const origin = 'http://127.0.0.1:' + relay.port
        const initial = RmDocument.empty(tablet)
        const originalNames = names(initial)
        relay.store.putSnapshot(user, notebook, page, encodeSnapshot(initial.serialize(), { shapes: [] }))
        const authoritative = () => relay.store.reconstructDevicePage(user, notebook, page)
        const originalRevision = authoritative().revision
        let interrupted = mode === 'before-commit' || mode === 'lost-reply'
        let committed = false
        const snapshotReads: ObservedCheckpoint['kind'][] = []
        const writes: Array<{ route: string; id?: string; body?: string }> = []
        const storage = new MemoryStorage()
        const transport = new HttpTransport({
            baseUrl: origin,
            getAuthToken: () => 'dev:' + user,
            scopeForBearer: scope,
        })
        transport.subscribe = () => () => {}
        const get = transport.getSnapshot.bind(transport)
        transport.getSnapshot = (doc, page, since, observe) => get(doc, page, since, (authority, scope, guarded, checkpoint) => {
            if (checkpoint) snapshotReads.push(checkpoint.kind)
            observe?.(authority, scope, guarded, checkpoint && mode === 'legacy'
                ? { ...checkpoint, recoverableSnapshot: undefined } : checkpoint)
        })
        const withInterruptedReply = async <T>(send: () => Promise<T>): Promise<T> => {
            if (interrupted && (mode === 'before-commit' || committed)) {
                throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'Interrupted before write' })
            }
            const receipt = await send()
            if (interrupted && mode === 'lost-reply') {
                committed = true
                throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'Interrupted after commit' })
            }
            return receipt
        }
        const publish = transport.publishBrowserSave.bind(transport)
        transport.publishBrowserSave = (...args) => {
            writes.push({ route: 'snapshot-batch', id: args[2].id, body: args[2].payload })
            return withInterruptedReply(() => publish(...args))
        }
        const put = transport.putSnapshot.bind(transport)
        transport.putSnapshot = (...args) => {
            writes.push({ route: 'snapshot' })
            return withInterruptedReply(() => put(...args))
        }
        const append = transport.appendOps.bind(transport)
        transport.appendOps = (...args) => {
            writes.push({ route: 'ops' })
            return append(...args)
        }
        const statuses: string[] = []
        const open = (store: MemoryStorage) => OfflineSession.open(store, transport, notebook, page, {
            authorUuid: author,
            clientId: author,
            ordinarySnapshotScope: scope,
            retryIntervalMs: 100_000,
            onPatch() {},
            onStatus(status) { statuses.push(status.state) },
        })
        let session: OfflineSession | undefined
        let peer: OfflineSession | undefined
        try {
            session = await open(storage)
            await session.reconcile()
            if (mode === 'warm-reopen') {
                session.dispose()
                const beforeOpen = snapshotReads.length
                session = await open(storage)
                await session.reconcile()
                const warmReads = snapshotReads.slice(beforeOpen)
                expect(warmReads).toContain('unchanged')
                expect(warmReads).not.toContain('snapshot')
            }
            const beforeEdit = snapshotReads.length
            await session.apply([{ type: 'create-layer', label }])
            await session.reconcile()
            const firstWrite = writes[0]!
            const expectedNames = [...originalNames, label]
            if (mode === 'legacy') {
                expect(firstWrite.route).toBe('snapshot')
                expect(firstWrite.id).toBeUndefined()
            } else if (mode === 'warm-reopen') {
                expect(writes.map(write => write.route)).toEqual(['snapshot-batch'])
                expect(firstWrite.id).toBeTruthy()
                expect(snapshotReads.slice(beforeEdit)).toContain('snapshot')
            } else {
                expect(session.pendingCount).toBe(1)
                expect(statuses.at(-1)).not.toBe('synced')
                const sealedKeys = await storage.keys(`page/${notebook}/${page}/pending/v2/`)
                expect(sealedKeys).toHaveLength(1)
                expect(await storage.get(sealedKeys[0]!)).not.toBeNull()
                expect(firstWrite.route).toBe('snapshot-batch')
                expect(firstWrite.id).toBeTruthy()
                const interruptedRevision = authoritative().revision
                expect(names(RmDocument.parse(authoritative().bytes))).toEqual(
                    mode === 'lost-reply' ? expectedNames : originalNames,
                )
                if (mode === 'before-commit') expect(names(session.document)).toEqual(originalNames)
                expect(interruptedRevision === originalRevision).toBe(mode === 'before-commit')

                session.dispose()
                interrupted = false
                const beforeReopen = writes.length
                session = await open(storage)
                await session.reconcile()
                expect(writes.slice(beforeReopen)).toEqual([firstWrite])
                expect(await storage.get(sealedKeys[0]!)).toBeNull()
                if (mode === 'lost-reply') expect(authoritative().revision).toBe(interruptedRevision)
            }
            expect(session.pendingCount).toBe(0)
            expect(names(session.document)).toEqual(expectedNames)
            expect(names(RmDocument.parse(authoritative().bytes))).toEqual(expectedNames)

            const nativeLayer = session.document.layers().find(layer => layer.label === label)!
            const beforeDrawing = writes.length
            await session.apply([{
                type: 'upsert-shape',
                shape: {
                    shapeId: 'shape:after-layer', kind: 'draw-native', props: {}, x: 0, y: 0, rotation: 0,
                    renderRevision: 'r1', version: { ts: 1, actor: author },
                },
                layer: layerIdToRef(session.document, nativeLayer.nodeId),
                parts: [{ partKey: 'stroke:0', strokes: [{
                    points: polylineToPoints([{ x: 10, y: 11 }, { x: 50, y: 51 }], { width: 40 }),
                    color: 'black',
                }] }],
            }])
            await session.reconcile()
            expect(writes.slice(beforeDrawing).map(write => write.route)).toEqual(['ops'])
            peer = await open(new MemoryStorage())
            await peer.reconcile()
            expect(names(peer.document)).toEqual(expectedNames)
            expect([...peer.document.tree().walk()].filter(([, item]) => item.kind === 'line')).toHaveLength(1)

            const beforeVisibility = writes.length
            await session.apply([{
                type: 'set-layer-visible',
                layer: layerIdToRef(session.document, nativeLayer.nodeId),
                visible: false,
            }])
            await session.reconcile()
            expect(writes.slice(beforeVisibility).map(write => write.route)).toEqual(['snapshot'])
            expect(RmDocument.parse(authoritative().bytes).layers().find(layer => layer.label === label)?.visible).toBe(false)
        } finally {
            peer?.dispose()
            session?.dispose()
            transport.close()
            relay.stop()
            if (previousDevAuth === undefined) delete process.env.CLOUD_DEV_USER
            else process.env.CLOUD_DEV_USER = previousDevAuth
            rmSync(directory, { recursive: true, force: true })
        }
    },
)
