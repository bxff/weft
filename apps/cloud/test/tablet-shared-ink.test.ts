import { expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type Subprocess } from 'bun'
import { RmDocument, Pen, PenColor, crdtId } from '@weft/rm-format'
import { polylineToPoints } from '@weft/rm-ink/pure'
import { startCloud } from '../src/server'
import { CloudStore } from '../src/store'

const DAEMON = process.env.WEFT_RMSYNCD ?? join(import.meta.dir, '../../../device/target/release/rmsyncd')
const daemonTest = existsSync(DAEMON) ? test : test.skip
const DOC = 'a1111111-1111-4111-a111-111111111111'
const PAGE = 'a2222222-2222-4222-a222-222222222222'
const AUTHOR_A = 'c8050a7c-0000-4000-a000-000000000001'
const AUTHOR_B = 'c8050a7c-0000-4000-a000-000000000002'
const empty = () => RmDocument.empty('f73f497f-0000-4000-a000-000000000000').serialize()

function edit(native: Uint8Array, x: number | null, authorUuid: string, undoX?: number) {
    const doc = RmDocument.parse(native)
    if (undoX !== undefined) {
        const index = doc.blocks.findIndex(b => b.type === 'sceneLineItem' && b.line?.points[0]?.x === undoX)
        expect(index).toBeGreaterThanOrEqual(0)
        doc.blocks.splice(index, 1) // native undo removes the block altogether
    }
    if (x !== null) doc.appendLine({
        kind: 'line', tool: Pen.MARKER_2, color: PenColor.BLACK, thicknessScale: 2,
        startingLength: 0, timestamp: crdtId(0, 1), moveId: null,
        points: polylineToPoints([{ x, y: 30 }, { x, y: 300 }], { width: 20 }),
    }, { authorUuid })
    return doc.serialize()
}

function liveXs(native: Uint8Array) {
    return RmDocument.parse(native).blocks.flatMap(b =>
        b.type === 'sceneLineItem' && b.deletedLength === 0 && b.line
            ? [b.line.points[0]!.x] : [],
    ).sort((a, b) => a - b)
}

async function until(check: () => boolean | Promise<boolean>) {
    const end = Date.now() + 12_000
    while (Date.now() < end) {
        if (await check()) return
        await Bun.sleep(75)
    }
    throw new Error('did not reach expected state')
}

function relay(root: string, user: string) {
    process.env.CLOUD_DEV_USER = '1'
    const db = join(root, 'relay.db')
    const cloud = startCloud({ port: 0, db })
    const origin = `http://localhost:${cloud.port}`
    const headers = { authorization: `Bearer dev:${user}` }
    return {
        cloud, origin, db,
        page: (id = PAGE) => fetch(origin + `/api/documents/${DOC}/pages/${id}/rm`, { headers }),
        revisions: () => fetch(origin + '/api/revisions', { headers }),
        async pair() {
            const response = await fetch(origin + '/api/pair', { method: 'POST', headers, body: '{}' })
            expect(response.ok).toBe(true)
            return (await response.json() as { token: string }).token
        },
        async revoke(token: string) {
            const device = cloud.store.listDeviceTokens(user).find(t => t.preview === `${token.slice(0, 12)}…${token.slice(-4)}`)!
            const response = await fetch(origin + '/api/devices/' + device.id, { method: 'DELETE', headers })
            expect(response.ok).toBe(true)
        },
        put(token: string, native: Uint8Array, base: string, id = PAGE) {
            return fetch(origin + `/api/documents/${DOC}/pages/${id}/rm`, {
                method: 'PUT',
                headers: { 'x-device-token': token, 'x-base-revision': base },
                body: native as unknown as BodyInit,
            })
        },
    }
}

function tablet(root: string, relayOrigin: string, name: string, token: string) {
    const home = join(root, name)
    const dir = join(home, 'xochitl')
    const native = join(dir, DOC, PAGE + '.rm')
    const templates = join(home, 'templates')
    const config = join(home, 'cloud.json')
    mkdirSync(join(dir, DOC), { recursive: true })
    mkdirSync(templates)
    writeFileSync(config, JSON.stringify({ url: relayOrigin, token }))
    let child: Subprocess | undefined
    return {
        dir, native,
        readState: () => JSON.parse(readFileSync(join(home, 'cloud-state.json'), 'utf8')),
        start() {
            child = spawn([DAEMON, '--no-dbus', '--port', '0', '--xochitl-dir', dir,
                '--templates-dir', templates, '--cloud-config', config], {
                env: { ...process.env, CLOUD_PULL_SECS: '1', WEFT_TABLET_RECOVERY: '0' },
                stdout: 'ignore', stderr: 'ignore',
            })
        },
        async stop() {
            if (!child) return
            child.kill()
            await child.exited
            child = undefined
        },
        observed(marker: string) {
            // Check the persisted base before stopping a daemon to edit offline.
            try {
                const state = JSON.parse(readFileSync(join(home, 'cloud-state.json'), 'utf8'))
                return state.revisions?.[`${DOC}/${PAGE}`] === marker
            } catch {
                return false
            }
        },
    }
}

