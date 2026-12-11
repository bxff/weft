import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRootText, END_MARKER, insertText, Pen, PenColor, RmDocument, ROOT_ID, writeBlocks, type SceneLineItemBlock } from '@weft/rm-format'
import { applyOps, encodeOp, encodeSnapshot, type OverlayDocument } from '@weft/sync-engine'
import { startCloud } from '../src/server'

const account = 'ink-origin-owner'
const doc = 'a1111111-1111-4111-8111-111111111111'
const page = 'a2222222-2222-4222-8222-222222222222'
const author = 'a3333333-3333-4333-8333-333333333333'
const origin = `/api/documents/${doc}/pages/${page}/native-ink-origin`
const hash = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

function pen(before: Uint8Array, x: number) {
    const native = RmDocument.parse(before)
    const stroke = native.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK, thicknessScale: 3, startingLength: 0,
        points: [{ x, y: 10, speed: 0, direction: 0, width: 5, pressure: 100 }],
        timestamp: END_MARKER, moveId: null,
    }, { authorUuid: author })
    stroke.version = { min: 2, current: 2 }
    stroke.line!.timestamp = ROOT_ID
    return native.serialize()
}

test('native ink requires a scoped current-editor grant and retains receipts across restart', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'weft-native-origin-relay-'))
    const opts = { db: join(directory, 'relay.db'), port: 0, experimentalNativeBranch: true, pairedSync: true as const, nativeTextConvergence: true }
    let authority = crypto.randomUUID()
    let relay = startCloud({ ...opts, guardedSaveEpoch: authority })
    const tablet = relay.store.mintDeviceToken(account, 'paired tablet')
    const sibling = relay.store.mintDeviceToken(account, 'sibling tablet')
    const peer = relay.store.mintDeviceToken('peer-account', 'peer tablet')
    const send = (method: string, body?: Uint8Array | object, headers: Record<string, string> = {}, token = tablet) =>
        fetch(`http://127.0.0.1:${relay.port}${origin}`, {
            method, headers: { 'x-device-token': token, ...headers },
            ...(body && { body: body instanceof Uint8Array ? Buffer.from(body) : JSON.stringify(body) }),
        })
    const primary = () => relay.store.reconstructDevicePage(account, doc, page)
    const catalogue = JSON.stringify({ documents: [
        { id: doc, type: 'notebook', name: 'Fixture', parent: '', pages: [{ id: page }] },
    ] })
    try {
        relay.store.putDocuments(account, catalogue)
        const initial = RmDocument.empty(author)
        createRootText(initial)
        insertText(initial, null, 'fixture', { authorUuid: author })
        const textClock = initial.rootTextBlock!.textItems[0]!.itemId.part2
        const textKey = `${author}:${textClock}`
        const textLineage = { [textKey]: { clock: textClock + 100 } }
        const baseline = pen(initial.serialize(), 1)
        relay.store.putSnapshot(account, doc, page, encodeSnapshot(baseline, { shapes: [] }),
            false, undefined, { textLineage })
        const base = primary()
        const enrollment = { requestId: crypto.randomUUID(), journalAnchor: crypto.randomUUID(),
            baseRevision: base.revision, baseSha256: hash(base.bytes), authority }
        const paired = await fetch(`http://127.0.0.1:${relay.port}/api/documents/${doc}/pages/${page}/rm`, {
            headers: { 'x-device-token': tablet, 'x-weft-paired-inbox': '1', 'x-weft-recovery': '1',
                'x-base-revision': base.revision, 'x-weft-native-base-sha256': hash(base.bytes) },
        })
        expect(paired.status).toBe(200)
        expect(paired.headers.get('x-weft-snapshot-authority')).toBe(authority)
        expect((await send('POST', { ...enrollment, baseSha256: 'a'.repeat(64) })).status).toBe(409)
        expect((await send('POST', enrollment, {}, peer)).status).toBe(404)
        const enrolled = await send('POST', enrollment)
        expect(enrolled.status).toBe(200)
        const marked = new Uint8Array(await enrolled.arrayBuffer())
        expect(enrolled.headers.get('x-weft-native-enrollment')).toBe(enrollment.requestId)
        expect(enrolled.headers.get('x-weft-native-marked-sha256')).toBe(hash(marked))
        expect(new Uint8Array(await (await send('POST', enrollment)).arrayBuffer())).toEqual(marked)
        expect(primary()).toEqual(base)

        const capture = pen(marked, 2)
        const witness = { enrollmentId: enrollment.requestId, journalAnchor: enrollment.journalAnchor,
            captureId: crypto.randomUUID(), captureSha256: hash(capture), generation: 1,
            witness: 'editor-current-v1', authority }
        const headers = { 'x-weft-native-enrollment': witness.enrollmentId,
            'x-weft-stock-capture': witness.captureId, 'x-weft-stock-sha256': witness.captureSha256 }
        expect((await send('GET', undefined, headers)).status).toBe(204)
        expect((await send('PUT', capture, headers)).status).toBe(400)
        expect((await send('PATCH', { ...witness, witness: 'stock' })).status).toBe(400)
        const unbased = await fetch(
            `http://127.0.0.1:${relay.port}/api/documents/${doc}/pages/${page}/stock-native`,
            { method: 'PUT', headers: { 'x-device-token': tablet, 'x-weft-stock-capture': crypto.randomUUID() },
                body: Buffer.from(capture) },
        )
        expect(await unbased.json()).toMatchObject({ status: 'held' })
        expect(primary()).toEqual(base)
        expect((await send('PATCH', { ...witness, generation: 2 })).status).toBe(409)
        expect((await send('PATCH', witness, {}, sibling)).status).toBe(409)
        expect((await send('PATCH', { ...witness, journalAnchor: crypto.randomUUID() })).status).toBe(409)
        const grant = await (await send('PATCH', witness)).json()
        expect((await send('PUT', capture, { ...headers, 'x-weft-native-grant': crypto.randomUUID() })).status).toBe(409)
        expect(primary()).toEqual(base)

        relay.stop()
        relay.store.close()
        authority = crypto.randomUUID()
        relay = startCloud({ ...opts, guardedSaveEpoch: authority })
        expect((await send('POST', enrollment)).status).toBe(409)
        expect((await send('PUT', capture, { ...headers, 'x-weft-native-grant': grant.grantId })).status).toBe(409)
        const issued = await (await send('PATCH', { ...witness, authority })).json()
        const concurrentAuthor = crypto.randomUUID()
        const browser = RmDocument.parse(base.bytes)
        const overlay: OverlayDocument = { shapes: [] }
        const { deltas } = applyOps(browser, overlay, [{
            type: 'upsert-shape', shape: { shapeId: 'shape:browser', kind: 'draw-native', props: {},
                x: 0, y: 0, rotation: 0, renderRevision: 'browser-1', version: { ts: 1, actor: concurrentAuthor } },
            parts: [{ partKey: 'whole', strokes: [{ color: 'black',
                points: [{ x: 3, y: 20, speed: 0, direction: 0, width: 5, pressure: 100 }] }] }],
        }], { authorUuid: concurrentAuthor })
        relay.store.appendOps(account, doc, page, deltas.map(encodeOp), concurrentAuthor)
        const commit = await send('PUT', capture, { ...headers, 'x-weft-native-grant': issued.grantId })
        expect(commit.status).toBe(200)
        const receipt = await commit.json()
        expect(receipt).toEqual({ status: 'merged', captureId: witness.captureId, sha256: hash(capture),
            revision: primary().revision, nativeSha256: hash(primary().bytes) })
        const published = primary()
        const pairedRecovery = async () => (await fetch(`http://127.0.0.1:${relay.port}/api/documents/${doc}/pages/${page}/rm`, {
            headers: { 'x-device-token': tablet, 'x-weft-paired-inbox': '1', 'x-weft-recovery': '1' },
        })).json()
        expect(await pairedRecovery()).toMatchObject({ nativeSha256: hash(published.bytes), nativeOverlayRefsVerified: true, overlay })
        expect(writeBlocks([RmDocument.parse(published.bytes).rootTextBlock!]))
            .toEqual(writeBlocks([initial.rootTextBlock!]))
        expect(relay.store.guardedTextAliases(account, doc, page, Number(published.revision.split('+')[1])))
            .toEqual({ [`${author}@${textClock}`]: `${author}@${textClock + 100}` })
        expect([...RmDocument.parse(published.bytes).tree().walk()].flatMap(([, b]) =>
            b.kind === 'line' ? [b.points[0]!.x] : []).sort((a, b) => a - b)).toEqual([1, 2, 3])

        relay.stop()
        relay.store.close()
        authority = crypto.randomUUID()
        relay = startCloud({ ...opts, guardedSaveEpoch: authority })
        expect(await (await send('GET', undefined, headers)).json()).toEqual(receipt)
        expect((await send('GET', undefined, headers, sibling)).status).toBe(204)
        expect((await send('GET', undefined, { ...headers, 'x-weft-stock-sha256': hash(baseline) })).status).toBe(409)
        expect(await (await send('PUT', capture, { ...headers, 'x-weft-native-grant': issued.grantId })).json()).toEqual(receipt)
        expect(primary()).toEqual(published)

        const submit = async (bytes: Uint8Array, generation: number) => {
            const captureId = crypto.randomUUID()
            const captureSha256 = hash(bytes)
            const grant = await send('PATCH', { ...witness, authority, generation, captureId, captureSha256 })
            expect(grant.status).toBe(200)
            const h = { ...headers, 'x-weft-stock-capture': captureId, 'x-weft-stock-sha256': captureSha256,
                'x-weft-native-grant': (await grant.json()).grantId }
            return { response: await send('PUT', bytes, h), h, captureId }
        }
        const xs = () => [...RmDocument.parse(primary().bytes).tree().walk()].flatMap(([, b]) =>
            b.kind === 'line' ? [b.points[0]!.x] : []).sort((a, b) => a - b)
        const undone = RmDocument.parse(capture)
        const native = undone.blocks.at(-1) as SceneLineItemBlock
        const line = native.line!
        native.deletedLength = 1
        native.line = null
        const undo = undone.serialize()
        const undoReceipt = await submit(undo, 2)
        expect(undoReceipt.response.status).toBe(200)
        const afterUndo = await undoReceipt.response.json()
        expect(xs()).toEqual([1, 3])
        expect(await (await send('PUT', undo, undoReceipt.h)).json()).toEqual(afterUndo)
        expect(await (await send('PUT', capture, { ...headers, 'x-weft-native-grant': issued.grantId })).json()).toEqual(receipt)
        expect(xs()).toEqual([1, 3])
        expect((await submit(undo, 3)).response.status).toBe(422)
        expect(xs()).toEqual([1, 3])

        relay.stop()
        relay.store.close()
        authority = crypto.randomUUID()
        relay = startCloud({ ...opts, guardedSaveEpoch: authority })
        expect(await (await send('GET', undefined, undoReceipt.h)).json()).toEqual(afterUndo)
        const redone = RmDocument.parse(undo)
        const successor = pen(undo, 2)
        const redo = RmDocument.parse(successor).blocks.at(-1) as SceneLineItemBlock
        redo.line = { ...line, moveId: native.itemId }
        redone.blocks.push(redo)
        const redoneBytes = redone.serialize()
        const redoReceipt = await submit(redoneBytes, 3)
        expect(redoReceipt.response.status).toBe(200)
        expect(xs()).toEqual([1, 2, 3])
        const merged = RmDocument.parse(primary().bytes)
        const stroke = merged.blocks.filter((b): b is SceneLineItemBlock => b.type === 'sceneLineItem' &&
            merged.authorTable().get(b.itemId.part1) === author)
        expect(stroke.find(b => b.itemId.part2 === native.itemId.part2)?.line).toBeNull()
        expect(stroke.find(b => b.itemId.part2 === redo.itemId.part2)?.line?.moveId?.part2).toBe(native.itemId.part2)

        const progress = pen(redoneBytes, 4)
        const pending = { ...witness, authority, generation: 4,
            captureId: crypto.randomUUID(), captureSha256: hash(progress) }
        expect((await send('PATCH', pending)).status).toBe(200)
        relay.store.revertTo(account, doc, page, 0)
        expect((await send('PATCH', pending)).status).toBe(409)
        expect(await (await send('GET', undefined, headers)).json()).toEqual(receipt)
        const db = new Database(opts.db, { readonly: true })
        try {
            expect(db.query('SELECT count(*) AS count FROM page_native_ink_origin_bases').get()).toEqual({ count: 0 })
            expect(db.query('SELECT count(*) AS count FROM page_native_ink_origin_seen').get()).toEqual({ count: 0 })
        } finally {
            db.close()
        }
        const afterRevert = primary()
        const enrollCurrent = async () => {
            const next = { ...enrollment, authority, requestId: crypto.randomUUID(),
                baseRevision: afterRevert.revision, baseSha256: hash(afterRevert.bytes) }
            expect((await send('POST', next)).status).toBe(200)
            return { ...pending, enrollmentId: next.requestId, generation: 1 }
        }
        const replaced = await enrollCurrent()
        const detached = await enrollCurrent()
        expect((await send('PATCH', replaced)).status).toBe(409)
        expect((await send('PATCH', detached)).status).toBe(200)
        relay.store.putDocuments(account, '{"documents":[]}')
        relay.store.putDocuments(account, catalogue)
        expect((await send('PATCH', detached)).status).toBe(409)
        expect(await (await send('GET', undefined, headers)).json()).toEqual(receipt)
        expect(primary()).toEqual(afterRevert)

        const latest = await enrollCurrent()
        const reissue = await send('POST', { ...enrollment, authority, requestId: latest.enrollmentId,
            baseRevision: afterRevert.revision, baseSha256: hash(afterRevert.bytes) })
        const nextBytes = pen(new Uint8Array(await reissue.arrayBuffer()), 5)
        const next = { ...latest, captureId: crypto.randomUUID(), captureSha256: hash(nextBytes) }
        const granted = await (await send('PATCH', next)).json()
        relay.store.putSnapshot(account, doc, page, encodeSnapshot(afterRevert.bytes, { shapes: [] }),
            false, undefined, { textLineage: { [textKey]: { clock: textClock + 200 } } })
        const changedLineage = primary()
        expect(hash(changedLineage.bytes)).toBe(hash(afterRevert.bytes))
        expect((await send('PUT', nextBytes, { 'x-weft-native-enrollment': next.enrollmentId,
            'x-weft-native-grant': granted.grantId, 'x-weft-stock-capture': next.captureId,
            'x-weft-stock-sha256': next.captureSha256 })).status).toBe(422)
        expect(primary()).toEqual(changedLineage)
        relay.store.putSnapshot(account, doc, page, encodeSnapshot(changedLineage.bytes, overlay))
        expect(await pairedRecovery()).toMatchObject({ nativeOverlayRefsVerified: false, overlay })
    } finally {
        relay.stop()
        relay.store.close()
        rmSync(directory, { recursive: true, force: true })
    }
})

