/**
 * MULTI-TABLET doc-list authority: a device may only delete docs it
 * previously REPORTED having (its manifest), deletions are LWW tombstones
 * (never row removals), and sibling-tablet docs get create-annotated so
 * daemons materialize them. The old single-tablet reading ("absent from my
 * authoritative tree = deleted") let a second tablet's first push wipe the
 * first tablet's library.
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CloudStore } from '../src/store'
import { startCloud } from '../src/server'

const U = 'u'
const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)

function freshStore(): CloudStore {
    return new CloudStore(join(mkdtempSync(join(tmpdir(), 'weft-mdev-')), 't.db'))
}

const doc = (id: string, name: string, lm: number, extra: object = {}) => ({
    id,
    name,
    parent: '',
    type: 'notebook',
    pages: [{ id: `${id}-p1` }],
    lastModified: lm,
    ...extra,
})

const push = (s: CloudStore, key: string | null, docs: object[], retiredNotebookPages?: string[]) =>
    s.mergeDocuments(U, JSON.stringify({
        documents: docs,
        nativeDeletedPages: retiredNotebookPages && { shared: retiredNotebookPages },
    }), key)

const stored = (s: CloudStore): Map<string, { deleted?: boolean; name?: string; lastModified?: number }> => {
    const parsed = JSON.parse(s.getDocuments(U)) as { documents: { id: string }[] }
    return new Map(parsed.documents.map((d) => [d.id, d as never]))
}

test("a second tablet's first push does NOT delete the first tablet's docs", () => {
    const s = freshStore()
    push(s, KEY_A, [doc('x', 'X', 100), doc('y', 'Y', 100)])
    // THE old catastrophe: B's authoritative push lacks x and y entirely
    push(s, KEY_B, [doc('z', 'Z', 200)])
    const m = stored(s)
    expect(m.get('x')?.deleted).toBeUndefined()
    expect(m.get('y')?.deleted).toBeUndefined()
    expect(m.has('z')).toBe(true)
})

test('a device deletes ONLY docs from its own manifest, as tombstones', () => {
    const s = freshStore()
    push(s, KEY_A, [doc('x', 'X', 100), doc('y', 'Y', 100)])
    push(s, KEY_B, [doc('z', 'Z', 100)])
    // A trashed x on-device: absent from its next push, still in its manifest
    push(s, KEY_A, [doc('y', 'Y', 100)])
    const m = stored(s)
    expect(m.get('x')?.deleted).toBe(true) // tombstone, not a removed row
    expect(m.get('y')?.deleted).toBeUndefined()
    expect(m.get('z')?.deleted).toBeUndefined() // NOT A's to delete
})

test('a stale sibling cannot resurrect a tombstoned doc (LWW)', () => {
    const s = freshStore()
    push(s, KEY_A, [doc('x', 'X', 100)])
    push(s, KEY_B, [doc('x', 'X', 100)]) // B synced x too
    push(s, KEY_A, []) // empty-push guard: deletes nothing
    expect(stored(s).get('x')?.deleted).toBeUndefined()
    push(s, KEY_A, [doc('other', 'O', 150)]) // x absent -> tombstoned
    expect(stored(s).get('x')?.deleted).toBe(true)
    const tombLm = stored(s).get('x')!.lastModified!
    // B (offline during the delete) pushes its STALE copy of x
    push(s, KEY_B, [doc('x', 'X', 100), doc('other', 'O', 150)])
    expect(stored(s).get('x')?.deleted).toBe(true) // tombstone survived
    expect(stored(s).get('x')?.lastModified).toBe(tombLm)
})

test('an edit NEWER than the tombstone revives the doc (edit beats delete)', () => {
    const s = freshStore()
    push(s, KEY_A, [doc('x', 'X', 100)])
    push(s, KEY_A, [doc('other', 'O', 150)]) // tombstones x
    const tombLm = stored(s).get('x')!.lastModified!
    push(s, KEY_B, [doc('x', 'X renamed', tombLm + 10), doc('other', 'O', 150)])
    expect(stored(s).get('x')?.deleted).toBeUndefined()
    expect(stored(s).get('x')?.name).toBe('X renamed')
})

test('web writers still have no deletion authority (null deviceKey)', () => {
    const s = freshStore()
    push(s, KEY_A, [doc('x', 'X', 100)])
    push(s, null, [doc('w', 'W', 200)]) // web merge omits x
    expect(stored(s).get('x')?.deleted).toBeUndefined()
})

test('create:true (web-created, unmaterialized) stays protected from absence', () => {
    const s = freshStore()
    push(s, KEY_A, [doc('x', 'X', 100)])
    push(s, null, [doc('newdoc', 'New', 200, { create: true })])
    push(s, KEY_A, [doc('x', 'X', 100)]) // daemon list lacks newdoc
    const m = stored(s)
    expect(m.has('newdoc')).toBe(true)
    expect(m.get('newdoc')?.deleted).toBeUndefined()
})

test('deviceManifest reflects the latest push', () => {
    const s = freshStore()
    push(s, KEY_A, [doc('x', 'X', 100), doc('y', 'Y', 100)])
    expect([...s.deviceManifest(U, KEY_A)].sort()).toEqual(['x', 'y'])
    push(s, KEY_A, [doc('y', 'Y', 100)])
    expect([...s.deviceManifest(U, KEY_A)]).toEqual(['y'])
    expect(s.deviceManifest(U, KEY_B).size).toBe(0)
})

test('an EXCLUDED doc absent from the push is hidden, never tombstoned', () => {
    const s = freshStore()
    push(s, KEY_A, [doc('x', 'X', 100), doc('y', 'Y', 100)])
    s.setSyncExclusions(U, ['x'])
    // the daemon filters excluded docs from its next push
    push(s, KEY_A, [doc('y', 'Y', 100)])
    const m = stored(s)
    expect(m.has('x')).toBe(false) // row dropped (hidden), no deleted:true
    expect(m.get('y')?.deleted).toBeUndefined()
    // re-inclusion: the daemon pushes it again and it simply returns
    s.setSyncExclusions(U, [])
    push(s, KEY_A, [doc('x', 'X', 100), doc('y', 'Y', 100)])
    expect(stored(s).get('x')?.deleted).toBeUndefined()
})

test('UPGRADE: a fresh manifest deletes NOTHING and legacy docs never re-materialize', () => {
    const s = freshStore()
    // pre-manifest era: docs exist in the cloud with NO manifest rows
    push(s, null, [doc('x', 'X', 100), doc('y', 'Y', 100)])
    // the tablet deleted x during the upgrade window; its first post-upgrade
    // push lacks x. NO seeding (the re-audit proved a full-tree seed could
    // tombstone a sibling's docs via the startup push): x lingers VISIBLY
    // instead of being guessed-deleted...
    push(s, KEY_A, [doc('y', 'Y', 100)])
    expect(stored(s).get('x')?.deleted).toBeUndefined()
    // ...and, backed by no device manifest, it may never auto-materialize
    // (the create annotation requires docKnownToSomeDevice)
    expect(s.docKnownToSomeDevice(U, 'x')).toBe(false)
    expect(s.docKnownToSomeDevice(U, 'y')).toBe(true)
    // a true second tablet still deletes nothing on its first push
    push(s, KEY_B, [doc('z', 'Z', 100)])
    expect(stored(s).get('y')?.deleted).toBeUndefined()
})

test('template changes survive a sibling ink save and accept an edit from the applied template', () => {
    const s = freshStore()
    const withTemplate = (template: string, lm: number) =>
        doc('x', 'X', lm, { pages: [{ id: 'x-p1', template }] })
    push(s, KEY_A, [withTemplate('P Lines small', 100)])
    s.setPageTemplate(U, 'x', 'x-p1', 'P Grid large')
    const current = () => JSON.parse(s.getDocuments(U)).documents[0]
    const stamp = current().fieldStamps['t:x-p1']
    push(s, KEY_A, [withTemplate('P Lines small', stamp + 60_000)])
    push(s, KEY_B, [withTemplate('P Lines small', stamp + 61_000)])
    expect(current().pages[0].template).toBe('P Grid large')

    // The first tablet applied Grid, then chose Blank while its clock lagged.
    s.setPageTemplate(U, 'x', 'x-p1', 'P Grid large')
    const gridStamp = current().fieldStamps['t:x-p1']
    s.mergeDocuments(U, JSON.stringify({
        documents: [doc('x', 'X', stamp + 60_001)],
        nativeBlankTemplates: { x: ['x-p1'] },
        nativeMetadataBases: { x: { 't:x-p1': ['P Grid large', gridStamp] } },
    }), KEY_A)
    expect(current().pages[0].template).toBe('Blank')
    push(s, KEY_B, [withTemplate('P Lines small', stamp + 63_000)])
    expect(current().pages[0].template).toBe('Blank')
    push(s, KEY_A, [withTemplate('P Grid large', stamp + 60_002)])
    expect(current().pages[0].template).toBe('P Grid large')
    expect(current().fieldStamps['t:x-p1']).toBe(gridStamp + 2)
    s.setPageTemplate(U, 'x', 'x-p1', 'P Lines small')
    expect(current().pages[0].template).toBe('P Lines small')
    expect(current().fieldStamps['t:x-p1']).toBeGreaterThan(stamp + 63_000)
})

test('GHOST exclusion: deleted-on-tablet-while-excluded rows prune; held docs stay', () => {
    const s = freshStore()
    push(s, KEY_A, [doc('q', 'Quran', 100), doc('y', 'Y', 100)])
    s.setSyncExclusions(U, ['q'])
    // the daemon's next push FILTERS q (dropping it from the manifest) and
    // its sidecar reports q as still-present -> row survives
    push(s, KEY_A, [doc('y', 'Y', 100)])
    s.reconcileExcludedPresence(U, KEY_A, ['q'])
    expect(s.getSyncExclusions(U)).toEqual(['q'])
    // user deletes q ON the tablet: next sidecar omits it -> ghost pruned
    s.reconcileExcludedPresence(U, KEY_A, [])
    expect(s.getSyncExclusions(U)).toEqual([])
})

test('GHOST exclusion: a SIBLING device still holding the doc keeps the row', () => {
    const s = freshStore()
    push(s, KEY_A, [doc('q', 'Quran', 100), doc('other', 'O', 100)])
    push(s, KEY_B, [doc('q', 'Quran', 100), doc('other', 'O', 100)])
    s.setSyncExclusions(U, ['q'])
    // both daemons push filtered lists (q leaves both manifests; the pushes
    // stay non-empty - a zero-doc push never updates a manifest by design)
    push(s, KEY_A, [doc('other', 'O', 100)])
    push(s, KEY_B, [doc('other', 'O', 100)])
    s.reconcileExcludedPresence(U, KEY_A, ['q'])
    s.reconcileExcludedPresence(U, KEY_B, ['q'])
    // A deletes it; B still has it -> exclusion row must stay
    s.reconcileExcludedPresence(U, KEY_A, [])
    expect(s.getSyncExclusions(U)).toEqual(['q'])
    // B deletes it too -> now it is a ghost everywhere -> pruned
    s.reconcileExcludedPresence(U, KEY_B, [])
    expect(s.getSyncExclusions(U)).toEqual([])
})

test('a LIVE child of a tombstoned folder clamps to root (stays reachable)', () => {
    const s = freshStore()
    push(s, KEY_A, [
        { ...doc('f', 'Folder', 100), type: 'folder' },
        { ...doc('c', 'Child', 100), parent: 'f' },
    ])
    // B synced only the folder; deleting it on B tombstones f while c
    // (not in B's manifest) stays live with parent=f
    push(s, KEY_B, [{ ...doc('f', 'Folder', 100), type: 'folder' }, doc('z', 'Z', 100)])
    push(s, KEY_B, [doc('z', 'Z', 100)])
    const m = stored(s)
    expect(m.get('f')?.deleted).toBe(true)
    expect(m.get('c')?.deleted).toBeUndefined()
    expect((m.get('c') as unknown as { parent: string }).parent).toBe('') // clamped: visible at root
})

const notebook = (ids: string[], modified: number) =>
    doc('shared', 'Notebook', modified, { pages: ids.map(id => ({ id })) })
const pageOrder = (s: CloudStore) =>
    (stored(s).get('shared') as unknown as { pages: { id: string }[] }).pages.map(p => p.id)

test('a stale sibling writing newer ink cannot retire a page or undo a deliberate reorder', () => {
    const s = freshStore()
    push(s, KEY_A, [notebook(['first', 'second'], 100)])
    push(s, KEY_B, [notebook(['first', 'second'], 100)])
    push(s, KEY_A, [notebook(['second', 'new', 'first'], 200)])
    push(s, KEY_B, [notebook(['first', 'second'], 999)])
    expect(pageOrder(s)).toEqual(['second', 'new', 'first'])
    // B intentionally deletes a page it observed; not the unseen 'new'.
    push(s, KEY_B, [notebook(['second'], 1000)], ['first'])
    expect(pageOrder(s)).toEqual(['second', 'new'])
    // New pairing is not permission to revive the deleted page.
    s.dropDeviceState(U, KEY_A)
    push(s, KEY_A, [notebook(['second', 'new', 'first'], 1001)])
    push(s, KEY_A, [notebook(['second', 'new', 'first', 'next'], 1002)])
    expect(pageOrder(s)).toEqual(['second', 'new', 'next'])
})

test('a stale tablet can reorder its known pages without moving a sibling page', () => {
    const s = freshStore()
    push(s, KEY_A, [notebook(['first', 'second'], 100)])
    push(s, KEY_B, [notebook(['first', 'second'], 100)])
    push(s, KEY_A, [notebook(['first', 'new', 'second'], 200)])
    push(s, KEY_B, [notebook(['second', 'first'], 300)])
    expect(pageOrder(s)).toEqual(['second', 'new', 'first'])
})

test('a first device report cannot delete; a blank or invalid sample does not erase its base', () => {
    const s = freshStore()
    s.putDocuments(U, JSON.stringify({ documents: [notebook(['first', 'second'], 100)] }))
    push(s, KEY_B, [notebook(['first'], 200)])
    push(s, null, [notebook([], 300)])
    expect(pageOrder(s)).toEqual(['first', 'second'])
    push(s, KEY_B, [notebook([], 400)])
    push(s, KEY_B, [notebook(['first', 'first'], 500)])
    expect(pageOrder(s)).toEqual(['first', 'second'])
    // The first report never actually saw 'second', but its subsequent
    // local addition can still be published with 'second' intact.
    push(s, KEY_B, [notebook(['first', 'third'], 600)])
    expect(pageOrder(s)).toEqual(['first', 'second', 'third'])
})

test('a retired page stays retired after reopening, even after the old tablet re-pairs', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'weft-catalogue-reopen-')), 'catalogue.db')
    let relay = new CloudStore(path)
    const close = () => (relay as unknown as { db: { close(): void } }).db.close()
    try {
        const both = notebook(['first', 'retired'], 100)
        push(relay, KEY_A, [both])
        push(relay, KEY_B, [both])
        push(relay, KEY_A, [notebook(['first'], 200)], ['retired'])
        expect(pageOrder(relay)).toEqual(['first'])
        close()
        relay = new CloudStore(path)

        // Retry the deletion after reconnect, and reset B's device identity.
        push(relay, KEY_A, [notebook(['first'], 201)], ['retired'])
        relay.dropDeviceState(U, KEY_B)
        const newKey = 'c'.repeat(64)
        push(relay, newKey, [notebook(['first', 'retired', 'from-b'], 300)])
        expect(pageOrder(relay)).toEqual(['first', 'from-b'])
        // Lost ACK / repeated first report cannot duplicate the addition.
        push(relay, newKey, [notebook(['first', 'retired', 'from-b'], 301)])
        push(relay, KEY_A, [notebook(['first', 'from-a'], 302)])
        expect(pageOrder(relay)).toEqual(['first', 'from-b', 'from-a'])
        push(relay, newKey, [notebook(['first', 'from-b'], 303)])
        expect(pageOrder(relay)).toEqual(['first', 'from-b', 'from-a'])
    } finally {
        close()
    }
})


test('the first legacy device report appends a new page in an existing notebook and survives reopening', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weft-catalogue-first-'))
    const path = join(dir, 'catalogue.db')
    let relay = new CloudStore(path)
    const close = () => (relay as unknown as { db: { close(): void } }).db.close()
    try {
        // Existing notebook, already stored when the catalogue schema ships.
        relay.putDocuments(U, JSON.stringify({ documents: [notebook(['first', 'second', 'third'], 100)] }))
        push(relay, null, [doc('web-only', 'Another notebook', 200)])
        expect(pageOrder(relay)).toEqual(['first', 'second', 'third'])
        const firstReport = notebook(['third', 'second', 'offline-added'], 300)
        push(relay, KEY_A, [firstReport])
        expect(pageOrder(relay)).toEqual(['first', 'second', 'third', 'offline-added'])
        close()
        relay = new CloudStore(path)
        push(relay, KEY_A, [firstReport])
        expect(pageOrder(relay)).toEqual(['first', 'second', 'third', 'offline-added'])
    } finally {
        close()
        rmSync(dir, { force: true, recursive: true })
    }
})

test('re-including a notebook from a stale copy cannot revive its only retired page', () => {
    const s = freshStore()
    push(s, KEY_A, [notebook(['retired', 'live'], 100)])
    push(s, KEY_B, [notebook(['retired'], 110)])
    push(s, KEY_A, [notebook(['live'], 120)], ['retired'])
    s.setSyncExclusions(U, ['shared'])
    push(s, KEY_B, [doc('other', 'Other', 130)])
    expect(stored(s).has('shared')).toBe(false)
    s.setSyncExclusions(U, [])
    push(s, KEY_B, [notebook(['retired'], 140), doc('other', 'Other', 130)])
    push(s, KEY_B, [notebook(['retired'], 150), doc('other', 'Other', 130)])
    expect(stored(s).has('shared')).toBe(false)
    push(s, KEY_B, [notebook(['retired', 'different-id'], 160), doc('other', 'Other', 130)])
    expect(pageOrder(s)).toEqual(['different-id'])
})


test('native retirement only accepts observed, explicitly deleted pages; web cannot forge retirement evidence', () => {
    const s = freshStore()
    push(s, KEY_A, [notebook(['first', 'second', 'third'], 100)])
    // New token cannot retire an unseen live page, even with a tombstone.
    push(s, KEY_B, [notebook(['first', 'third'], 110)], ['second'])
    expect(pageOrder(s)).toEqual(['first', 'second', 'third'])
    push(s, KEY_B, [notebook(['first', 'third'], 120)], ['second'])
    expect(pageOrder(s)).toEqual(['first', 'second', 'third'])
    // Legacy/v1 omissions or partial reads by a known token are inconclusive.
    push(s, KEY_A, [notebook(['third'], 130)])
    push(s, null, [notebook(['first', 'second', 'third'], 140)], ['second'])
    expect(pageOrder(s)).toEqual(['first', 'second', 'third'])
    // Multiple sparse reports never erase the evidence of observing second.
    push(s, KEY_A, [notebook(['third'], 150)], ['second'])
    expect(pageOrder(s)).toEqual(['first', 'third'])
    expect(stored(s).get('shared')).not.toHaveProperty('nativeDeletedPages')
})

test('a complete PDF or EPUB can repair its earlier untyped empty catalogue', () => {
    for (const type of ['pdf', 'epub']) {
        const s = freshStore()
        push(s, KEY_A, [notebook([], 100)]) // tablet read no .content yet
        push(s, KEY_A, [doc('shared', 'Reading', 200, { type, pages: [{ id: 'source', fileIndex: 0 }] })])
        expect(stored(s).get('shared')).toMatchObject({ type, pages: [{ id: 'source', fileIndex: 0 }] })
    }
})

test('last-page refusal keeps observations so a later replacement can retire the original', () => {
    const s = freshStore()
    push(s, KEY_A, [notebook(['first', 'old'], 100)])
    push(s, KEY_B, [notebook(['first', 'old'], 100)])
    push(s, KEY_B, [notebook(['first'], 200)], ['old'])
    expect(pageOrder(s)).toEqual(['first'])
    // A's surviving page is already retired in the relay. Keep its
    // observation of first until the relay can commit a real replacement.
    push(s, KEY_A, [notebook(['old'], 300)], ['first'])
    expect(pageOrder(s)).toEqual(['first'])
    push(s, KEY_A, [notebook(['old', 'replacement'], 400)], ['first'])
    expect(pageOrder(s)).toEqual(['replacement'])
    push(s, KEY_B, [notebook(['first'], 500)])
    expect(pageOrder(s)).toEqual(['replacement'])
})

test('authenticated legacy writers can give an explicit order without reviving retired pages', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weft-catalogue-legacy-writers-'))
    process.env.CLOUD_DEV_USER = '1'
    const relay = startCloud({ port: 0, db: join(dir, 'relay.db') })
    const endpoint = `http://localhost:${relay.port}/api/documents`
    const browser = { authorization: `Bearer dev:${U}` }
    const apiKey = { 'x-api-key': relay.store.mintApiKey(U, 'legacy notebook editor').key }
    const write = async (headers: Record<string, string>, ids: string[], modified: number) => {
        const r = await fetch(endpoint, { method: 'PUT', headers,
            body: JSON.stringify({ documents: [notebook(ids, modified)] }) })
        expect(r.status).toBe(200)
    }
    try {
        push(relay.store, KEY_A, [notebook(['first', 'second', 'retired'], 100)])
        push(relay.store, KEY_A, [notebook(['first', 'second'], 200)], ['retired'])
        await write(browser, ['second', 'new', 'first', 'retired'], 300)
        expect(pageOrder(relay.store)).toEqual(['second', 'new', 'first'])
        await write(apiKey, ['first', 'second', 'new'], 290) // stale writes retain the winning order
        expect(pageOrder(relay.store)).toEqual(['second', 'new', 'first'])
        await write(apiKey, ['first', 'new', 'second'], 310)
        expect(pageOrder(relay.store)).toEqual(['first', 'new', 'second'])
        await write(browser, ['first'], 320) // deliberate non-empty legacy removal
        expect(pageOrder(relay.store)).toEqual(['first'])
        await write(apiKey, [], 330)
        await write(browser, ['retired'], 340)
        expect(pageOrder(relay.store)).toEqual(['first'])

        // Reappearance has no current catalogue to fall back to, but native
        // retirement survives even if this writer has never seen the page.
        relay.store.putDocuments(U, '{"documents":[]}')
        await write(apiKey, ['retired'], 350)
        expect(stored(relay.store).has('shared')).toBe(false)
        await write(browser, ['retired', 'another'], 360)
        expect(pageOrder(relay.store)).toEqual(['another'])
    } finally {
        relay.stop()
        rmSync(dir, { force: true, recursive: true })
    }
})