daemonTest('two offline tablets share ink without opening the web editor; absence only removes observed ink', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-shared-ink-'))
    const service = relay(root, 'shared-ink-offline')
    const a = tablet(root, service.origin, 'source', await service.pair())
    const b = tablet(root, service.origin, 'sibling', await service.pair())
    const readCloud = async () => {
        const page = await service.page()
        return page.ok ? {
            marker: page.headers.get('x-rm-revision')!,
            live: liveXs(new Uint8Array(await page.arrayBuffer())),
        } : null
    }
    const awaitCloud = async (positions: number[], opMode: boolean) => {
        let marker = ''
        await until(async () => {
            const page = await readCloud()
            if (!page || page.marker.startsWith('ops:') !== opMode ||
                page.live.join() !== positions.join()) return false
            marker = page.marker
            return true
        })
        return marker
    }
    const awaitBoth = (marker: string, positions: number[]) =>
        until(() => [a, b].every(t => t.observed(marker) && existsSync(t.native) &&
            liveXs(readFileSync(t.native)).join() === positions.join()))
    try {
        writeFileSync(join(a.dir, DOC + '.metadata'), JSON.stringify({
            visibleName: 'Ink shared offline', parent: '', type: 'DocumentType', lastModified: '1750000000000',
        }))
        writeFileSync(join(a.dir, DOC + '.content'), JSON.stringify({
            fileType: 'notebook', formatVersion: 2, cPages: { pages: [{ id: PAGE }] },
        }))
        writeFileSync(a.native, edit(edit(empty(), 100, AUTHOR_A), 200, AUTHOR_A))
        a.start()
        const legacy = await awaitCloud([100, 200], false)
        b.start()
        await awaitBoth(legacy, [100, 200])
        await a.stop()
        await b.stop()

        // A uploads an undo first. B's offline file carries the old stroke,
        // but that carry-through must not resurrect A's deletion.
        writeFileSync(a.native, edit(readFileSync(a.native), 300, AUTHOR_A, 100))
        writeFileSync(b.native, edit(readFileSync(b.native), 400, AUTHOR_B))
        a.start()
        await awaitCloud([200, 300], true)
        b.start()
        const afterBoth = await awaitCloud([200, 300, 400], true)
        await awaitBoth(afterBoth, [200, 300, 400])
        await a.stop()
        await b.stop()

        // Reverse arrival order: B's new 500 stroke was never seen by A.
        // A's offline undo deletes the observed 400, not unseen 500.
        writeFileSync(a.native, edit(readFileSync(a.native), 600, AUTHOR_A, 400))
        writeFileSync(b.native, edit(readFileSync(b.native), 500, AUTHOR_B))
        b.start()
        await awaitCloud([200, 300, 400, 500], true)
        a.start()
        const again = await awaitCloud([200, 300, 500, 600], true)
        await awaitBoth(again, [200, 300, 500, 600])
    } finally {
        await a.stop()
        await b.stop()
        service.cloud.stop()
        rmSync(root, { force: true, recursive: true })
    }
}, 45_000)