test('a paired receipt enrolls the exact canonical bytes for the next editor save', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'weft-native-continuation-'))
    const opts = { db: join(directory, 'relay.db'), port: 0, experimentalNativeBranch: true, pairedSync: true as const }
    const authority = crypto.randomUUID()
    let relay = startCloud({ ...opts, guardedSaveEpoch: authority })
    const tablet = relay.store.mintDeviceToken(account, 'paired tablet')
    const sibling = relay.store.mintDeviceToken(account, 'sibling tablet')
    const primary = () => relay.store.reconstructDevicePage(account, doc, page)
    const send = (method: string, body?: Uint8Array | object, extra = {}, canonical = false, token = tablet) =>
        fetch(`http://127.0.0.1:${relay.port}${canonical ? origin.replace('-origin', '-continuation') : origin}`, {
            method, headers: { 'x-device-token': token, ...extra },
            ...(body && { body: body instanceof Uint8Array ? Buffer.from(body) : JSON.stringify(body) }),
        })
    const enroll = () => ({ requestId: crypto.randomUUID(), journalAnchor: crypto.randomUUID(),
        baseRevision: primary().revision, baseSha256: hash(primary().bytes), authority })
    const publish = async (e: ReturnType<typeof enroll>, bytes: Uint8Array) => {
        const capture = { enrollmentId: e.requestId, captureId: crypto.randomUUID(), captureSha256: hash(bytes) }
        const grant = await send('PATCH', { ...capture, journalAnchor: e.journalAnchor, authority,
            generation: 1, witness: 'editor-current-v1' })
        expect(grant.status).toBe(200)
        const headers = { 'x-weft-native-enrollment': capture.enrollmentId, 'x-weft-stock-capture': capture.captureId,
            'x-weft-stock-sha256': capture.captureSha256, 'x-weft-native-grant': (await grant.json()).grantId }
        const result = await send('PUT', bytes, headers)
        expect(result.status).toBe(200)
        return { capture, headers, receipt: await result.json() }
    }
    try {
        relay.store.putDocuments(account, JSON.stringify({ documents: [
            { id: doc, type: 'notebook', name: 'Fixture', parent: '', pages: [{ id: page }] },
        ] }))
        const original = pen(RmDocument.empty(author).serialize(), 1)
        relay.store.putSnapshot(account, doc, page, encodeSnapshot(original, { shapes: [] }))
        const first = enroll()
        const issued = await send('POST', first)
        expect(issued.status).toBe(200)
        const oldBranch = pen(new Uint8Array(await issued.arrayBuffer()), 2)
        const firstSave = await publish(first, oldBranch)
        // The earlier relay let a first-generation origin persist without this field.
        const legacy = new Database(opts.db)
        try {
            legacy.run("UPDATE page_native_ink_origins SET state=json_remove(state, '$.lastCaptureId') WHERE enrollment=?", [first.requestId])
        } finally {
            legacy.close()
        }
        const canonical = primary().bytes
        const next = { ...enroll(), continuation: firstSave.capture }
        expect((await send('POST', next)).status).toBe(400)
        expect((await send('POST', next, {}, true, sibling)).status).toBe(409)
        expect((await send('POST', { ...next, continuation: { ...next.continuation, captureSha256: 'a'.repeat(64) } }, {}, true)).status).toBe(409)
        const resumed = await send('POST', next, {}, true)
        expect(resumed.status).toBe(200)
        expect(resumed.headers.get('x-weft-native-continuation')).toBe('1')
        expect(new Uint8Array(await resumed.arrayBuffer())).toEqual(canonical)
        expect((await send('POST', { ...next, requestId: crypto.randomUUID() }, {}, true)).status).toBe(409)
        expect(new Uint8Array(await (await send('POST', next, {}, true)).arrayBuffer())).toEqual(canonical)
        const secondSave = await publish(next, pen(canonical, 3))
        const afterSecond = primary().bytes
        const third = { ...enroll(), continuation: secondSave.capture }
        expect((await send('POST', third, {}, true)).status).toBe(200)
        const thirdSave = await publish(third, pen(afterSecond, 4))
        expect([...RmDocument.parse(primary().bytes).tree().walk()].flatMap(([, b]) =>
            b.kind === 'line' ? [b.points[0]!.x] : [])).toEqual([1, 2, 3, 4])

        const interrupted = { ...enroll(), continuation: thirdSave.capture }
        expect((await send('POST', interrupted, {}, true)).status).toBe(200)
        relay.stop()
        relay.store.close()
        const newAuthority = crypto.randomUUID()
        relay = startCloud({ ...opts, guardedSaveEpoch: newAuthority })
        expect(await (await send('GET', undefined, thirdSave.headers)).json()).toEqual(thirdSave.receipt)
        expect((await send('POST', { ...interrupted, authority: newAuthority }, {}, true)).status).toBe(409)
        expect((await send('PATCH', { enrollmentId: interrupted.requestId, journalAnchor: interrupted.journalAnchor,
            authority: newAuthority, generation: 1, captureId: crypto.randomUUID(), captureSha256: hash(afterSecond),
            witness: 'editor-current-v1' })).status).toBe(409)
    } finally {
        relay.stop()
        relay.store.close()
        rmSync(directory, { recursive: true, force: true })
    }
})

