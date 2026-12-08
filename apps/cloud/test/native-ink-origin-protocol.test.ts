import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { END_MARKER, Pen, PenColor, RmDocument, ROOT_ID } from '@weft/rm-format'
import { encodeOp, encodeSnapshot, lineBlockToAddOp } from '@weft/sync-engine'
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
    const opts = { db: join(directory, 'relay.db'), port: 0, experimentalNativeBranch: true }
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
        const baseline = pen(RmDocument.empty(author).serialize(), 1)
        relay.store.putSnapshot(account, doc, page, encodeSnapshot(baseline, { shapes: [] }))
        const base = primary()
        const enrollment = { requestId: crypto.randomUUID(), journalAnchor: crypto.randomUUID(),
            baseRevision: base.revision, baseSha256: hash(base.bytes), authority }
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
        expect((await send('PUT', capture, { ...headers, 'x-weft-native-grant': grant.grantId })).status).toBe(409)
        const issued = await (await send('PATCH', { ...witness, authority })).json()
        const concurrentAuthor = crypto.randomUUID()
        const browser = RmDocument.parse(base.bytes)
        const concurrentStroke = browser.appendLine({
            kind: 'line', tool: Pen.BALLPOINT_2, color: PenColor.BLACK, thicknessScale: 1, startingLength: 0,
            points: [{ x: 3, y: 20, speed: 0, direction: 0, width: 5, pressure: 100 }],
            timestamp: END_MARKER, moveId: null,
        }, { authorUuid: concurrentAuthor })
        relay.store.appendOps(account, doc, page, [encodeOp(lineBlockToAddOp(browser, concurrentStroke))], concurrentAuthor)
        const commit = await send('PUT', capture, { ...headers, 'x-weft-native-grant': issued.grantId })
        expect(commit.status).toBe(200)
        const receipt = await commit.json()
        expect(receipt).toEqual({ status: 'merged', captureId: witness.captureId, sha256: hash(capture),
            revision: primary().revision, nativeSha256: hash(primary().bytes) })
        const published = primary()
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

        const progress = pen(capture, 4)
        const pending = { ...witness, authority, generation: 2,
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
    } finally {
        relay.stop()
        relay.store.close()
        rmSync(directory, { recursive: true, force: true })
    }
})