test('shared mode promotion does not acknowledge unseen bases, quota failures, or a failed snapshot fsync', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-shared-ink-ack-'))
    const user = 'shared-ink-ack'
    const service = relay(root, user)
    const backend = new CloudStore(service.db)
    const earlier = edit(empty(), 50, AUTHOR_A)
    const original = edit(earlier, 100, AUTHOR_A)
    const changed = edit(original, 200, AUTHOR_A)
    try {
        const a = await service.pair()
        const first = await service.put(a, earlier, '')
        expect(first.status).toBe(200)
        const { revision: old } = await first.json() as { revision: string }
        const next = await service.put(a, original, old)
        expect(next.status).toBe(200)
        const { revision: legacy } = await next.json() as { revision: string }
        const etag = (await service.revisions()).headers.get('etag')
        const b = await service.pair()

        // Same library, but the older blob B actually saw was already replaced
        // before this relay could preserve a common base.
        const wrong = await service.put(b, edit(earlier, 300, AUTHOR_B), old)
        expect(wrong.status).toBe(422)
        // A fresh or re-paired tablet has an empty base. Identical bytes
        // establish a safe base, but a differing local file must stay pending.
        const identical = await service.put(b, original, '')
        expect(identical.status).toBe(200)
        expect(await identical.json()).toMatchObject({ revision: legacy })
        const repaired = await service.pair()
        const noBase = await service.put(repaired, edit(original, 400, AUTHOR_B), '')
        expect(noBase.status).toBe(422)
        expect(await noBase.json()).toMatchObject({ reason: 'missing-tablet-base' })
        const inspectLegacy = async () => {
            const page = await service.page()
            expect(page.headers.get('x-rm-revision')).toBe(legacy)
            expect(new Uint8Array(await page.arrayBuffer())).toEqual(original)
            expect((await service.revisions()).headers.get('etag')).toBe(etag)
            expect(backend.isOpModePage(user, DOC, PAGE)).toBe(false)
            expect(backend.requiresSharedTabletMerge(user, DOC, PAGE)).toBe(false)
            expect(backend.usageBytes(user, 'created')).toBe(original.length)
        }
        await inspectLegacy()

        backend.setUserQuota(user, 'created', original.length)
        const quota = await service.put(a, changed, legacy)
        expect(quota.status).toBe(507)
        expect(await quota.json()).toMatchObject({ reason: 'quota', class: 'created' })
        await inspectLegacy()
        backend.setUserQuota(user, 'created', null)

        const durability = spyOn(CloudStore.prototype as unknown as {
            syncSnapshotDirectories(): void
        }, 'syncSnapshotDirectories').mockImplementationOnce(() => {
            throw Object.assign(new Error('synthetic snapshot directory fsync failure'), { code: 'ENOSPC' })
        })
        try {
            expect((await service.put(a, changed, legacy)).status).toBe(507)
        } finally {
            durability.mockRestore()
        }
        await inspectLegacy()

        // Same payload and same base after failed attempts: promotion can retry.
        const accepted = await service.put(a, changed, legacy)
        expect(accepted.status).toBe(200)
        const revision = (await accepted.json() as { revision: string }).revision
        expect(revision).toMatch(/^ops:/)
        expect((await service.revisions()).headers.get('etag')).not.toBe(etag)
        expect(backend.getPage(user, DOC, PAGE)?.revision).toBe(legacy)
        expect(liveXs(new Uint8Array(await (await service.page()).arrayBuffer()))).toEqual([50, 100, 200])

        const after = (await service.revisions()).headers.get('etag')
        // Lost response: retry using the same native base, without duplicating edits.
        const retried = await service.put(a, changed, legacy)
        expect(retried.status).toBe(200)
        expect((await retried.json() as { revision: string }).revision).toBe(revision)
        expect((await service.revisions()).headers.get('etag')).toBe(after)
        expect((await service.put(b, edit(earlier, 300, AUTHOR_B), old)).status).toBe(422)
        expect(liveXs(new Uint8Array(await (await service.page()).arrayBuffer()))).toEqual([50, 100, 200])
    } finally {
        service.cloud.stop()
        rmSync(root, { force: true, recursive: true })
    }
})

test('revocation and restart do not re-enable resurrection of already deleted ink', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-shared-ink-revoke-'))
    const user = 'shared-ink-revoke'
    let service = relay(root, user)
    try {
        const a = await service.pair()
        const b = await service.pair()
        const original = edit(edit(empty(), 100, AUTHOR_A), 200, AUTHOR_A)
        const first = await service.put(a, original, '')
        expect(first.ok).toBe(true)
        const { revision: base } = await first.json() as { revision: string }
        const undone = await service.put(b, edit(original, null, AUTHOR_B, 100), base)
        expect(undone.ok).toBe(true)
        await service.revoke(b)
        service.cloud.stop()
        service = relay(root, user)
        expect(service.cloud.store.hasMultipleDeviceClients(user)).toBe(false)
        const edited = await service.put(a, edit(original, 300, AUTHOR_B), base)
        expect(edited.ok).toBe(true)
        expect(await edited.json()).toMatchObject({ merged: true })
        expect(liveXs(new Uint8Array(await (await service.page()).arrayBuffer()))).toEqual([200, 300])
    } finally {
        service.cloud.stop()
        rmSync(root, { force: true, recursive: true })
    }
})