test('an unchanged legacy page can enroll and publish its first witnessed save', async () => {
    const authority = crypto.randomUUID()
    const relay = startCloud({ port: 0, experimentalNativeBranch: true, pairedSync: true, guardedSaveEpoch: authority })
    const token = relay.store.mintDeviceToken(account, 'tablet')
    const ancestry = { 'x-weft-native-ancestry': 'root' }
    const send = (method: string, path: string, body: object | Uint8Array, headers = {}) =>
        relay.fetch(new Request(`http://localhost${path}`, {
            method, headers: { 'x-device-token': token, ...headers },
            body: body instanceof Uint8Array ? Buffer.from(body) : JSON.stringify(body),
        }))
    try {
        relay.store.putDocuments(account, JSON.stringify({ documents: [
            { id: doc, type: 'notebook', name: 'Fixture', parent: '', pages: [{ id: page }] },
        ] }))
        const base = pen(RmDocument.empty(author).serialize(), 1)
        const baseRevision = hash(base)
        relay.store.putPage(account, doc, page, '', base, 'fixture')
        const enrollment = { requestId: crypto.randomUUID(), journalAnchor: crypto.randomUUID(),
            baseRevision, baseSha256: baseRevision, authority, observed: true }
        const continuation = origin.replace('-origin', '-continuation')
        expect((await send('POST', continuation, enrollment)).status).toBe(400)
        const issued = await send('POST', continuation, enrollment, ancestry)
        expect(issued.status).toBe(200)
        expect(issued.headers.get('x-weft-native-observed')).toBe('1')
        expect(new Uint8Array(await issued.arrayBuffer())).toEqual(base)
        expect(relay.store.isOpModePage(account, doc, page)).toBe(false)

        const capture = pen(base, 2)
        const witness = { enrollmentId: enrollment.requestId, journalAnchor: enrollment.journalAnchor,
            captureId: crypto.randomUUID(), captureSha256: hash(capture), generation: 1,
            witness: 'editor-current-v1', authority }
        const granted = await send('PATCH', origin, witness, ancestry)
        expect(granted.status).toBe(200)
        const headers = { ...ancestry, 'x-weft-native-enrollment': witness.enrollmentId,
            'x-weft-stock-capture': witness.captureId, 'x-weft-stock-sha256': witness.captureSha256,
            'x-weft-native-grant': (await granted.json()).grantId }
        const replacement = { ...enrollment, requestId: crypto.randomUUID() }
        expect((await send('POST', continuation, replacement, ancestry)).status).toBe(409)
        expect((await send('PUT', origin, capture, headers)).status).toBe(200)
        expect(relay.store.isOpModePage(account, doc, page)).toBe(true)
        const head = relay.store.reconstructDevicePage(account, doc, page)
        expect([...RmDocument.parse(head.bytes).tree().walk()].flatMap(([, block]) =>
            block.kind === 'line' ? [block.points[0]!.x] : [])).toEqual([1, 2])
    } finally {
        relay.stop()
        relay.store.close()
    }
})

test('observed saves leave legacy overlays intact', async () => {
    const authority = crypto.randomUUID()
    const relay = startCloud({ port: 0, experimentalNativeBranch: true, pairedSync: true, guardedSaveEpoch: authority })
    const token = relay.store.mintDeviceToken(account, 'tablet')
    const base = pen(RmDocument.empty(author).serialize(), 1)
    const sha256 = hash(base)
    const request = { requestId: crypto.randomUUID(), journalAnchor: crypto.randomUUID(),
        baseRevision: sha256, baseSha256: sha256, authority, observed: true as const }
    const enroll = () => relay.store.enrollNativeInkOrigin(account, doc, page, token, request, authority, () => {}, 'root')
    try {
        relay.store.putDocuments(account, JSON.stringify({ documents: [
            { id: doc, type: 'notebook', name: 'Fixture', parent: '', pages: [{ id: page }] },
        ] }))
        relay.store.putPage(account, doc, page, '', base, 'fixture')
        expect(enroll().status).toBe('enrolled')
        const bytes = pen(base, 2)
        const capture = crypto.randomUUID()
        const grant = relay.store.grantNativeInkWitness(account, doc, page, token, {
            enrollmentId: request.requestId, journalAnchor: request.journalAnchor, captureId: capture,
            captureSha256: hash(bytes), generation: 1, witness: 'editor-current-v1', authority, ancestry: 'root',
        }, authority)
        if (grant.status !== 'granted') throw new Error(grant.status)
        const overlay = JSON.stringify({ shapes: [], deletedShapes: { fixture: { actor: 'web', ts: 1 } } })
        relay.store.putOverlay(account, doc, page, overlay)
        expect(enroll().status).toBe('unsupported-page')
        expect(relay.store.publishWitnessedNativeInk(account, doc, page, token, {
            enrollment: request.requestId, grant: grant.grantId, capture, sha256: hash(bytes), ancestry: 'root',
        }, bytes, authority, () => {}, () => {}).status).toBe('unsupported-page')
        expect(relay.store.getOverlay(account, doc, page)).toBe(overlay)
        expect(relay.store.getPage(account, doc, page)?.bytes).toEqual(base)
        expect(relay.store.isOpModePage(account, doc, page)).toBe(false)
    } finally {
        relay.stop()
        relay.store.close()
    }
})