test('a redrawn stroke reusing a deleted ink ID is not silently acknowledged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-shared-ink-redraw-'))
    const service = relay(root, 'shared-ink-redraw')
    try {
        const a = await service.pair()
        const b = await service.pair()
        const original = edit(edit(empty(), 100, AUTHOR_A), 200, AUTHOR_A)
        const first = await service.put(a, original, '')
        expect(first.ok).toBe(true)
        const { revision: base } = await first.json() as { revision: string }
        const undone = await service.put(b, edit(original, null, AUTHOR_B, 200), base)
        expect(undone.ok).toBe(true)
        const { revision: head } = await undone.json() as { revision: string }
        const edited = edit(original, 300, AUTHOR_A, 200)
        const stroke = (native: Uint8Array, x: number) => RmDocument.parse(native).blocks
            .find(b => b.type === 'sceneLineItem' && b.line?.points[0]?.x === x)
        const old = stroke(original, 200)
        const redraw = stroke(edited, 300)
        expect(old?.type).toBe('sceneLineItem')
        expect(redraw?.type).toBe('sceneLineItem')
        if (old?.type !== 'sceneLineItem' || redraw?.type !== 'sceneLineItem') throw new Error('missing fixture ink')
        expect(redraw.itemId).toEqual(old.itemId)
        const etag = (await service.revisions()).headers.get('etag')
        const conflict = await service.put(a, edited, base)
        expect(conflict.status).toBe(422)
        expect(await conflict.json()).toMatchObject({ reason: 'ambiguous-tablet-ink' })
        const page = await service.page()
        expect(page.headers.get('x-rm-revision')).toBe(head)
        expect(liveXs(new Uint8Array(await page.arrayBuffer()))).toEqual([100])
        expect((await service.revisions()).headers.get('etag')).toBe(etag)
    } finally {
        service.cloud.stop()
        rmSync(root, { force: true, recursive: true })
    }
})


daemonTest('more than 500 rejected-page notifications do not starve an unrelated page', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-shared-ink-feed-'))
    const user = 'shared-ink-feed'
    const service = relay(root, user)
    const a = tablet(root, service.origin, 'source', await service.pair())
    const b = await service.pair()
    const other = 'a3333333-3333-4333-a333-333333333333'
    const healthy = join(a.dir, DOC, other + '.rm')
    const original = edit(edit(empty(), 100, AUTHOR_A), 200, AUTHOR_A)
    const refused = edit(original, 300, AUTHOR_A, 200)
    const baseHash = new Bun.CryptoHasher('sha256').update(original).digest('hex')
    const key = `${DOC}/${PAGE}`
    try {
        writeFileSync(join(a.dir, DOC + '.metadata'), JSON.stringify({
            visibleName: 'Independent pending page', parent: '', type: 'DocumentType', lastModified: '1750000000000',
        }))
        writeFileSync(join(a.dir, DOC + '.content'), JSON.stringify({
            fileType: 'notebook', formatVersion: 2, cPages: { pages: [{ id: PAGE }, { id: other }] },
        }))
        writeFileSync(a.native, original)
        const baseline = edit(empty(), 700, AUTHOR_A)
        writeFileSync(healthy, baseline)
        a.start()
        await until(async () => a.observed(baseHash) && (await service.page(other)).ok)
        await a.stop()
        const removed = await service.put(b, edit(original, null, AUTHOR_B, 200), baseHash)
        expect(removed.ok).toBe(true)
        const { revision: confirmedHead } = await removed.json() as { revision: string }
        writeFileSync(a.native, refused)
        a.start()
        await until(() => a.readState().deferred_pages?.[key]?.refusal?.currentRevision === confirmedHead)

        // The route returns at most 500 rows. More than one response should
        // be consumable even when that rejected page occupies the first one.
        for (let i = 0; i < 505; i++) service.cloud.store.recordOpChange(user, DOC, PAGE, 'synthetic-feed')
        const remote = await service.page(other)
        expect((await service.put(b, edit(baseline, 800, AUTHOR_B), remote.headers.get('x-rm-revision')!, other)).ok).toBe(true)
        const latest = service.cloud.store.latestChangeSeq(user)
        // No restart or 40-tick full reconciliation to mask a blocked feed.
        await until(() => a.readState().since === latest && liveXs(readFileSync(healthy)).join() === '700,800')
        const left = a.readState()
        expect(left.revisions[key]).toBe(baseHash)
        expect(left.pushed[key]).toBe(baseHash)
        expect(Buffer.from(readFileSync(a.native))).toEqual(Buffer.from(refused))
    } finally {
        await a.stop()
        service.cloud.stop()
        rmSync(root, { force: true, recursive: true })
    }
}, 35_000)