test('paired recovery confirms the ordered folder chain after a move', async () => {
    const authority = crypto.randomUUID()
    const relay = startCloud({ port: 0, experimentalNativeBranch: true, pairedSync: true, guardedSaveEpoch: authority })
    const token = relay.store.mintDeviceToken(account, 'tablet')
    const [outer, inner] = [crypto.randomUUID(), crypto.randomUUID()]
    const bytes = pen(RmDocument.empty(author).serialize(), 1)
    let basis = '', revision = ''
    const read = (ancestry: string) => relay.fetch(new Request(
        `http://localhost/api/documents/${doc}/pages/${page}/rm`, {
            headers: {
                'x-device-token': token, 'x-weft-paired-inbox': '1', 'x-weft-recovery': '1',
                'x-base-revision': revision, 'x-weft-native-base-sha256': basis,
                'x-weft-native-ancestry': ancestry,
            },
        },
    ))
    try {
        relay.store.putDocuments(account, JSON.stringify({ documents: [
            { id: outer, type: 'folder', name: 'Outer', parent: '' },
            { id: inner, type: 'folder', name: 'Inner', parent: outer },
            { id: doc, type: 'notebook', name: 'Notebook', parent: inner, pages: [{ id: page }] },
        ] }))
        relay.store.putSnapshot(account, doc, page, encodeSnapshot(bytes, { shapes: [] }))
        const head = relay.store.reconstructDevicePage(account, doc, page)
        basis = hash(head.bytes)
        revision = head.revision
        const earlier = `${inner},${outer}`
        const moved = `${outer},${inner}`
        expect((await read(earlier)).headers.get('x-weft-native-ancestry')).toBe(earlier)
        const send = (method: string, ancestry: string | undefined, body: string | Uint8Array, headers = {}) =>
            relay.fetch(new Request(`http://localhost${origin}`, {
                method, body: typeof body === 'string' ? body : Buffer.from(body), headers: {
                    'x-device-token': token, ...(ancestry !== undefined && { 'x-weft-native-ancestry': ancestry }), ...headers,
                },
            }))
        const requestId = crypto.randomUUID(), journalAnchor = crypto.randomUUID()
        const issued = await send('POST', earlier, JSON.stringify({
            requestId, journalAnchor, baseRevision: revision, baseSha256: basis, authority,
        }))
        expect(issued.status).toBe(200)
        const capture = pen(new Uint8Array(await issued.arrayBuffer()), 2)
        const captureId = crypto.randomUUID(), captureSha256 = hash(capture)
        const witness = JSON.stringify({ enrollmentId: requestId, journalAnchor, authority,
            captureId, captureSha256, generation: 1, witness: 'editor-current-v1' })
        expect((await send('PATCH', undefined, witness)).status).toBe(409)
        const grant = await send('PATCH', earlier, witness)
        expect(grant.status).toBe(200)
        const { grantId } = await grant.json()
        const publish = (ancestry: string) => send('PUT', ancestry, capture, {
            'x-weft-native-enrollment': requestId, 'x-weft-native-grant': grantId,
            'x-weft-stock-capture': captureId, 'x-weft-stock-sha256': captureSha256,
        })

        expect(relay.store.moveLibraryItems(account, [inner], outer, '')).toBe('moved')
        expect(relay.store.moveLibraryItems(account, [outer], '', inner)).toBe('moved')
        expect(relay.store.moveLibraryItems(account, [doc], inner, outer)).toBe('moved')
        expect((await read(earlier)).status).toBe(409)
        expect((await send('PATCH', earlier, witness)).status).toBe(409)
        expect((await publish(earlier)).status).toBe(409)
        expect((await publish(moved)).status).toBe(409)
        expect(relay.store.reconstructDevicePage(account, doc, page).revision).toBe(revision)
        const current = await read(moved)
        expect(current.status).toBe(200)
        expect(current.headers.get('x-weft-native-ancestry')).toBe(moved)
        relay.store.setSyncExclusions(account, [inner])
        expect((await read(moved)).ok).toBe(false)
    } finally {
        relay.stop()
        relay.store.close()
    }
})
